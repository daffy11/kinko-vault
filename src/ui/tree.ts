// ファイル一覧の中に出す、金庫の木。Obsidian の一覧と同じ要素とクラスで組み、テーマにそのまま合わせる。
import type { Id, ItemInfo, KinkoHost, KinkoService } from '../core/api.ts';
import { badges, clearEl, displayName, el, icon, iconButton, pressable, shortName, wipeEl } from './types.ts';

/** Obsidian のファイル一覧の並べ方。普段のノートと同じ順にする */
export type ExplorerSort = 'alphabetical' | 'alphabeticalReverse' | 'byModifiedTime' | 'byModifiedTimeReverse' | 'byCreatedTime' | 'byCreatedTimeReverse';

export interface TreeCallbacks {
  open(id: Id, ev: MouseEvent): void;
  itemMenu(item: ItemInfo, at: MouseEvent | HTMLElement): void;
  rootMenu(at: MouseEvent | HTMLElement): void;
  addMenu(at: HTMLElement): void;
  unlock(): void;
  lock(): void;
  importFiles(parentId: Id | null, files: File[]): void;
  move(id: Id, to: Id | null): void;
  sort(): string;
  /** 高さが変わった */
  resized(): void;
}
export interface TreeState {
  /** 金庫の行を開いているか */
  open: boolean;
  /** 開いているフォルダー。id だけなので、ロックの後も覚えておく */
  expanded: Set<Id>;
}
export interface TreeHandle {
  refresh(): void;
  select(id: Id | null, reveal: boolean): void;
  destroy(): void;
}

