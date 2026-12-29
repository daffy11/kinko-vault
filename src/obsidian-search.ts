// 標準の検索の画面に、金庫の結果を足す。索引も結果もメモリの中だけで、Obsidian の索引には入れない。
import type { App, View, WorkspaceLeaf } from 'obsidian';
import { patch } from './patch.ts';
import type { SearchSection } from './ui/search-section.ts';

interface SearchView extends View {
  dom?: { el?: HTMLElement; emptyResults?(): void };
  searchComponent?: { getValue(): string };
  /** 少し待ってから、その時に欄にある語を履歴へ残す */
  requestSaveSearch?: (() => void) & { cancel?(): unknown };
  setQuery?(query: string): void;
  getState(): Record<string, unknown>;
}
interface Attached {
  view: SearchView;
  box: HTMLElement;
  section: SearchSection;
  secret(): boolean;
  release(): void;
}
export interface GlobalSearch {
  sync(): void;
  /** 背面へ回った時に、結果を隠す */
  cover(on: boolean): void;
  /** 解除中に打った語が、ロックした後も欄に残っているか */
  secret(): boolean;
  problem(): string | null;
  destroy(): void;
}

export function extendSearch(app: App, unlocked: () => boolean, mount: (box: HTMLElement) => SearchSection): GlobalSearch {
  const attached = new Map<WorkspaceLeaf, Attached>();
  let reason: string | null = null;

  const lack = (v: SearchView): string | null =>
    typeof v.dom?.emptyResults !== 'function' || !v.dom.el || typeof v.searchComponent?.getValue !== 'function' || typeof v.requestSaveSearch !== 'function' || typeof v.setQuery !== 'function' ? '検索の画面に、結果を足す口がありません' : null;

  function attach(leaf: WorkspaceLeaf, view: SearchView): void {
    const dom = view.dom as { el: HTMLElement; emptyResults(): void };
    const box = createDiv({ cls: 'kinko-search-section' });
    dom.el.before(box);
    const section = mount(box);
    const value = (): string => view.searchComponent!.getValue();
    /**
     * 欄にあるのが、解除中に打った語か、それを直した物か。検索の履歴（localStorage）にも、画面の配置（workspace.json）にも残さない。
     * ロックの後に 1 文字だけ消した物も同じなので、欄が空になるまで続ける。
     */
    let secret = false;
    const pending = view.requestSaveSearch!;
    const undo = [
      // 新しい語で探し始める時に、本体が必ず呼ぶ
      patch(dom, 'emptyResults', (base) => function (this: typeof dom) {
        base.call(this);
        secret = !!value().trim() && (secret || unlocked());
        // 解除の前に打った分の、待っている保存が、いまの語を残さないようにする
        if (secret) pending.cancel?.();
        box.parentElement?.classList.toggle('kinko-secret-query', secret);
        section.search(value());
      }),
      patch(view, 'requestSaveSearch', (base) => () => {
        if (!secret) base!.call(view);
      }),
      patch(view, 'getState', (base) => function (this: SearchView) {
        const state = base.call(this);
        return secret ? { ...state, query: '' } : state;
      }),
    ];
    if (value()) section.search(value());
    attached.set(leaf, {
      view,
      box,
      section,
      secret: () => secret,
      release() {
        // 差し込みを外すと、本体がこの語を保存してしまう。スマホでは、しまってあるサイドバーは画面から外れているが、語は残っている
        if (secret) view.setQuery!('');
        box.parentElement?.classList.remove('kinko-secret-query', 'kinko-covered');
        section.destroy();
        for (const f of undo) f();
      },
    });
  }

  return {
    sync() {
      const now = app.workspace.getLeavesOfType('search');
      for (const [leaf, a] of attached)
        if (!now.includes(leaf) || leaf.view !== a.view) {
          a.release();
          attached.delete(leaf);
        }
      for (const leaf of now) {
        if (attached.has(leaf) || (leaf as { isDeferred?: boolean }).isDeferred) continue;
        reason = lack(leaf.view as SearchView);
        if (!reason) attach(leaf, leaf.view as SearchView);
      }
    },
    cover(on) {
      for (const a of attached.values()) a.box.parentElement?.classList.toggle('kinko-covered', on);
    },
    secret: () => [...attached.values()].some((a) => a.secret()),
    problem: () => reason,
    destroy() {
      for (const a of attached.values()) a.release();
      attached.clear();
    },
  };
}
