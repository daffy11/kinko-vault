// 1 つの項目を、普段のノートと同じ「タブ」で見せる画面。上の帯は出さず、操作は Obsidian の「…」にまとめる。
import type { Id, KinkoHost, KinkoService, KinkoUi, VaultEvent, VaultPhase } from '../core/api.ts';
import { mountMediaView, type MediaViewHandle } from './media-view.ts';
import { mountHistoryView, mountMergeView, type SubViewHandle } from './merge-history-view.ts';
import { createModalController } from './modal.ts';
import { mountNoteView, type NoteViewHandle } from './note-view.ts';
import { clearEl, displayName, el, icon, isTextItem, textButton, wipeEl } from './types.ts';

/** 見せる物。parentId と name は、まだ保存していない新しいノート */
export type Target = { id: Id; show?: 'merge' | 'history' } | { parentId: Id | null; name: string };

export interface ItemScreenCallbacks {
  unlock(): void;
  open(id: Id): void;
  openTag(tag: string): void;
  exportItem(id: Id): void;
  /** 題・項目・閲覧と編集のどれかが変わった */
  changed(): void;
}
export interface ItemScreen extends KinkoUi {
  show(target: Target | null, edit?: boolean): Promise<void>;
  itemId(): Id | null;
  /** いま見せている題。ロック中は空 */
  title(): string;
  /** 閲覧と編集を切り替えられる時の、いまの形 */
  mode(): 'read' | 'edit' | null;
}
type Detail = { kind: 'none' | 'missing' } | { kind: 'note'; view: NoteViewHandle } | { kind: 'media'; view: MediaViewHandle } | { kind: 'sub'; view: SubViewHandle };