export function mountTree(box: HTMLElement, service: KinkoService, host: KinkoHost, state: TreeState, on: TreeCallbacks): TreeHandle {
  let selected: Id | null = null;
  let dragged: Id | null = null;

  /** 行 1 つ。中身（子）は、開いている時だけ作る */
  function row(kind: 'folder' | 'file', depth: number, name: string, open: boolean): { item: HTMLElement; self: HTMLElement; inner: HTMLElement } {
    const item = el('div', `tree-item nav-${kind}`);
    const self = el('div', `tree-item-self nav-${kind}-title is-clickable tappable`);
    self.style.setProperty('--kinko-depth', String(depth));
    if (kind === 'folder') {
      self.classList.add('mod-collapsible');
      item.classList.toggle('is-collapsed', !open);
      const arrow = el('div', 'tree-item-icon collapse-icon');
      arrow.classList.toggle('is-collapsed', !open);
      host.setIcon(arrow, 'right-triangle');
      self.append(arrow);
    }
    const inner = el('div', `tree-item-inner nav-${kind}-title-content`, name);
    self.append(inner);
    item.append(self);
    return { item, self, inner };
  }

  function sorted(items: ItemInfo[]): ItemInfo[] {
    const sort = on.sort();
    const back = sort.endsWith('Reverse') ? -1 : 1;
    const byName = (a: ItemInfo, b: ItemInfo): number => displayName(a).localeCompare(displayName(b), undefined, { numeric: true, sensitivity: 'base' });
    const by =
      sort.startsWith('byModifiedTime') ? (a: ItemInfo, b: ItemInfo) => (b.modifiedAt - a.modifiedAt) * back
      : sort.startsWith('byCreatedTime') ? (a: ItemInfo, b: ItemInfo) => (b.createdAt - a.createdAt) * back
      : (a: ItemInfo, b: ItemInfo) => byName(a, b) * back;
    // フォルダーは、時刻の順の時も名前で並べる（Obsidian と同じ）
    return items.slice().sort((a, b) => (a.kind !== b.kind ? (a.kind === 'folder' ? -1 : 1) : a.kind === 'folder' && sort.startsWith('by') ? byName(a, b) : by(a, b) || byName(a, b)));
  }

  function render(): void {
    clearEl(box);
    const phase = service.phase();
    const unlocked = phase === 'unlocked';
    const open = unlocked && state.open;
    const root = row('folder', 0, '金庫', open);
    root.item.classList.add('kinko-tree-root');
    root.inner.prepend(icon(host, unlocked ? 'lock-open' : 'lock', 'kinko-tree-lock'));
    const side = el('div', 'kinko-tree-side');
    root.self.append(side);
    if (unlocked) {
      const add = iconButton(host, 'plus', '金庫に追加', (e) => (e.stopPropagation(), on.addMenu(add)));
      const lock = iconButton(host, 'lock', '金庫をロック', (e) => (e.stopPropagation(), on.lock()));
      const count = service.warnings().length;
      lock.classList.toggle('kinko-has-warning', count > 0);
      if (count) lock.setAttribute('aria-label', `金庫をロック（警告 ${count} 件。金庫の行を長押し・右クリックで確認）`);
      side.append(add, lock);
    } else side.append(el('span', 'kinko-tree-note', phase === 'locked' ? 'ロック中' : 'まだありません'));
    pressable(
      root.self,
      root.self,
      () => {
        if (!unlocked) return on.unlock();
        state.open = !state.open;
        render();
      },
      (at) => on.rootMenu(at),
    );
    dropInto(root.self, null);
    box.append(root.item);

    if (open) {
      const items = service.items();
      const byParent = new Map<Id | null, ItemInfo[]>();
      for (const i of items) {
        const list = byParent.get(i.parentId);
        if (list) list.push(i);
        else byParent.set(i.parentId, [i]);
      }
      const fill = (into: HTMLElement, parent: Id | null, depth: number): void => {
        const children = el('div', 'tree-item-children nav-folder-children kinko-hideable');
        for (const item of sorted(byParent.get(parent) ?? [])) {
          const folder = item.kind === 'folder';
          const opened = folder && state.expanded.has(item.id);
          const r = row(item.kind, depth, shortName(item), opened);
          r.self.dataset.kinkoId = item.id;
          r.self.classList.toggle('is-active', item.id === selected);
          r.self.append(...badges(service, item));
          pressable(
            r.self,
            r.self,
            (ev) => {
              if (!folder) return on.open(item.id, ev);
              if (!state.expanded.delete(item.id)) state.expanded.add(item.id);
              render();
            },
            (at) => on.itemMenu(item, at),
          );
          if (!folder) r.self.addEventListener('auxclick', (ev) => ev.button === 1 && on.open(item.id, ev));
          drag(r.self, item.id);
          if (folder) dropInto(r.self, item.id);
          if (opened) fill(r.item, item.id, depth + 1);
          children.append(r.item);
        }
        if (!children.childElementCount) children.append(el('div', 'kinko-tree-empty', parent ? '空のフォルダー' : 'まだ何も入っていません。右の「＋」から入れられます。'));
        into.append(children);
      };
      fill(root.item, null, 1);
    }
    on.resized();
  }

  // ---- PC で、行をつかんで移す・ファイルを放して取り込む ----

  function drag(self: HTMLElement, id: Id): void {
    if (host.mobile) return;
    self.draggable = true;
    self.addEventListener('dragstart', (e) => {
      dragged = id;
      // 名前は渡さない。ほかの所へ放しても、何も起きない
      e.dataTransfer?.setData('application/x-kinko', '');
      if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
    });
    self.addEventListener('dragend', () => (dragged = null));
  }
  function dropInto(self: HTMLElement, id: Id | null): void {
    const takes = (e: DragEvent): boolean => service.phase() === 'unlocked' && (dragged !== null ? dragged !== id : !!e.dataTransfer?.types.includes('Files'));
    self.addEventListener('dragover', (e) => {
      if (!takes(e)) return;
      e.preventDefault();
      self.classList.add('kinko-is-drop');
    });
    self.addEventListener('dragleave', () => self.classList.remove('kinko-is-drop'));
    self.addEventListener('drop', (e) => {
      self.classList.remove('kinko-is-drop');
      if (!takes(e)) return;
      e.preventDefault();
      // つかんだまま一覧が描き直されると、dragged が残ることがある。ファイルが来ていれば、そちらを取る
      if (e.dataTransfer?.files.length) on.importFiles(id, [...e.dataTransfer.files]);
      else if (dragged !== null) on.move(dragged, id);
      dragged = null;
      if (id) state.expanded.add(id);
      state.open = true;
    });
  }

  render();
  return {
    refresh: render,
    select(id, reveal) {
      const moved = selected !== id;
      selected = id;
      if (reveal && id && service.phase() === 'unlocked') {
        state.open = true;
        for (let p = service.item(id)?.parentId, n = 0; p && n < 64; n++) {
          state.expanded.add(p);
          p = service.item(p)?.parentId;
        }
        render();
        box.querySelector(`[data-kinko-id="${id}"]`)?.scrollIntoView({ block: 'nearest' });
      } else if (moved) for (const r of box.querySelectorAll<HTMLElement>('[data-kinko-id]')) r.classList.toggle('is-active', r.dataset.kinkoId === id);
    },
    destroy() {
      wipeEl(box);
      box.remove();
    },
  };
}
