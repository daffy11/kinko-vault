// 金庫の画面全体。一覧と詳細をつなぎ、ロックした瞬間に、平文の入った物を同期的に全部捨てる。
import type { Id, ItemInfo, KinkoHost, KinkoService, KinkoUi, VaultEvent, VaultPhase } from '../core/api.ts';
import { createActions } from './actions.ts';
import { mountAuthView, type AuthViewHandle } from './auth-view.ts';
import { mountMediaView, type MediaViewHandle } from './media-view.ts';
import { mountHistoryView, mountMergeView, type SubViewHandle } from './merge-history-view.ts';
import { createModalController } from './modal.ts';
import { createNoteKeeper, type KeptNote } from './note-keeper.ts';
import { mountNoteView, type NewNote } from './note-view.ts';
import { mountSettingsView, type SettingsViewHandle } from './settings-view.ts';
import { mountSidebar, itemIcon, type ListHandle } from './sidebar.ts';
import { clearEl, el, extensionTag, formatAgo, icon, isTextItem, lockNote, shortName, textButton, wipeEl } from './types.ts';

/** いま右側（狭い画面では手前）に出している物 */
type Detail =
  | { kind: 'home' }
  | ({ kind: 'note' } & KeptNote)
  | { kind: 'media'; id: Id; view: MediaViewHandle }
  | { kind: 'sub'; id: Id; view: SubViewHandle }
  | { kind: 'settings'; view: SettingsViewHandle };

