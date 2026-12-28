// ノートと文字ファイルの画面。前からあるノートは閲覧で、新しいノートは編集で開く。
import type { EditorOptions, Id, ItemInfo, KinkoHost, KinkoService, NoteEditor, UiCommand } from '../core/api.ts';
import { freeName, importFiles, safeName } from './files.ts';
import { mountMarkdownPreview, renderEmbed, type PreviewHandle } from './markdown-preview.ts';
import { createOwnEditor } from './own-editor.ts';
import {
  clearEl,
  detailBar,
  displayName,
  el,
  getErrorCode,
  getErrorMessage,
  icon,
  iconButton,
  isAllowedExternalUrl,
  isMarkdownItem,
  resolveVaultItemByName,
  safeDecodeURIComponent,
  setIconButton,
  textButton,
} from './types.ts';

/** まだ 1 度も保存していないノート。名前か本文を書くまで、金庫には作らない */
export interface NewNote {
  name: string;
  parentId: Id | null;
}
export interface NoteViewCallbacks {
  back(): void;
  openItem(id: Id): void;
  openTag(tag: string): void;
  openMerge(id: Id): void;
  itemMenu(item: ItemInfo, at: HTMLElement): void;
  /** 新しいノートを、初めて保存した */
  created(id: Id): void;
  /** ヘッダーにロックのボタンを出せない時だけ渡す */
  lock: (() => void) | null;
}
export interface NoteViewHandle {
  itemId(): Id | null;
  edit(): void;
  flush(orStash?: boolean): Promise<void>;
  onItemsUpdated(): void;
  /** 画面が低くなった時に、書いている行を見える所へ送る */
  reveal(): void;
  commands(): Partial<Record<UiCommand, () => void>>;
  destroy(): void;
}

type Status = 'loading' | 'new' | 'saved' | 'dirty' | 'saving' | 'error' | 'waiting';
const AUTOSAVE_MS = 10_000;
/** 自動ロックの時に、保存を待つ長さ。過ぎたら、端末に退避してロックする */
const LOCK_WAIT_MS = 6_000;
const STATUS: Record<Status, string> = {
  loading: '読み込んでいます…',
  new: '書き始めると保存します',
  saved: '保存済み',
  dirty: '未保存（押すと保存）',
  saving: '保存しています…',
  error: '保存できません（押すと再試行）',
  waiting: '同期待ち',
};

