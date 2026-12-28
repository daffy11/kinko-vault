// Obsidian（1.16）が、見えている画面を平文で端末に保存するのを止める。
//
// PC: 窓を離れて 2 秒たった時と、閉じる時に、画面の全体の HTML を、設定フォルダーの snapshots/ へ保存する。
// 次に起動した時に、読み込みが終わるまで見せるための物。解除している間は保存させず、前の版が残した物は空で上書きする。
//
// スマホは、タブを切り替えるたびに、見えていた画面の写し（HTML と画像）を取り、
// 端末のキャッシュ（<Vault>/page-snapshots/）へ平文で保存する。戻る操作の途中に見せる絵と、タブの一覧に使われる。
// 金庫の画面は写させず、前の版が残した写しも消す。
import { Platform, type App, type WorkspaceLeaf } from 'obsidian';

interface Snapshots {
  snapshotTab(leaf: WorkspaceLeaf, ...rest: unknown[]): unknown;
  take(leaf: WorkspaceLeaf): unknown;
  dropTabSnapshot(leaf: WorkspaceLeaf): void;
  historySnapshots?: WeakMap<WorkspaceLeaf, unknown>;
}

/** その画面に、金庫の物が出ているか。金庫の画面をどこへ置いても効くよう、画面の種類でなく中身で決める */
const ours = (leaf: WorkspaceLeaf): boolean => leaf.getViewState().type.startsWith('kinko') || !!leaf.view?.containerEl?.querySelector('.kinko-root, .kinko-hideable');

export interface SnapshotGuard {
  /** この版では止められない時の、利用者に見せる文。止められるなら null */
  problem: string | null;
  /** 残っている写しを消す */
  forget(): void;
  restore(): void;
}

const none = { forget: () => undefined, restore: () => undefined };
/** showing は、金庫の中身か、打ちかけのパスワードが、画面に出ているか */
export function guardSnapshots(app: App, showing: () => boolean): SnapshotGuard {
  const both = [guardStartup(app, showing), guardTabs(app)];
  return {
    problem: both.find((g) => g.problem)?.problem ?? null,
    forget: () => both.forEach((g) => g.forget()),
    restore: () => both.forEach((g) => g.restore()),
  };
}

type Send = (channel: string, ...args: unknown[]) => void;
function guardStartup(app: App, showing: () => boolean): SnapshotGuard {
  if (!Platform.isDesktopApp) return { problem: null, ...none };
  const ipc = (window as unknown as { electron?: { ipcRenderer?: { send?: Send } } }).electron?.ipcRenderer;
  const failed = { problem: 'この版の Obsidian では、窓を離れた時と閉じる時に撮られる画面の写しを止められません。見えていた内容が、この端末に残ることがあります。離れる前に、金庫をロックしてください。', ...none };
  const send = ipc?.send;
  if (!ipc || typeof send !== 'function') return failed;
  const own = Object.getOwnPropertyDescriptor(ipc, 'send');
  let on = true;
  const guarded: Send = function (this: unknown, channel, ...args) {
    // 通り道の名前が変わっても、画面の HTML を送る物は止める
    const shot = /snapshot/i.test(channel) || typeof (args[0] as { html?: unknown } | null)?.html === 'string';
    if (!(on && shot && showing())) send.call(this, channel, ...args);
  };
  try {
    ipc.send = guarded;
  } catch {
    return failed;
  }
  if (ipc.send !== guarded) return failed;
  // 前の版が残した写しを、使われない空の物で上書きする
  send.call(ipc, 'startup-snapshot-save', { html: '', layout: '', config: {}, configDir: app.vault.configDir }, false);
  return {
    problem: null,
    forget: () => undefined,
    restore() {
      on = false;
      if (ipc.send !== guarded) return;
      if (own) Object.defineProperty(ipc, 'send', own);
      else delete ipc.send;
    },
  };
}

function guardTabs(app: App): SnapshotGuard {
  if (!Platform.isMobile) return { problem: null, ...none };
  const shots = (app.workspace as unknown as { pageSnapshots?: Snapshots }).pageSnapshots;
  if (!shots || typeof shots.snapshotTab !== 'function' || typeof shots.take !== 'function' || typeof shots.dropTabSnapshot !== 'function')
    return { problem: 'この版の Obsidian では、タブの切り替えの時に撮られる画面の写しを止められません。解除したままタブを切り替えると、見えていた内容が、この端末のキャッシュに残ることがあります。', ...none };

  const { snapshotTab, take } = shots;
  const own = (['snapshotTab', 'take'] as const).map((k) => [k, Object.getOwnPropertyDescriptor(shots, k)] as const);
  shots.snapshotTab = function (leaf, ...rest) {
    if (!ours(leaf)) return snapshotTab.call(this, leaf, ...rest);
    this.dropTabSnapshot(leaf);
    return null;
  };
  shots.take = function (leaf) {
    return ours(leaf) ? null : take.call(this, leaf);
  };
  return {
    problem: null,
    forget() {
      app.workspace.iterateAllLeaves((leaf) => {
        if (!ours(leaf)) return;
        shots.dropTabSnapshot(leaf);
        shots.historySnapshots?.delete(leaf);
      });
    },
    restore() {
      for (const [k, d] of own)
        if (d) Object.defineProperty(shots, k, d);
        else delete (shots as Partial<Snapshots>)[k];
    },
  };
}
