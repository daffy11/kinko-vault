// スマホの Obsidian（1.16）は、タブを切り替えるたびに、見えていた画面の写し（HTML と画像）を取り、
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

export function guardSnapshots(app: App): SnapshotGuard {
  const none = { forget: () => undefined, restore: () => undefined };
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
