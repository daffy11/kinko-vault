// 金庫の画面全体。一覧と詳細をつなぎ、ロックした瞬間に、平文の入った物を同期的に全部捨てる。
import type { Id, ItemInfo, KinkoHost, KinkoService, KinkoUi, MenuEntry, VaultEvent, VaultPhase } from '../core/api.ts';
import { mountAuthView, type AuthViewHandle } from './auth-view.ts';
import { importFiles } from './files.ts';
import { mountMediaView, type MediaViewHandle } from './media-view.ts';
import { mountHistoryView, mountMergeView, type SubViewHandle } from './merge-history-view.ts';
import { createModalController } from './modal.ts';
import { mountNoteView, type NewNote, type NoteViewHandle } from './note-view.ts';
import { mountSettingsView, type SettingsViewHandle } from './settings-view.ts';
import { mountSidebar, itemIcon, type ListHandle } from './sidebar.ts';
import { clearEl, displayName, el, extensionTag, formatAgo, getErrorMessage, icon, isTextItem, lockNote, shortName, textButton, wipeEl } from './types.ts';

/** いま右側（狭い画面では手前）に出している物 */
type Detail =
  | { kind: 'home' }
  | { kind: 'note'; view: NoteViewHandle }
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
  const modalHost = el('div', 'kinko-modal-host');
  modalHost.hidden = true;
  const cover = el('div', 'kinko-cover');
  cover.hidden = true;
  cover.append(icon(host, 'lock'), el('div', '', '金庫の中身を隠しています'));
  // 取り込みのファイル選び。押した流れの中で開かないと、iPhone では開かない
  const picker = el('input', 'kinko-picker');
  picker.type = 'file';
  picker.multiple = true;
  picker.tabIndex = -1;
  let pickInto: Id | null = null;
  root.append(content, modalHost, cover, picker);
  container.append(root);
  const modal = createModalController(modalHost, host);

  const getGeneration = (): number => generation;
  const live = (gen: number): boolean => !destroyed && gen === generation && service.phase() === 'unlocked';
  const fail = (gen: number, e: unknown, fallback: string): void => {
    if (!destroyed && gen === generation) host.notice(getErrorMessage(e, fallback));
  };
  const setPane = (pane: 'list' | 'detail'): void => void (root.dataset.pane = pane);
  setPane('list');

  // ---- 詳細側の切り替え ----

  function dropDetail(): void {
    if (detail.kind !== 'home') detail.view.destroy();
    detail = { kind: 'home' };
    if (main) clearEl(main);
  }
  /** 編集中の内容を保存してから移る。保存できなければ移らない（知らせは編集画面が出す） */
  async function leave(): Promise<number | null> {
    const gen = generation;
    try {
      if (detail.kind === 'note') await detail.view.flush();
    } catch {
      return null;
    }
    return live(gen) && main ? gen : null;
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
      b.addEventListener('click', () => void open(item.id));
      rows.append(b);
    }
    const actions = el('div', 'kinko-btn-row');
    actions.append(
      textButton('新規ノート', () => void newNote(null), 'mod-cta'),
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
  async function back(): Promise<void> {
    if ((await leave()) === null) return;
    // 2 列の時は一覧が見えたままなので、詳細を閉じるだけ
    setPane('list');
    showHome();
  }

  async function open(id: Id, edit = false): Promise<void> {
    if (destroyed || service.phase() !== 'unlocked' || !main) return;
    if (detail.kind !== 'sub' && detailId() === id) {
      setPane('detail');
      if (edit && detail.kind === 'note') detail.view.edit();
      return;
    }
    if ((await leave()) === null) return;
    const item = service.item(id);
    if (item?.kind !== 'file') return showHome();
    dropDetail();
    recents = [id, ...recents.filter((r) => r !== id)].slice(0, 50);
    if (isTextItem(item)) mountNote(item, edit);
    else detail = { kind: 'media', id, view: mountMediaView(main, item, service, host, { back: () => void back(), openMerge, exportItem, itemMenu, lock: lockHere() }, getGeneration) };
    list?.select(id);
    setPane('detail');
  }
  async function newNote(parentId: Id | null, name = ''): Promise<void> {
    if ((await leave()) === null) return;
    dropDetail();
    list?.select(null);
    setPane('detail');
    mountNote({ name, parentId });
  }
  function mountNote(start: ItemInfo | NewNote, edit = false): void {
    const view = mountNoteView(
      main!,
      start,
      service,
      host,
      {
        back: () => void back(),
        openItem: (id) => void open(id),
        openTag(tag) {
          setPane('list');
          list?.search(tag);
        },
        openMerge,
        itemMenu,
        created(id) {
          recents = [id, ...recents];
          list?.select(id);
        },
        lock: lockHere(),
      },
      getGeneration,
    );
    detail = { kind: 'note', view };
    if (edit) view.edit();
  }
  function openMerge(id: Id): void {
    void sub(id, (item) => mountMergeView(main!, item, service, host, () => void open(id), getGeneration));
  }
  function openHistory(id: Id): void {
    void sub(id, (item) => mountHistoryView(main!, item, service, host, modal, () => void open(id), getGeneration));
  }
  async function sub(id: Id, mount: (item: ItemInfo) => SubViewHandle): Promise<void> {
    if ((await leave()) === null) return;
    const item = service.item(id);
    if (!item) return;
    dropDetail();
    detail = { kind: 'sub', id, view: mount(item) };
    list?.select(id);
    setPane('detail');
  }
  async function openSettings(): Promise<void> {
    if ((await leave()) === null) return;
    dropDetail();
    list?.select(null);
    detail = { kind: 'settings', view: mountSettingsView(main!, service, host, modal, () => void back(), getGeneration) };
    setPane('detail');
  }

  // ---- 項目の操作 ----

  /** 金庫を変える操作を行い、失敗だけを知らせる */
  async function change(run: () => Promise<unknown>, done: string, failed: string): Promise<boolean> {
    const gen = generation;
    try {
      await run();
      if (!live(gen)) return false;
      if (done) host.notice(done);
      return true;
    } catch (e) {
      fail(gen, e, failed);
      return false;
    }
  }
  async function takeFiles(parentId: Id | null, files: File[]): Promise<void> {
    const gen = generation;
    try {
      const made = await importFiles(service, parentId, files);
      if (!live(gen)) return;
      host.notice(`${made.length} 件を取り込みました。元のファイルは消していません。`);
      if (made.length === 1) await open(made[0]!.id);
    } catch (e) {
      fail(gen, e, '取り込めませんでした。');
    }
  }
  function chooseFiles(parentId: Id | null, accept = ''): void {
    pickInto = parentId;
    picker.accept = accept;
    picker.value = '';
    picker.click();
  }
  picker.addEventListener('change', () => {
    const files = [...(picker.files ?? [])];
    picker.value = '';
    if (files.length && service.phase() === 'unlocked') void takeFiles(pickInto, files);
  });
  async function createFolder(parentId: Id | null): Promise<void> {
    const name = await modal.prompt({ title: '新規フォルダー', label: 'フォルダーの名前', confirmLabel: '作る' });
    if (name) await change(() => service.createFolder(parentId, name), '', 'フォルダーを作れませんでした。');
  }
  async function rename(item: ItemInfo): Promise<void> {
    // .md は一覧で省いているので、ここでも見せずに、保存する時に付け直す
    const shown = displayName(item);
    const ext = item.name.slice(shown.length);
    const next = await modal.prompt({ title: '名前を変更', label: '新しい名前', initialValue: shown, confirmLabel: '変更する' });
    if (next && next !== shown) await change(() => service.rename(item.id, next + (ext && !next.toLowerCase().endsWith(ext.toLowerCase()) ? ext : '')), '', '名前を変えられませんでした。');
  }
  async function move(item: ItemInfo): Promise<void> {
    const gen = generation;
    const items = service.items();
    const inside = new Set<Id>([item.id]);
    for (let size = 0; size !== inside.size; ) {
      size = inside.size;
      for (const i of items) if (i.parentId && inside.has(i.parentId)) inside.add(i.id);
    }
    const byId = new Map(items.map((i) => [i.id, i]));
    const path = (i: ItemInfo): string => {
      const up = i.parentId ? byId.get(i.parentId) : null;
      return up ? `${path(up)} › ${i.name}` : i.name;
    };
    const folders = items
      .filter((i) => i.kind === 'folder' && !inside.has(i.id) && i.id !== item.parentId)
      .map((i) => ({ label: path(i), icon: 'folder', value: i.id as Id | null }))
      .sort((a, b) => a.label.localeCompare(b.label, 'ja', { numeric: true }));
    if (item.parentId !== null) folders.unshift({ label: '最上位', icon: 'home', value: null });
    if (!folders.length) return host.notice('移動先のフォルダーがありません。「＋」からフォルダーを作れます。');
    const to = await host.pick('移動先のフォルダー', folders);
    if (to !== undefined && live(gen)) await change(() => service.move(item.id, to), '移動しました。', '移動できませんでした。');
  }
  async function remove(item: ItemInfo): Promise<void> {
    const days = host.settings().retentionDays;
    const ok = await modal.confirm({
      title: 'ごみ箱へ移動',
      message: item.kind === 'folder' ? `「${item.name}」を、中身ごとごみ箱へ移動します。` : `「${displayName(item)}」をごみ箱へ移動します。`,
      warning: days ? `一覧の下の「ごみ箱」から戻せます。${days} 日ほど過ぎると、戻せなくなります。` : '一覧の下の「ごみ箱」から戻せます。',
      confirmLabel: 'ごみ箱へ移動',
      danger: true,
    });
    if (!ok || service.phase() !== 'unlocked') return;
    if (!(await change(() => service.remove(item.id), 'ごみ箱へ移動しました。', '移動できませんでした。'))) return;
    const id = detailId();
    if (id && !service.item(id)) {
      setPane('list');
      showHome();
    }
  }
  async function exportItem(item: ItemInfo): Promise<void> {
    const ok = await modal.confirm({
      title: '端末へ書き出す（平文）',
      message: `「${displayName(item)}」を、暗号化を外して端末へ書き出します。`,
      warning: '書き出したファイルは、誰でも開けます。使い終わったら、端末から消してください。',
      confirmLabel: '平文のまま書き出す',
      danger: true,
    });
    if (!ok || service.phase() !== 'unlocked') return;
    await change(
      async () => {
        const data = await service.read(item.id);
        await host.exportFile(item.name, item.mime ?? 'application/octet-stream', data);
        data.fill(0);
      },
      '書き出しました。',
      '書き出せませんでした。',
    );
  }
  const addEntries = (into: Id | null): MenuEntry[] => [
    { title: into ? 'ここに新規ノート' : '新規ノート', icon: 'file-plus', run: () => void newNote(into) },
    { title: into ? 'ここに写真を追加' : '写真を追加', icon: 'image-plus', run: () => chooseFiles(into, 'image/*') },
    { title: into ? 'ここにファイルを取り込む' : 'ファイルを取り込む', icon: 'import', run: () => chooseFiles(into) },
    { title: into ? 'ここに新規フォルダー' : '新規フォルダー', icon: 'folder-plus', run: () => void createFolder(into) },
  ];
  function itemMenu(item: ItemInfo, at: MouseEvent | HTMLElement): void {
    const now = service.item(item.id);
    if (!now) return;
    const file = now.kind === 'file';
    host.menu(at, [
      ...(now.conflict ? ([{ title: '分岐を統合', icon: 'git-merge', tone: 'warn', run: () => openMerge(now.id) }, 'line'] as MenuEntry[]) : []),
      ...(file ? [] : ([...addEntries(now.id), 'line'] as MenuEntry[])),
      ...(file && isTextItem(now) && detailId() !== now.id ? [{ title: '編集で開く', icon: 'square-pen', run: () => void open(now.id, true) }] : []),
      { title: '名前を変更', icon: 'pencil', run: () => void rename(now) },
      { title: 'フォルダーへ移動', icon: 'folder-input', run: () => void move(now) },
      ...(file
        ? [
            { title: '版の履歴', icon: 'history', run: () => openHistory(now.id) },
            { title: '端末へ書き出す（平文）', icon: 'share', run: () => void exportItem(now) },
          ]
        : []),
      'line',
      { title: 'ごみ箱へ移動', icon: 'trash-2', tone: 'danger', run: () => void remove(now) },
    ]);
  }
  function moreMenu(at: HTMLElement): void {
    const count = service.warnings().length;
    host.menu(at, [
      { title: count ? `金庫の設定（警告 ${count} 件）` : '金庫の設定', icon: count ? 'alert-triangle' : 'settings', ...(count && { tone: 'warn' as const }), run: () => void openSettings() },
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
      if (detail.kind === 'note') await detail.view.flush();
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
    wipeEl(modalHost);
    modal.closeAllSync();
    dropDetail();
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
        open: (id) => void open(id),
        newNote: (parentId, name) => void newNote(parentId, name),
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
      if (detail.kind === 'note' || detail.kind === 'media') detail.view.onItemsUpdated();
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
    if (active.closest('.kinko-form, .kinko-modal')) {
      active.closest('form, .kinko-modal')?.querySelector('button[type="submit"], .kinko-modal-footer')?.scrollIntoView({ block: 'nearest' });
      active.scrollIntoView({ block: 'nearest' });
    } else if (detail.kind === 'note') detail.view.reveal();
  });
  watch.observe(root);

  const stopListening = service.on(onEvent);
  render(phase, true);

  return {
    async flush(orStash) {
      if (detail.kind === 'note') await detail.view.flush(orStash);
    },
    cover(on) {
      if (on === covered) return;
      covered = on;
      cover.hidden = !on;
      root.classList.toggle('kinko-is-covered', on);
      if (on) host.closePopups();
    },
    open: (id) => void open(id),
    commands() {
      if (phase !== 'unlocked' || covered) return {};
      return {
        'new-note': () => void newNote(null),
        'add-photo': () => chooseFiles(null, 'image/*'),
        search() {
          setPane('list');
          list?.search();
        },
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