export function createKinkoApp(container: HTMLElement, service: KinkoService, host: KinkoHost): KinkoUi {
  clearEl(container);
  let destroyed = false;
  /** ロックのたびに増える。前の世代の非同期処理は、結果を捨てる */
  let generation = 0;
  let phase: VaultPhase = service.phase();
  let detail: Detail = { kind: 'home' };
  let list: ListHandle | null = null;
  let auth: AuthViewHandle | null = null;
  let main: HTMLElement | null = null;
  let recents: Id[] = [];
  let ownLock = false;
  let covered = false;

  const root = el('div', 'kinko-root');
  root.classList.toggle('kinko-is-mobile', host.mobile);
  const content = el('div', 'kinko-content');
  const cover = el('div', 'kinko-cover');
  cover.hidden = true;
  cover.append(icon(host, 'lock'), el('div', '', '金庫の中身を隠しています'));
  const modal = createModalController(host);
  const keeper = createNoteKeeper(host);
  const flush = async (orStash?: boolean): Promise<void> => void (await Promise.all([keeper.flush(orStash), detail.kind === 'note' ? detail.view.flush(orStash) : detail.kind === 'sub' && detail.view.flush?.(orStash)]));
  const getGeneration = (): number => generation;
  const actions = createActions(
    service,
    host,
    modal,
    {
      open,
      newNote: (into) => newNote(into),
      openMerge,
      openHistory,
      save: () => host.saveAll?.() ?? flush(),
      removed() {
        const id = detailId();
        if (!id || service.item(id)) return;
        setPane('list');
        showHome();
      },
    },
    getGeneration,
  );
  const { change, chooseFiles, takeFiles, addEntries, exportItem } = actions;
  root.append(content, cover, actions.picker);
  container.append(root);
  const setPane = (pane: 'list' | 'detail'): void => void (root.dataset.pane = pane);
  setPane('list');

  // ---- 詳細側の切り替え ----

  function dropDetail(): void {
    if (detail.kind !== 'home') detail.view.destroy();
    detail = { kind: 'home' };
    if (main) clearEl(main);
  }
  /** いまの項目を画面から外す。書きかけの保存は、裏で続ける。ロック中は false */
  function leave(): boolean {
    if (destroyed || service.phase() !== 'unlocked' || !main) return false;
    if (detail.kind === 'sub') void detail.view.flush?.(true).catch(() => host.notice('統合の書きかけを保存できませんでした。'));
    if (detail.kind === 'note') {
      const { box, view } = detail;
      detail = { kind: 'home' };
      keeper.leave({ box, view });
    }
    dropDetail();
    return true;
  }
  const detailId = (): Id | null => (detail.kind === 'note' ? detail.view.itemId() : detail.kind === 'media' || detail.kind === 'sub' ? detail.id : null);

  function showHome(): void {
    if (!main) return;
    dropDetail();
    list?.select(null);
    const box = el('div', 'kinko-empty kinko-home');
    const items = recentItems().slice(0, 8);
    box.append(el('div', 'kinko-empty-title', items.length ? '最近使った項目' : '金庫は空です'));
    const rows = el('div', 'kinko-home-list');
    for (const item of items) {
      const b = el('button', 'kinko-home-row clickable-icon');
      b.type = 'button';
      b.append(icon(host, itemIcon(item)), el('span', 'kinko-name', shortName(item)));
      if (extensionTag(item)) b.append(el('span', 'kinko-ext', extensionTag(item)));
      b.append(el('span', 'kinko-hit-meta', formatAgo(item.modifiedAt)));
      b.addEventListener('click', () => open(item.id));
      rows.append(b);
    }
    const actions = el('div', 'kinko-btn-row');
    actions.append(
      textButton('新規ノート', () => newNote(null), 'mod-cta'),
      textButton('ファイルを取り込む', () => chooseFiles(null)),
    );
    box.append(rows, actions);
    main.append(box);
  }
  function recentItems(): ItemInfo[] {
    const at = new Map(recents.map((id, i) => [id, i]));
    return service
      .items()
      .filter((i) => i.kind === 'file')
      .sort((a, b) => (at.get(a.id) ?? Infinity) - (at.get(b.id) ?? Infinity) || b.modifiedAt - a.modifiedAt);
  }
  function back(): void {
    if (!leave()) return;
    // 2 列の時は一覧が見えたままなので、詳細を閉じるだけ
    setPane('list');
    showHome();
  }

  function open(id: Id, edit = false): void {
    if (destroyed || service.phase() !== 'unlocked' || !main) return;
    if (detail.kind !== 'sub' && detailId() === id) {
      setPane('detail');
      if (edit && detail.kind === 'note') detail.view.edit();
      return;
    }
    if (!leave()) return;
    const item = service.item(id);
    if (item?.kind !== 'file') return showHome();
    recents = [id, ...recents.filter((r) => r !== id)].slice(0, 50);
    if (isTextItem(item)) mountNote(item, edit);
    else detail = { kind: 'media', id, view: mountMediaView(main, item, service, host, { back, openMerge, exportItem, itemMenu: hereMenu, lock: lockHere() }, getGeneration) };
    list?.select(id);
    setPane('detail');
  }
  function newNote(parentId: Id | null, name = ''): void {
    if (!leave()) return;
    list?.select(null);
    setPane('detail');
    mountNote({ name, parentId });
  }
  function mountNote(start: ItemInfo | NewNote, edit = false): void {
    const kept = 'id' in start && keeper.take(start.id);
    if (kept) {
      main!.append(kept.box);
      detail = { kind: 'note', ...kept };
      if (edit) kept.view.edit();
      return;
    }
    const box = el('div', 'kinko-slot');
    main!.append(box);
    const view = mountNoteView(
      box,
      start,
      service,
      host,
      {
        back,
        openItem: (id) => open(id),
        openTag(tag) {
          setPane('list');
          list?.search(tag);
        },
        openMerge,
        itemMenu: hereMenu,
        created(id) {
          recents = [id, ...recents];
          // 別の項目へ移った後に、裏で保存が済んだ分では、一覧の印を動かさない
          if (detail.kind === 'note' && detail.box === box) list?.select(id);
        },
        lock: lockHere(),
      },
      getGeneration,
    );
    detail = { kind: 'note', box, view };
    if (edit) view.edit();
  }
  function openMerge(id: Id): void {
    sub(id, (item) => mountMergeView(main!, item, service, host, () => open(id), getGeneration));
  }
  function openHistory(id: Id): void {
    sub(id, (item) => mountHistoryView(main!, item, service, host, modal, () => open(id), getGeneration));
  }
  function sub(id: Id, mount: (item: ItemInfo) => SubViewHandle): void {
    const item = service.item(id);
    if (!item || !leave()) return;
    detail = { kind: 'sub', id, view: mount(item) };
    list?.select(id);
    setPane('detail');
  }
  function openSettings(): void {
    if (!leave()) return;
    list?.select(null);
    detail = { kind: 'settings', view: mountSettingsView(main!, service, host, modal, back, (id) => open(id), getGeneration) };
    setPane('detail');
  }

  function itemMenu(item: ItemInfo, at: MouseEvent | HTMLElement): void {
    const entries = actions.itemEntries(item);
    if (entries.length) host.menu(at, entries);
  }
  /** 開いている画面の「…」 */
  function hereMenu(item: ItemInfo | null, at: HTMLElement): void {
    host.menu(at, actions.hereEntries(item, detail.kind === 'note' ? { mode: detail.view.markdown ? detail.view.mode() : null, run: detail.view.commands() } : null));
  }
  function moreMenu(at: HTMLElement): void {
    const count = service.warnings().length;
    host.menu(at, [
      { title: count ? `金庫の設定（警告 ${count} 件）` : '金庫の設定', icon: count ? 'alert-triangle' : 'settings', ...(count && { tone: 'warn' as const }), run: openSettings },
      { title: '同期を読み直す', icon: 'refresh-cw', run: () => void change(() => service.refresh(), '同期の最新の状態を読みました。', '読み直せませんでした。') },
      { title: 'ごみ箱', icon: 'trash-2', run: () => list?.showTrash() },
      'line',
      { title: lockNote(host), icon: 'timer', disabled: true },
      { title: 'いますぐロック', icon: 'lock', run: () => void lock() },
    ]);
  }

  // ---- ロック ----

  async function lock(): Promise<void> {
    if (service.phase() !== 'unlocked') return;
    try {
      // ほかのタブの書きかけも、全部保存してから
      await (host.saveAll?.() ?? flush());
    } catch {
      return host.notice('書きかけを保存できないため、ロックしていません。空き容量などを確かめてください。');
    }
    if (!destroyed) service.lock();
  }
  const lockHere = (): (() => void) | null => (ownLock ? () => void lock() : null);

  /** 一覧・編集欄・プレビュー・Blob・入力を、同期的に全部捨てる */
  function wipe(): void {
    generation++;
    host.closePopups();
    // 先に文字を消す。外した要素への参照がどこかに残っていても、名前や本文は読めない
    wipeEl(content);
    dropDetail();
    keeper.wipe();
    list?.destroy();
    auth?.destroy();
    list = auth = main = null;
    recents = [];
    setPane('list');
    clearEl(content);
  }
  function render(next: VaultPhase, byUser: boolean): void {
    phase = next;
    wipe();
    if (destroyed) return;
    ownLock = next === 'unlocked' ? !host.showLock(() => void lock()) : (host.showLock(null), false);
    if (next !== 'unlocked') {
      // ほかの欄で書いている途中に自動でロックした時は、焦点を奪わない
      const active = root.ownerDocument.activeElement;
      auth = mountAuthView(content, next, service, host, getGeneration, byUser || (!host.mobile && (!active || active === root.ownerDocument.body)));
      return;
    }
    const side = el('aside', 'kinko-side');
    side.setAttribute('aria-label', '項目の一覧');
    main = el('main', 'kinko-main');
    content.append(side, main);
    list = mountSidebar(
      side,
      service,
      host,
      {
        open: (id) => open(id),
        newNote,
        itemMenu,
        addMenu: (at) => host.menu(at, addEntries(null)),
        moreMenu,
        importFiles: (parentId, files) => void takeFiles(parentId, files),
        restore: (item) => void change(() => service.restore(item.id), '元の場所へ戻しました。', '戻せませんでした。'),
        recents: () => recents,
        lock: lockHere(),
      },
      getGeneration,
    );
    list.setWarnings(service.warnings().length);
    showHome();
  }

  function onEvent(ev: VaultEvent): void {
    if (destroyed) return;
    if (ev.type === 'phase') {
      if (ev.phase !== 'unlocked' || phase !== 'unlocked') render(ev.phase, false);
    } else if (phase !== 'unlocked') return;
    else if (ev.type === 'items') {
      list?.refresh();
      const id = detailId();
      // 開いている物を、サイドバーか別の端末でごみ箱へ移した。書きかけがある時は、閉じずに残す
      if (id && !service.item(id) && detail.kind !== 'sub' && !(detail.kind === 'note' && detail.view.dirty())) back();
      else if (detail.kind === 'note' || detail.kind === 'media') detail.view.onItemsUpdated();
      else if (detail.kind === 'home') showHome();
    } else if (ev.type === 'warnings') {
      list?.setWarnings(service.warnings().length);
      if (detail.kind === 'settings') detail.view.refreshWarnings();
    } else if (ev.type === 'progress') {
      if (detail.kind === 'settings') detail.view.updateProgress(ev.label, ev.done, ev.total);
    } else {
      if (ev.saved) host.notice(`前回保存できなかった書きかけを ${ev.saved} 件、保存しました。`);
      if (ev.left) host.notice(`保存できていない書きかけが、この端末に ${ev.left} 件残っています。次に開いた時に、もう一度試します。`);
    }
  }

  // スマホのキーボードが出ると、画面全体が低くなる。入力中の欄と、その送信ボタンを見える所へ送る
  let height = 0;
  const watch = new ResizeObserver(() => {
    const shrunk = root.clientHeight < height;
    height = root.clientHeight;
    // 低い間は、飾りと余白を詰める
    root.classList.toggle('kinko-is-short', height > 0 && height < 480);
    const active = root.ownerDocument.activeElement;
    if (!shrunk || !active || !root.contains(active)) return;
    if (active.closest('.kinko-form')) {
      active.closest('form')?.querySelector('button[type="submit"]')?.scrollIntoView({ block: 'nearest' });
      active.scrollIntoView({ block: 'nearest' });
    } else if (detail.kind === 'note') detail.view.reveal();
  });
  watch.observe(root);

  const stopListening = service.on(onEvent);
  render(phase, true);

  return {
    flush,
    cover(on) {
      if (on === covered) return;
      covered = on;
      cover.hidden = !on;
      root.classList.toggle('kinko-is-covered', on);
      if (on) host.closePopups();
    },
    open: (id) => open(id),
    findTag(tag) {
      setPane('list');
      list?.search(tag);
    },
    commands() {
      if (phase !== 'unlocked' || covered) return {};
      return {
        'new-note': () => newNote(null),
        'add-photo': () => chooseFiles(null, 'image/*'),
        search() {
          setPane('list');
          list?.search();
        },
        trash() {
          setPane('list');
          list?.showTrash();
        },
        settings: openSettings,
        ...(detail.kind === 'note' && detail.view.commands()),
      };
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      stopListening();
      watch.disconnect();
      wipe();
      host.showLock(null);
      clearEl(container);
    },
  };
}
