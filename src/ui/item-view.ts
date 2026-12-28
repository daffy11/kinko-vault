// 1 つの項目を、普段のノートと同じ「タブ」で見せる画面。上の帯は出さず、操作は Obsidian の「…」にまとめる。
import type { Id, KinkoHost, KinkoService, KinkoUi, UiCommand, VaultEvent, VaultPhase } from '../core/api.ts';
import { mountMediaView, type MediaViewHandle } from './media-view.ts';
import { mountHistoryView, mountMergeView, type SubViewHandle } from './merge-history-view.ts';
import type { NoteActs } from './actions.ts';
import { createModalController } from './modal.ts';
import { createNoteKeeper, type KeptNote } from './note-keeper.ts';
import { mountNoteView } from './note-view.ts';
import { clearEl, displayName, el, icon, isMarkdownItem, isTextItem, textButton, wipeEl } from './types.ts';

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
  /** null は「見つからない」の案内 */
  show(target: Target | null, edit?: boolean): void;
  /** 次の物が来るまで、何も出さない */
  clear(): void;
  itemId(): Id | null;
  /** いま見せている題。ロック中は空 */
  title(): string;
  /** 閲覧と編集の、いまの形。ロック中は、解除した時に開く形。切り替えられない物なら null、入れ替えている途中なら undefined */
  mode(): 'read' | 'edit' | null | undefined;
  /** 「…」に出す、ノートの操作。ノートでなければ null */
  acts(): NoteActs | null;
}
type Detail = { kind: 'none' | 'missing' } | ({ kind: 'note' } & KeptNote) | { kind: 'media'; view: MediaViewHandle } | { kind: 'sub'; view: SubViewHandle };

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
  const keeper = createNoteKeeper(host);
  const getGeneration = (): number => generation;
  const idOf = (t: Target | null): Id | null => (t && 'id' in t ? t.id : null);

  function drop(): void {
    if ('view' in detail) detail.view.destroy();
    detail = { kind: 'none' };
    clearEl(main);
  }
  /** ロック中と、項目が見つからない時の、真ん中の案内 */
  function message(iconName: string, title: string, text: string, label = '', run: () => void = () => undefined): void {
    const box = el('div', 'kinko-empty kinko-tab-message');
    box.append(icon(host, iconName, 'kinko-tab-emblem'), el('div', 'kinko-empty-title', title), el('p', 'kinko-empty-text', text));
    if (label) box.append(textButton(label, run, 'mod-cta'));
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
    const show = target && 'id' in target ? target.show : undefined;
    if (item?.kind === 'folder' && show !== 'merge') {
      // フォルダーの分かれた版を統合した後
      detail = { kind: 'missing' };
      message('folder', 'フォルダーの版をまとめました', '中身は、ファイル一覧の「金庫」から開けます。');
      return on.changed();
    }
    if (!target || (id && !item)) {
      detail = { kind: 'missing' };
      message('file-question', 'この項目は見つかりません', 'ごみ箱へ移したか、まだこの端末に同期が届いていません。', '読み直す', () => void service.refresh().then(() => void retry()));
      return on.changed();
    }
    const back = (): void => screen.show({ id: id! });
    const openMerge = (): void => screen.show({ id: id!, show: 'merge' });
    if (item && show) {
      root.dataset.kind = 'sub';
      detail = { kind: 'sub', view: show === 'merge' ? mountMergeView(main, item, service, host, back, getGeneration) : mountHistoryView(main, item, service, host, modal, back, getGeneration) };
    } else if (item && !isTextItem(item)) {
      root.dataset.kind = 'media';
      detail = { kind: 'media', view: mountMediaView(main, item, service, host, { back: null, openMerge, exportItem: () => on.exportItem(item.id), itemMenu: () => undefined, lock: null }, getGeneration) };
    } else {
      root.dataset.kind = 'note';
      const kept = id && keeper.take(id);
      if (kept) {
        main.append(kept.box);
        detail = { kind: 'note', ...kept };
        if (edit) kept.view.edit();
        return on.changed();
      }
      const box = el('div', 'kinko-slot');
      main.append(box);
      const view = mountNoteView(
        box,
        item ?? (target as { parentId: Id | null; name: string }),
        service,
        host,
        {
          back: null,
          openItem: on.open,
          openTag: on.openTag,
          openMerge: (merge) => screen.show({ id: merge, show: 'merge' }),
          itemMenu: () => undefined,
          created(made) {
            // 別の項目へ移った後に、裏で保存が済んだ分では、いまの画面を変えない
            if (detail.kind !== 'note' || detail.box !== box) return;
            target = { id: made };
            on.changed();
          },
          changed: () => on.changed(),
          lock: null,
        },
        getGeneration,
      );
      detail = { kind: 'note', box, view };
      if (edit) view.edit();
    }
    on.changed();
  }
  /** いまのノートを画面から外す。書きかけの保存は、裏で続ける */
  function leave(): void {
    if (detail.kind === 'sub') void detail.view.flush?.(true).catch(() => host.notice('統合の書きかけを保存できませんでした。'));
    if (detail.kind !== 'note') return;
    const { box, view } = detail;
    detail = { kind: 'none' };
    keeper.leave({ box, view });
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
    keeper.wipe();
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
    show(next, edit = false) {
      const same = next && idOf(next) !== null && idOf(next) === idOf(target) && !('show' in next && next.show) && detail.kind !== 'sub' && detail.kind !== 'missing';
      if (same && phase === 'unlocked') {
        if (edit && detail.kind === 'note') detail.view.edit();
        return;
      }
      if (destroyed) return;
      leave();
      target = next;
      render(edit);
    },
    clear() {
      if (destroyed) return;
      leave();
      target = null;
      drop();
      on.changed();
    },
    itemId: () => idOf(target),
    title() {
      if (phase !== 'unlocked' || covered) return '';
      if (detail.kind === 'note') return detail.view.title();
      const id = idOf(target);
      const item = id ? service.item(id) : null;
      return item ? displayName(item) : '';
    },
    mode() {
      if (phase !== 'unlocked') return phase === 'locked' ? host.settings().openIn : null;
      return detail.kind === 'none' ? undefined : detail.kind === 'note' && detail.view.markdown ? detail.view.mode() : null;
    },
    acts() {
      if (phase !== 'unlocked') return null;
      if (detail.kind === 'note') return { mode: detail.view.markdown ? detail.view.mode() : null, run: detail.view.commands() };
      const id = idOf(target);
      const item = id ? service.item(id) : null;
      if (detail.kind !== 'sub' || !item || !isTextItem(item)) return null;
      // 統合と履歴の画面からは、ノートへ戻ってから行う
      const run = (command: UiCommand, edit = false) => (): void => {
        screen.show({ id: item.id }, edit);
        if (detail.kind === 'note' && !edit) detail.view.commands()[command]?.();
      };
      const markdown = isMarkdownItem(item);
      return { mode: markdown ? 'read' : null, run: { find: run('find'), ...(markdown && { 'toggle-mode': run('toggle-mode', true), 'insert-secret': run('insert-secret'), 'make-password': run('make-password') }) } };
    },
    async flush(orStash) {
      await Promise.all([keeper.flush(orStash), detail.kind === 'note' ? detail.view.flush(orStash) : detail.kind === 'sub' && detail.view.flush?.(orStash)]);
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