export function mountNoteView(
  container: HTMLElement,
  start: ItemInfo | NewNote,
  service: KinkoService,
  host: KinkoHost,
  on: NoteViewCallbacks,
  getGeneration: () => number,
): NoteViewHandle {
  clearEl(container);
  let destroyed = false;
  const startGen = getGeneration();
  let item: ItemInfo | null = 'id' in start ? start : null;
  const fresh = item ? null : { ...(start as NewNote) };
  const md = !item || isMarkdownItem(item);

  let base: Id = item?.revId ?? '';
  let crlf = false;
  let saved = '';
  let text = '';
  let loaded = !item;
  let mode: 'read' | 'edit' = item && md ? 'read' : 'edit';
  let editor: NoteEditor | null = null;
  let ownBar = false; // スマホで、自前の編集バーが出ている
  let preview: PreviewHandle | null = null;
  let busy: Promise<void> | null = null;
  let timer: number | null = null;
  /** 編集中に届いた、新しい版 */
  let arrived: Id | null = null;
  let reloads = 0;

  const isStale = (): boolean => destroyed || getGeneration() !== startGen || service.phase() !== 'unlocked';

  // ---- 画面 ----

  const root = el('div', 'kinko-detail');
  const bar = detailBar(host, item ? displayName(item) : '', on.back);
  let nameInput: HTMLInputElement | null = null;
  if (fresh) {
    nameInput = el('input', 'kinko-bar-title kinko-title-input');
    nameInput.type = 'text';
    nameInput.value = fresh.name;
    nameInput.placeholder = '無題（ここで名前を付ける）';
    nameInput.setAttribute('aria-label', 'ノートの名前');
    nameInput.enterKeyHint = 'next';
    bar.title.replaceWith(nameInput);
    nameInput.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      editor?.focus();
    });
    nameInput.addEventListener('change', () => void named());
  } else {
    const parent = item?.parentId ? service.item(item.parentId) : null;
    if (parent) bar.title.before(el('span', 'kinko-bar-crumb', `${parent.name} ›`));
  }
  const status = el('button', 'kinko-save clickable-icon');
  status.type = 'button';
  const statusText = el('span');
  status.append(el('span', 'kinko-dot'), statusText);
  status.addEventListener('click', () => void save().catch(() => undefined));
  bar.status.append(status);

  const secretBtn = iconButton(host, 'key-round', '秘密の値の欄を入れる', () => editor?.insertSecret());
  const modeBtn = iconButton(host, 'pencil', '編集', () => setMode(mode === 'read' ? 'edit' : 'read'));
  const menuBtn = iconButton(host, 'more-horizontal', 'このノートの操作', () => item && on.itemMenu(item, menuBtn));
  if (md) bar.right.append(secretBtn, modeBtn);
  bar.right.append(menuBtn);
  if (on.lock) {
    const lock = iconButton(host, 'lock', 'ロック', on.lock);
    lock.classList.add('kinko-only-narrow');
    bar.right.append(lock);
  }

  const conflict = el('div', 'kinko-notice kinko-notice-warn');
  conflict.append(icon(host, 'git-fork'), el('span', 'kinko-notice-text', '2 つの版に分かれています'), textButton('統合する', () => item && on.openMerge(item.id)));
  const remote = el('div', 'kinko-notice');
  remote.append(
    el('span', 'kinko-notice-text', '別の端末の新しい版が届きました'),
    textButton('読み直す', () => void load(arrived ?? undefined)),
    textButton('このまま', () => (remote.hidden = true)),
  );
  conflict.hidden = remote.hidden = true;

  const readHost = el('div', 'kinko-read');
  const editHost = el('div', 'kinko-edit');
  const message = el('div', 'kinko-empty');
  message.hidden = true;
  root.append(bar.root, conflict, remote, readHost, editHost, message);
  container.append(root);

  function setStatus(s: Status, detail = ''): void {
    status.dataset.status = s;
    statusText.textContent = detail || STATUS[s];
    status.disabled = s !== 'dirty' && s !== 'error';
  }
  function paint(): void {
    const reading = mode === 'read';
    readHost.hidden = !loaded || !reading;
    editHost.hidden = !loaded || reading;
    // 自前の編集バーには、同じボタンがある
    secretBtn.hidden = !loaded || reading || ownBar;
    modeBtn.hidden = !loaded;
    setIconButton(host, modeBtn, reading ? 'pencil' : 'book-open', reading ? '編集' : '閲覧');
    menuBtn.hidden = !item;
    conflict.hidden = !item?.conflict;
    if (item && !nameInput) bar.title.textContent = displayName(item);
  }

  const current = (): string => (editor ? editor.getText() : text);
  const changed = (): boolean => (item ? current() !== saved : !!current().trim() || !!nameInput?.value.trim());

  function setMode(next: 'read' | 'edit', focus = true): void {
    if (!loaded || (next === 'read' && !md)) return;
    const from = mode === 'read' ? readHost : (editHost.querySelector<HTMLElement>('.cm-scroller') ?? editHost);
    const ratio = from.scrollTop / Math.max(1, from.scrollHeight - from.clientHeight);
    const moved = mode !== next;
    mode = next;
    paint();
    if (next === 'read') {
      editor?.rest();
      preview ??= mountMarkdownPreview(readHost, service, host, { openItem: on.openItem, openTag: on.openTag, toggleTask }, getGeneration);
      preview.update(current());
      if (changed()) void save().catch(() => undefined);
    } else {
      editor ??= buildEditor();
      if (focus) editor.focus();
    }
    // 読んでいた所の近くから続ける
    if (moved)
      window.requestAnimationFrame(() => {
        const to = next === 'read' ? readHost : editHost.querySelector<HTMLElement>('.cm-scroller');
        if (!isStale() && to) to.scrollTop = ratio * (to.scrollHeight - to.clientHeight);
      });
  }

  const find = (target: string): ItemInfo | null => resolveVaultItemByName(service.items(), safeDecodeURIComponent(target));
  function buildEditor(): NoteEditor {
    const options: EditorOptions = {
      text,
      markdown: md,
      onChange() {
        if (isStale()) return;
        if (!changed()) {
          stopTimer();
          setStatus(item ? 'saved' : 'new');
          return;
        }
        if (!busy) setStatus('dirty');
        schedule();
      },
      onSave: () => void save().catch(() => undefined),
      onToggleMode: () => setMode('read'),
      openLink(target) {
        if (isAllowedExternalUrl(target)) return host.openExternal(target);
        const to = find(target);
        if (to?.kind === 'file') on.openItem(to.id);
        else host.notice('金庫の中に見つかりません。');
      },
      openTag: on.openTag,
      embed(target) {
        const to = find(target);
        return to && { name: to.name, render: (box) => renderEmbed(box, to, '', service, host, on.openItem) };
      },
      linkNames: () => service.items().flatMap((i) => (i.kind === 'file' && i.id !== item?.id ? [displayName(i)] : [])),
      async importFiles(files) {
        try {
          return (await importFiles(service, item ? (service.item(item.id)?.parentId ?? null) : fresh!.parentId, files)).map((f) => f.name);
        } catch (e) {
          host.notice(getErrorMessage(e, '取り込めませんでした。'));
          return [];
        }
      },
    };
    const native = md ? host.createEditor(editHost, options) : null;
    ownBar = !native && !!host.mobile;
    secretBtn.hidden = ownBar;
    const made = native ?? createOwnEditor(editHost, options, host);
    options.text = '';
    return made;
  }

  /** 閲覧のまま、チェックリストの印を切り替える */
  function toggleTask(line: number): void {
    const lines = current().split('\n');
    const next = lines[line]?.replace(/\[([ xX])\]/, (_, c: string) => (c === ' ' ? '[x]' : '[ ]'));
    if (next === undefined || next === lines[line]) return;
    lines[line] = next;
    text = lines.join('\n');
    editor?.setText(text);
    void save().catch(() => undefined);
  }

  // ---- 保存 ----

  function stopTimer(): void {
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
  }
  function schedule(): void {
    stopTimer();
    timer = window.setTimeout(() => {
      timer = null;
      if (!isStale()) void save().catch(() => undefined);
    }, AUTOSAVE_MS);
  }
  const encode = (t: string): Uint8Array => new TextEncoder().encode(crlf ? t.replace(/\n/g, '\r\n') : t);
  const freshName = (): string => freeName(service, fresh!.parentId, `${safeName(nameInput?.value ?? '') || '無題'}.md`);

  /** 1 回だけ保存する。保存の間に書き足された分は、次の自動保存に任せる */
  async function save(): Promise<void> {
    if (busy) {
      await busy.catch(() => undefined);
      if (isStale() || !changed()) return;
    }
    busy ??= once().finally(() => (busy = null));
    return busy;
  }
  async function once(): Promise<void> {
    stopTimer();
    if (isStale() || !loaded || !changed()) return;
    const now = current();
    setStatus('saving');
    try {
      if (item) base = await service.write(item.id, base, encode(now));
      else {
        const id = await service.createFile(fresh!.parentId, freshName(), 'text/markdown', encode(now));
        if (isStale()) return;
        item = service.item(id)!;
        base = item.revId;
        on.created(id);
      }
    } catch (e) {
      if (!isStale()) {
        setStatus('error');
        host.notice(`保存できませんでした。${getErrorMessage(e, '')}`);
      }
      throw e;
    }
    if (isStale()) return;
    saved = now;
    item = service.item(item.id) ?? item;
    arrived = null;
    remote.hidden = true;
    paint();
    if (changed()) {
      setStatus('dirty');
      schedule();
    } else setStatus('saved');
  }
  async function saveAll(): Promise<void> {
    while (!isStale() && loaded && (busy || changed())) await save();
  }
  /** 新しいノートに名前を付けた。もう保存してあれば、名前を変える */
  async function named(): Promise<void> {
    const stem = safeName(nameInput!.value);
    if (!item) return void save().catch(() => undefined);
    const name = `${stem || '無題'}.md`;
    if (item.name === name) return;
    try {
      await service.rename(item.id, freeName(service, item.parentId, name));
    } catch (e) {
      if (!isStale()) host.notice(getErrorMessage(e, '名前を変えられませんでした。'));
    }
  }

  // ---- 読み込み ----

  async function load(rev?: Id): Promise<void> {
    if (!item) return;
    const seq = ++reloads;
    message.hidden = true;
    if (!loaded) setStatus('loading');
    try {
      const want = rev ?? service.item(item.id)?.revId ?? item.revId;
      const raw = await service.readText(item.id, want);
      if (isStale() || seq !== reloads) return;
      crlf = raw.includes('\r\n');
      text = saved = raw.replace(/\r\n/g, '\n');
      base = want;
      arrived = null;
      remote.hidden = true;
      stopTimer();
      editor?.setText(text);
      const first = !loaded;
      loaded = true;
      paint();
      setStatus('saved');
      if (mode === 'read') setMode('read');
      else if (first) setMode('edit', false);
    } catch (e) {
      if (isStale() || seq !== reloads) return;
      const waiting = getErrorCode(e) === 'not-arrived';
      loaded = false;
      paint();
      setStatus(waiting ? 'waiting' : 'error', waiting ? '' : '読めません');
      status.disabled = true;
      message.hidden = false;
      message.replaceChildren(
        el('div', 'kinko-empty-title', waiting ? '同期を待っています' : '読み込めませんでした'),
        el('p', 'kinko-empty-text', waiting ? 'このノートの内容は、まだこの端末に全部届いていません。' : getErrorMessage(e)),
        textButton('読み直す', () => void service.refresh().then(() => (isStale() ? undefined : load())), 'mod-cta'),
      );
    }
  }

  paint();
  if (item) void load();
  else {
    setStatus('new');
    setMode('edit');
  }

  return {
    itemId: () => item?.id ?? null,
    edit: () => setMode('edit'),
    async flush(orStash = false) {
      stopTimer();
      if (isStale() || !loaded || (!busy && !changed())) return;
      if (!orStash) return saveAll();
      let late: number | null = null;
      try {
        await Promise.race([saveAll(), new Promise<never>((_, ng) => (late = window.setTimeout(() => ng(new Error('時間切れ')), LOCK_WAIT_MS)))]);
      } catch {
        if (isStale()) return;
        await service.stash(item ? { id: item.id, baseRevId: base } : { name: freshName(), parentId: fresh!.parentId }, encode(current()));
        host.notice('保存できなかったため、書きかけを暗号化して、この端末に残しました。次に開いた時に保存します。');
      } finally {
        if (late !== null) window.clearTimeout(late);
      }
    },
    reveal: () => editor?.reveal(),
    onItemsUpdated() {
      if (isStale() || !item) return;
      const latest = service.item(item.id);
      if (!latest) return;
      item = latest;
      paint();
      // 開いている版がまだ先端なら、代表が別の枝へ移っても（分岐）、自分の文を差し替えない
      if (!loaded || busy || latest.revId === base || service.revisions(item.id).some((r) => r.revId === base && r.head)) return;
      if (changed()) {
        arrived = latest.revId;
        remote.hidden = false;
      } else void load(latest.revId);
    },
    commands: () => ({
      ...(md && loaded && { 'toggle-mode': () => setMode(mode === 'read' ? 'edit' : 'read') }),
      ...(md && mode === 'edit' && editor && { 'insert-secret': () => editor?.insertSecret() }),
      ...(mode === 'edit' && loaded && { save: () => void save().catch(() => undefined) }),
    }),
    destroy() {
      destroyed = true;
      stopTimer();
      editor?.destroy();
      preview?.destroy();
      editor = preview = null;
      // 外した部品への参照がどこかに残っても、そこから本文や名前へたどれないようにする
      text = saved = '';
      item = null;
      if (fresh) fresh.name = '';
      clearEl(container);
    },
  };
}