export function createItemScreen(container: HTMLElement, service: KinkoService, host: KinkoHost, on: ItemScreenCallbacks): ItemScreen {
  clearEl(container);
  let destroyed = false;
  /** ロックのたびに増える。前の世代の非同期処理は、結果を捨てる */
  let generation = 0;
  let phase: VaultPhase = service.phase();
  let target: Target | null = null;
  let detail: Detail = { kind: 'none' };
  let covered = false;

  const root = el('div', 'kinko-root kinko-tab');
  root.classList.toggle('kinko-is-mobile', host.mobile);
  const content = el('div', 'kinko-content');
  const main = el('main', 'kinko-main');
  content.append(main);
  const cover = el('div', 'kinko-cover');
  cover.hidden = true;
  cover.append(icon(host, 'lock'), el('div', '', '金庫の中身を隠しています'));
  root.append(content, cover);
  container.append(root);
  const modal = createModalController(host);
  const getGeneration = (): number => generation;
  const idOf = (t: Target | null): Id | null => (t && 'id' in t ? t.id : null);

  function drop(): void {
    if ('view' in detail) detail.view.destroy();
    detail = { kind: 'none' };
    clearEl(main);
  }
  /** ロック中と、項目が見つからない時の、真ん中の案内 */
  function message(iconName: string, title: string, text: string, label: string, run: () => void): void {
    const box = el('div', 'kinko-empty kinko-tab-message');
    box.append(icon(host, iconName, 'kinko-tab-emblem'), el('div', 'kinko-empty-title', title), el('p', 'kinko-empty-text', text), textButton(label, run, 'mod-cta'));
    main.append(box);
  }

  function render(edit = false): void {
    drop();
    root.dataset.kind = 'message';
    if (phase !== 'unlocked') {
      if (phase === 'locked') message('lock', '金庫はロックされています', '解除すると、続きから開きます。', 'ロックを解除', on.unlock);
      else message('vault', '金庫がまだありません', 'この Vault に金庫を作るか、同期が終わるのを待ってください。', '金庫を作る', on.unlock);
      return on.changed();
    }
    const id = idOf(target);
    const item = id ? service.item(id) : null;
    if (!target || (id && item?.kind !== 'file')) {
      detail = { kind: 'missing' };
      message('file-question', 'この項目は見つかりません', 'ごみ箱へ移したか、まだこの端末に同期が届いていません。', '読み直す', () => void service.refresh().then(() => void retry()));
      return on.changed();
    }
    const show = 'id' in target ? target.show : undefined;
    const back = (): void => void screen.show({ id: id! });
    const openMerge = (): void => void screen.show({ id: id!, show: 'merge' });
    if (item && show) {
      root.dataset.kind = 'sub';
      detail = { kind: 'sub', view: show === 'merge' ? mountMergeView(main, item, service, host, back, getGeneration) : mountHistoryView(main, item, service, host, modal, back, getGeneration) };
    } else if (item && !isTextItem(item)) {
      root.dataset.kind = 'media';
      detail = { kind: 'media', view: mountMediaView(main, item, service, host, { back: null, openMerge, exportItem: () => on.exportItem(item.id), itemMenu: () => undefined, lock: null }, getGeneration) };
    } else {
      root.dataset.kind = 'note';
      const view = mountNoteView(
        main,
        item ?? (target as { parentId: Id | null; name: string }),
        service,
        host,
        {
          back: null,
          openItem: on.open,
          openTag: on.openTag,
          openMerge: (merge) => void screen.show({ id: merge, show: 'merge' }),
          itemMenu: () => undefined,
          created(made) {
            target = { id: made };
            on.changed();
          },
          changed: () => on.changed(),
          lock: null,
        },
        getGeneration,
      );
      detail = { kind: 'note', view };
      if (edit) view.edit();
    }
    on.changed();
  }
  function retry(): void {
    const id = idOf(target);
    if (!destroyed && detail.kind === 'missing' && id && service.item(id)?.kind === 'file') render();
  }

  /** 平文の入った物を、同期的に全部捨てる */
  function wipe(): void {
    generation++;
    wipeEl(main);
    drop();
  }
  function onEvent(ev: VaultEvent): void {
    if (destroyed) return;
    if (ev.type === 'phase') {
      if (ev.phase === phase) return;
      phase = ev.phase;
      wipe();
      // まだ保存していない新しいノートは、ロックで閉じる（書きかけは、ロックの前に保存か退避が済んでいる）
      if (phase !== 'unlocked' && target && !('id' in target)) target = null;
      render();
    } else if (ev.type === 'items' && phase === 'unlocked') {
      const id = idOf(target);
      // ごみ箱へ移したか、別の端末で消された。書きかけがある時は、閉じずに残す
      if (id && detail.kind !== 'missing' && !service.item(id) && !(detail.kind === 'note' && detail.view.dirty())) return render();
      if (detail.kind === 'note' || detail.kind === 'media') detail.view.onItemsUpdated();
      else retry();
      on.changed();
    }
  }

  // スマホのキーボードが出て低くなった時に、書いている行を見える所へ送る
  let height = 0;
  const watch = new ResizeObserver(() => {
    const shrunk = root.clientHeight < height;
    height = root.clientHeight;
    root.classList.toggle('kinko-is-short', height > 0 && height < 480);
    if (shrunk && detail.kind === 'note' && root.contains(root.ownerDocument.activeElement)) detail.view.reveal();
  });
  watch.observe(root);
  const stopListening = service.on(onEvent);

  const screen: ItemScreen = {
    async show(next, edit = false) {
      const same = next && idOf(next) !== null && idOf(next) === idOf(target) && !('show' in next && next.show) && detail.kind !== 'sub' && detail.kind !== 'missing';
      if (same && phase === 'unlocked') {
        if (edit && detail.kind === 'note') detail.view.edit();
        return;
      }
      if (detail.kind === 'note') await detail.view.flush(true).catch(() => undefined);
      if (destroyed) return;
      generation++;
      target = next;
      render(edit);
    },
    itemId: () => idOf(target),
    title() {
      if (phase !== 'unlocked' || covered) return '';
      if (detail.kind === 'note') return detail.view.title();
      const id = idOf(target);
      const item = id ? service.item(id) : null;
      return item ? displayName(item) : '';
    },
    mode: () => (detail.kind === 'note' && detail.view.commands()['toggle-mode'] ? detail.view.mode() : null),
    async flush(orStash) {
      if (detail.kind === 'note') await detail.view.flush(orStash);
    },
    cover(hide) {
      if (hide === covered) return;
      covered = hide;
      cover.hidden = !hide;
      root.classList.toggle('kinko-is-covered', hide);
      on.changed();
    },
    open: on.open,
    commands: () => (phase === 'unlocked' && !covered && detail.kind === 'note' ? detail.view.commands() : {}),
    destroy() {
      if (destroyed) return;
      destroyed = true;
      stopListening();
      watch.disconnect();
      wipe();
      target = null;
      clearEl(container);
    },
  };
  render();
  return screen;
}
