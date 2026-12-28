// Obsidian のファイル一覧の一番上に、金庫の木を差し込む。名前は画面の部品にだけ出し、Vault のファイルにはしない。
//
// 公開されていない部品なので、要る口がそろっている時だけ使う。無ければ理由を返し、金庫は専用の画面で開く。
// iPhone の Obsidian は、サイドバーを別の web 画面（別の document）へ移す。document や instanceof に頼らず、差し込んだ箱だけで完結させる。
import type { App, View, WorkspaceLeaf } from 'obsidian';
import type { TreeHandle } from './ui/tree.ts';

interface ExplorerView extends View {
  navFileContainerEl?: HTMLElement;
  tree?: { infinityScroll?: { compute?(): void; invalidateAll?(): void } };
  fileItems?: Record<string, { el?: HTMLElement } | undefined>;
  sortOrder?: string;
  autoRevealFile?: boolean;
  setSortOrder?(order: string): void;
}
interface Attached {
  view: ExplorerView;
  box: HTMLElement;
  tree: TreeHandle;
  release(): void;
}
export interface Explorer {
  /** 開いている一覧の全部に差し込み、暗号ファイルのフォルダーを隠す。何度呼んでもよい */
  sync(): void;
  refresh(): void;
  select(id: string | null): void;
  /** 背面へ回った時に、項目の名前を隠す */
  cover(on: boolean): void;
  /** 使えない理由。使えるなら null */
  problem(): string | null;
  /** 一覧を見せて、金庫の行を見える所へ送る。見せられなければ false */
  reveal(): Promise<boolean>;
  destroy(): void;
}

/** 一覧の本体が拾う出来事。金庫の行の分は、本体へ渡さない */
const OWN_EVENTS = ['click', 'auxclick', 'pointerover', 'pointerout', 'mouseover', 'mouseout', 'contextmenu', 'dragstart', 'dragover', 'drop', 'keydown'] as const;
const HIDDEN = 'kinko-hidden-folder';

export function explorerTree(app: App, folder: () => string, mount: (box: HTMLElement, view: { sort(): string; resized(): void }) => TreeHandle): Explorer {
  const attached = new Map<WorkspaceLeaf, Attached>();
  let reason: string | null = null;

  const leaves = (): WorkspaceLeaf[] => app.workspace.getLeavesOfType('file-explorer');
  function lack(view: ExplorerView): string | null {
    if (typeof view.navFileContainerEl?.prepend !== 'function') return 'ファイル一覧に navFileContainerEl がありません';
    if (typeof view.tree?.infinityScroll?.compute !== 'function') return 'ファイル一覧に infinityScroll がありません';
    return null;
  }

  function attach(leaf: WorkspaceLeaf, view: ExplorerView): Attached {
    const box = createDiv({ cls: 'kinko-tree' });
    for (const type of OWN_EVENTS) box.addEventListener(type, (e) => e.stopPropagation());
    view.navFileContainerEl!.prepend(box);
    // 一覧は、見えている行だけを作る。上に置いた箱の高さが変わったら、数え直してもらう
    const resized = (): void => view.tree?.infinityScroll?.compute?.();
    const watch = new ResizeObserver(resized);
    watch.observe(box);
    const tree = mount(box, { sort: () => view.sortOrder ?? 'alphabetical', resized });
    const ownSort = Object.hasOwn(view, 'setSortOrder');
    const { setSortOrder } = view;
    if (setSortOrder)
      view.setSortOrder = function (order) {
        setSortOrder.call(this, order);
        tree.refresh();
      };
    const out: Attached = {
      view,
      box,
      tree,
      release() {
        watch.disconnect();
        tree.destroy();
        if (setSortOrder && ownSort) view.setSortOrder = setSortOrder;
        else delete view.setSortOrder;
        for (const el of view.containerEl.querySelectorAll(`.${HIDDEN}`)) el.classList.remove(HIDDEN);
        for (const i of Object.values(view.fileItems ?? {})) i?.el?.classList.remove(HIDDEN);
        view.tree?.infinityScroll?.invalidateAll?.();
        resized();
      },
    };
    attached.set(leaf, out);
    return out;
  }
  /** 金庫の行が代わりになるので、暗号ファイルだけが入ったフォルダーは一覧から隠す */
  function hideFolder({ view }: Attached): void {
    const path = folder();
    let changed = false;
    for (const [at, i] of Object.entries(view.fileItems ?? {})) {
      const el = i?.el;
      if (!el || el.classList.contains(HIDDEN) === (at === path)) continue;
      if (at !== path && !el.classList.contains(HIDDEN)) continue;
      el.classList.toggle(HIDDEN, at === path);
      changed = true;
    }
    if (!changed) return;
    view.tree?.infinityScroll?.invalidateAll?.();
    view.tree?.infinityScroll?.compute?.();
  }

  const explorer: Explorer = {
    sync() {
      const now = leaves();
      for (const [leaf, a] of attached)
        if (!now.includes(leaf) || leaf.view !== a.view) {
          a.release();
          attached.delete(leaf);
        }
      for (const leaf of now) {
        const view = leaf.view as ExplorerView;
        // まだ読み込まれていない一覧は、開かれた時にもう一度来る
        if ((leaf as { isDeferred?: boolean }).isDeferred) continue;
        reason = lack(view);
        if (reason) continue;
        const a = attached.get(leaf) ?? attach(leaf, view);
        if (view.navFileContainerEl!.firstElementChild !== a.box) view.navFileContainerEl!.prepend(a.box);
        hideFolder(a);
      }
    },
    refresh() {
      for (const a of attached.values()) a.tree.refresh();
    },
    select(id) {
      for (const a of attached.values()) a.tree.select(id, !!a.view.autoRevealFile);
    },
    cover(on) {
      for (const a of attached.values()) a.box.classList.toggle('kinko-covered', on);
    },
    problem: () => reason ?? (leaves().length ? null : 'ファイル一覧が開いていません'),
    async reveal() {
      const leaf = leaves()[0];
      if (!leaf) return false;
      await app.workspace.revealLeaf(leaf);
      explorer.sync();
      const a = attached.get(leaf);
      if (a) a.view.navFileContainerEl!.scrollTop = 0;
      return !!a;
    },
    destroy() {
      for (const a of attached.values()) a.release();
      attached.clear();
    },
  };
  return explorer;
}
