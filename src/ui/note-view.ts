// ノートと文字ファイルの画面。前からあるノートは閲覧で、新しいノートは編集で開く。
import type { EditorOptions, Id, ItemInfo, KinkoHost, KinkoService, NoteEditor, UiCommand } from '../core/api.ts';
import type { FindTarget } from '../core/page-find.ts';
import { freeName, importFiles, safeName, skippedNote } from './files.ts';
import { createFindBar } from './find-bar.ts';
import { readFind } from './find-read.ts';
import { placePassword, secretRows } from '../core/secrets.ts';
import { openPasswordSheet } from './password-sheet.ts';
import { buildSecretCard, hideSecrets, mountMarkdownPreview, renderEmbed, type PreviewHandle } from './markdown-preview.ts';
import { createOwnEditor } from './own-editor.ts';
import {
  clearEl,
  detailBar,
  displayName,
  el,
  folderPath,
  getErrorCode,
  getErrorMessage,
  icon,
  iconButton,
  isAllowedExternalUrl,
  isMarkdownItem,
  safeDecodeURIComponent,
  setIconButton,
  textButton,
  vaultNames,
} from './types.ts';

/** まだ 1 度も保存していないノート。名前か本文を書くまで、金庫には作らない */
export interface NewNote {
  name: string;
  parentId: Id | null;
}
export interface NoteViewCallbacks {
  /** 普通のタブで開いている時は無い。題は本文の上に置き、上の帯は出さない */
  back: (() => void) | null;
  openItem(id: Id): void;
  openTag(tag: string): void;
  openMerge(id: Id): void;
  /** 右上の「…」。まだ保存していないノートでは null */
  itemMenu(item: ItemInfo | null, at: HTMLElement): void;
  /** 新しいノートを、初めて保存した */
  created(id: Id): void;
  /** 題か、閲覧・編集が変わった */
  changed?(): void;
  /** ヘッダーにロックのボタンを出せない時だけ渡す */
  lock: (() => void) | null;
}
export interface NoteViewHandle {
  itemId(): Id | null;
  /** いま見せている題。まだ付けていなければ空 */
  title(): string;
  mode(): 'read' | 'edit';
  /** 閲覧と編集を切り替えられるか（Markdown か） */
  markdown: boolean;
  edit(): void;
  /** まだ保存していない題か本文があるか */
  dirty(): boolean;
  flush(orStash?: boolean): Promise<void>;
  onItemsUpdated(): void;
  /** 画面が低くなった時に、書いている行を見える所へ送る */
  reveal(): void;
  /** いま使える操作。読み込んでいる間に押した分は、読み込めた時に行う */
  commands(): Partial<Record<UiCommand, () => void>>;
  destroy(): void;
}

type Status = 'loading' | 'new' | 'saved' | 'dirty' | 'saving' | 'error' | 'waiting';
const AUTOSAVE_MS = 10_000;
const AUTOSAVE_MAX_MS = 30_000;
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
  /** 同期待ちか、読み込めなかった */
  let failed = false;
  /** 読み込んでいる間に押された操作 */
  let queue: (() => void)[] = [];
  const whenLoaded = (run: () => void): void => void (loaded ? run() : queue.push(run));
  const tab = !on.back;
  let mode: 'read' | 'edit' = item && md && (!tab || host.settings().openIn === 'read') ? 'read' : 'edit';
  let editor: NoteEditor | null = null;
  let ownBar = false; // スマホで、自前の編集バーが出ている
  let preview: PreviewHandle | null = null;
  /** 閲覧の画面に描いてある本文。同じなら描き直さない */
  let drawn: string | null = null;
  let busy: Promise<void> | null = null;
  let timer: number | null = null;
  /** 保存していない文を書き始めた時刻 */
  let since: number | null = null;
  /** 編集中に届いた、新しい版 */
  let arrived: Id | null = null;
  let reloads = 0;
  /** 届いているのに読めなかった版。同じ物を、読み直すたびに試さない */
  let missed: Id | null = null;
  /** その版の内容が、この端末に全部届いているか */
  const here = (rev: Id): boolean => service.revisions(item!.id).some((r) => r.revId === rev && r.available);

  const isStale = (): boolean => destroyed || getGeneration() !== startGen || service.phase() !== 'unlocked';

  // ---- 画面 ----

  const root = el('div', 'kinko-detail');
  const status = el('button', 'kinko-save clickable-icon');
  status.type = 'button';
  const statusText = el('span');
  status.append(el('span', 'kinko-dot'), statusText);
  status.addEventListener('click', () => void save().catch(() => undefined));

  /** 題の欄。タブでは本文の上、一覧の画面では上の帯 */
  const name = fresh || tab ? titleField() : null;
  /** タブの時の、本文の上に置く題と、その下の 1 行（場所と保存の状態）。閲覧と編集で同じ物を使い回す */
  const head = el('div', 'kinko-note-head');
  const where = el('span', 'kinko-note-where');
  const bar = on.back ? detailBar(host, item ? displayName(item) : '', on.back) : null;
  const secretBtn = iconButton(host, 'key-round', '秘密の値の欄を入れる', () => insertSecret());
  const modeBtn = iconButton(host, 'pencil', '編集', () => toggle());
  const menuBtn = iconButton(host, 'more-horizontal', 'このノートの操作', () => on.itemMenu(item, menuBtn));
  if (bar) {
    if (name) bar.title.replaceWith(name.el);
    else {
      const parent = item?.parentId ? service.item(item.parentId) : null;
      if (parent) bar.title.before(el('span', 'kinko-bar-crumb', `${parent.name} ›`));
    }
    bar.status.append(status);
    if (md) bar.right.append(secretBtn, modeBtn);
    bar.right.append(menuBtn);
    if (on.lock) {
      const lock = iconButton(host, 'lock', 'ロック', on.lock);
      lock.classList.add('kinko-only-narrow');
      bar.right.append(lock);
    }
  } else {
    const meta = el('div', 'kinko-note-meta');
    meta.append(icon(host, 'lock'), where, status);
    head.append(name!.el, meta);
  }

  interface TitleField {
    el: HTMLElement;
    get(): string;
    set(text: string): void;
    /** 利用者が書き換えたか。こちらで入れた文のままなら false */
    typed(): boolean;
    /** この文を、もう保存した物とみなす */
    accept(text: string): void;
  }
  function titleField(): TitleField {
    const start = item ? displayName(item) : fresh!.name;
    let last = start;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      if (mode === 'edit') editor?.focus();
      else (e.target as HTMLElement).blur();
    };
    if (!tab) {
      const input = el('input', 'kinko-bar-title kinko-title-input');
      input.type = 'text';
      input.value = start;
      input.placeholder = '無題（ここで名前を付ける）';
      input.setAttribute('aria-label', 'ノートの名前');
      input.enterKeyHint = 'next';
      input.addEventListener('keydown', onKey);
      input.addEventListener('change', () => void named());
      return { el: input, get: () => input.value, set: (t) => void (input.value = last = t), typed: () => input.value !== last, accept: (t) => void (last = t) };
    }
    // 普段のノートの題と同じ見た目にするため、Obsidian のクラスを使う。長い題は折り返す
    const box = el('div', 'inline-title kinko-title');
    box.contentEditable = 'true';
    box.spellcheck = false;
    box.enterKeyHint = 'done';
    box.dataset.placeholder = '無題';
    box.textContent = start;
    box.addEventListener('keydown', onKey);
    box.addEventListener('paste', (e) => {
      e.preventDefault();
      box.ownerDocument.execCommand('insertText', false, (e.clipboardData?.getData('text/plain') ?? '').replace(/\s+/g, ' '));
    });
    box.addEventListener('blur', () => void named());
    return { el: box, get: () => box.textContent ?? '', set: (t) => void (box.textContent = last = t), typed: () => box.textContent !== last, accept: (t) => void (last = t) };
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
  const readBody = el('div');
  readHost.append(readBody);
  const editHost = el('div', 'kinko-edit');
  const message = el('div', 'kinko-empty');
  message.hidden = true;
  const inRead = readFind(readBody, readHost);
  const finder = createFindBar(host, {
    target: (): FindTarget | null => (!loaded ? null : mode === 'read' ? inRead : (editor?.find ?? null)),
    toggled(open) {
      // 検索の欄で打つ間、Obsidian の編集の命令と編集バーが、裏の本文に効かないようにする
      if (open) return editor?.rest();
      if (mode === 'edit' && !host.mobile) editor?.focus();
    },
  });
  root.addEventListener('keydown', (e) => {
    const by = e.shiftKey ? -1 : 1;
    if (!finder.isOpen() || e.defaultPrevented || !(e.key === 'F3' || (e.key.toLowerCase() === 'g' && (e.ctrlKey || e.metaKey)))) return;
    e.preventDefault();
    finder.step(by);
  });
  if (bar) root.append(bar.root);
  root.append(finder.el, conflict, remote, readHost, editHost, message);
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
    secretBtn.hidden = ownBar;
    secretBtn.disabled = modeBtn.disabled = failed;
    setIconButton(host, modeBtn, reading ? 'pencil' : 'book-open', reading ? '編集' : '閲覧');
    conflict.hidden = !item?.conflict;
    if (item && bar && !name) bar.title.textContent = displayName(item);
    if (item && tab && !titling() && !name!.typed()) retitle(displayName(item));
    const folder = item ? folderPath(service, item) : (fresh!.parentId && service.item(fresh!.parentId)?.name) || '';
    where.textContent = folder ? `金庫 › ${folder}` : '金庫';
    on.changed?.();
  }

  const titling = (): boolean => !!name && name.el === root.ownerDocument.activeElement;
  const current = (): string => (editor ? editor.getText() : text);
  const changed = (): boolean => (item ? current() !== saved : !!current().trim() || !!name?.get().trim());

  // 続けて切り替えても、読んでいた所がずれていかないように、両方の位置を覚える
  const tops = { read: 0, edit: 0 };
  /** 最後に、こちらで送った位置。いまもそこなら、利用者は動かしていない */
  let landed = -1;
  /** tops の 2 つが、同じ所を指しているか */
  let paired = false;
  let ratio = 0;
  let placing: number | null = null;
  const scroller = (): HTMLElement => (mode === 'read' ? readHost : (editHost.querySelector<HTMLElement>('.cm-scroller') ?? editHost));
  function unplace(): void {
    if (placing !== null) window.cancelAnimationFrame(placing);
    placing = null;
  }
  /** いまの位置を覚える。前の切り替えの位置合わせが済んでいなければ、途中の値なので使わない */
  function remember(): void {
    if (placing !== null) return unplace();
    const from = scroller();
    const top = from.scrollTop;
    if (paired && Math.abs(top - landed) < 2) return;
    tops[mode] = top;
    ratio = top / Math.max(1, from.scrollHeight - from.clientHeight);
    paired = false;
  }
  function place(): void {
    unplace();
    placing = window.requestAnimationFrame(() => {
      placing = null;
      if (isStale()) return;
      const to = scroller();
      to.scrollTop = paired ? tops[mode] : ratio * (to.scrollHeight - to.clientHeight);
      tops[mode] = landed = to.scrollTop;
      paired = true;
    });
  }

  /** スマホでは、普段のノートと同じく、切り替えただけではキーボードを出さない */
  const toggle = (): void => setMode(mode === 'read' ? 'edit' : 'read', !host.mobile);
  /** 読んでいる時は、編集に移って末尾へ入れる */
  function insertSecret(): void {
    whenLoaded(() => {
      const reading = mode === 'read';
      if (reading) setMode('edit', true);
      unplace();
      editor?.insertSecret(reading);
    });
  }

  /** 作ったパスワードを、空いている欄に入れる。無ければ足す。今ある値は書き換えない */
  function putPassword(value: string): void {
    if (isStale() || failed) return host.notice('このノートには入れられませんでした。');
    whenLoaded(() => {
      const reading = mode === 'read';
      const before = current();
      const edit = placePassword(before, reading || !editor ? -1 : editor.cursor(), value);
      // 伏せて見せられる所にだけ入れる
      if (!secretRows(before.slice(0, edit.from) + edit.insert + before.slice(edit.to)).some((r) => r.value === value)) return host.notice('このノートには入れられませんでした。先に「秘密の値の欄を入れる」で欄を作ってください。');
      if (editor && !reading) editor.put(edit);
      else {
        // 閲覧のまま入れる。キーボードも出さない
        text = before.slice(0, edit.from) + edit.insert + before.slice(edit.to);
        editor?.setText(text, true);
        if (reading) preview?.update((drawn = text));
      }
      void save().catch(() => undefined);
      host.notice('秘密の値の欄に入れました。');
    });
  }

  let focusLater = false;
  function setMode(next: 'read' | 'edit', focus = true): void {
    if (next === 'read' && !md) return;
    if (!loaded) {
      // 読み込めたら、最後に選んだ形で出す
      mode = next;
      focusLater = focus;
      return paint();
    }
    const moved = mode !== next;
    if (moved) {
      remember();
      // 見せていた秘密の値は、離れる時に伏せる
      hideSecrets(mode === 'read' ? readBody : editHost);
    }
    mode = next;
    paint();
    if (next === 'read') {
      editor?.rest();
      preview ??= mountMarkdownPreview(readBody, service, host, { openItem: on.openItem, openTag: on.openTag, near, toggleTask }, getGeneration);
      const now = current();
      if (drawn !== now) preview.update((drawn = now));
      if (tab && readHost.firstChild !== head) readHost.prepend(head);
      if (changed()) void save().catch(() => undefined);
    } else {
      editor ??= buildEditor();
      if (tab && head.parentElement !== editor.slot) editor.slot.append(head);
      if (focus) editor.focus();
    }
    finder.refresh();
    // 読んでいた所の近くから続ける
    if (moved) place();
  }

  const near = (): Id | null => (item ? (service.item(item.id)?.parentId ?? null) : fresh!.parentId);
  const find = (target: string): ItemInfo | null => vaultNames(service.items(), near())(safeDecodeURIComponent(target));
  function buildEditor(): NoteEditor {
    const options: EditorOptions = {
      text,
      markdown: md,
      secretCard(raw, edit) {
        const done: (() => void)[] = [];
        const card = buildSecretCard(raw, host, done, isStale, edit);
        return {
          el: card,
          destroy() {
            for (const f of done) f();
            clearEl(card);
          },
        };
      },
      onTakeSecret(how, text) {
        if (how === 'covered') return host.notice('秘密の値は、伏せたままコピーしました。値も要る時は、続けてもう一度コピーしてください。');
        if (how === 'kept') return host.notice('伏せてある秘密の値の中は、置き換えていません。変える時は、欄の鉛筆で開いて直してください。');
        if (how === 'cut') return host.notice('伏せてある秘密の値も切り取りました。クリップボードに残ります。');
        // 値が入った物は、欄の「コピー」と同じく、時間が過ぎたら消す。いまのコピーが済んでから入れ直す
        window.setTimeout(() => {
          const said = '秘密の値も入れてコピーしました。';
          host.copySecret(text).then(
            ({ seconds }) => host.notice(said + (seconds ? `${seconds} 秒後に消します。` : '自動では消えません。')),
            () => host.notice(said + '自動では消えません。'),
          );
        });
      },
      onChange() {
        if (isStale()) return;
        if (!changed()) {
          stopTimer();
          since = null;
          setStatus(item ? 'saved' : 'new');
          return;
        }
        if (!busy) setStatus('dirty');
        schedule();
      },
      onSave: () => void save().catch(() => undefined),
      onToggleMode: toggle,
      onFind: (step) => (step ? finder.step(step) : finder.open()),
      onReplace: () => finder.close(),
      onText() {
        paired = false;
        finder.refresh();
      },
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
          const skipped: string[] = [];
          const made = await importFiles(service, near(), files, { unique: true, each: () => host.active?.(), skip: (n) => skipped.push(n) });
          if (skipped.length) host.notice(skippedNote(skipped));
          return made.map((f) => f.name);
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
    editor?.setText(text, true);
    void save().catch(() => undefined);
  }

  // ---- 保存 ----

  function stopTimer(): void {
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
  }
  function schedule(): void {
    stopTimer();
    // 手を止めずに書き続けていても、決まった長さごとには保存する
    since ??= Date.now();
    timer = window.setTimeout(
      () => {
        timer = null;
        if (!isStale()) void save().catch(() => undefined);
      },
      Math.max(0, Math.min(AUTOSAVE_MS, since + AUTOSAVE_MAX_MS - Date.now())),
    );
  }
  const encode = (t: string): Uint8Array => new TextEncoder().encode(crlf ? t.replace(/\n/g, '\r\n') : t);
  const freshName = (): string => freeName(service, fresh!.parentId, `${safeName(name?.get() ?? '') || '無題'}.md`);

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
    since = null;
    setStatus('saving');
    try {
      if (item) base = await service.write(item.id, base, encode(now));
      else {
        const used = name!.get();
        const id = await service.createFile(fresh!.parentId, freshName(), 'text/markdown', encode(now));
        if (isStale()) return;
        item = service.item(id)!;
        base = item.revId;
        name!.accept(used);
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
  /** 題の欄の文を差し替える。同じなら触らず、カーソルの位置を保つ */
  function retitle(text: string): void {
    if (name!.get() === text && !name!.typed()) return;
    name!.set(text);
  }
  let naming: Promise<void> | null = null;
  /** 題の欄を離れた。まだ保存していないノートは保存し、もうある物は名前を変える */
  function named(): Promise<void> {
    return (naming ??= rename().finally(() => {
      naming = null;
      // 変えている間に、さらに書き換えて離れた分
      if (!isStale() && item && name!.typed() && !titling()) void named();
    }));
  }
  async function rename(): Promise<void> {
    if (isStale()) return;
    const typed = name!.get();
    const stem = safeName(typed);
    if (!item) return stem ? save().catch(() => undefined) : undefined;
    const shown = displayName(item);
    // 触れただけの時と、空にして離れた時は、いまの名前にする（名前に使えない字を含む物も、勝手に直さない）
    if (!name!.typed() || !stem || stem === shown) return retitle(shown);
    try {
      const next = freeName(service, item.parentId, stem + item.name.slice(shown.length), { self: item.id });
      await service.rename(item.id, next);
      if (isStale()) return;
      item = service.item(item.id) ?? item;
      if (name!.get() === typed) retitle(displayName({ kind: 'file', name: next }));
    } catch (e) {
      if (isStale()) return;
      name!.set(shown);
      host.notice(getErrorMessage(e, '名前を変えられませんでした。'));
    }
  }
  const unnamed = (): boolean => !!naming || (!!item && !!name?.typed());
  /** 書きかけの題と本文を、全部保存する。題を打っている途中は、閉じる時だけ確定する */
  async function settle(final: boolean): Promise<void> {
    stopTimer();
    if (naming) await naming;
    if (!isStale() && item && name?.typed() && (final || !titling())) await named();
    await saveAll();
  }
  let closing: Promise<void> | null = null;
  /** 退避してある文。書き足されるまで、同じ物を 2 度は退避しない */
  let stashed: string | null = null;
  /** 保存できなければ、書きかけを暗号化してこの端末に残す */
  async function settleOrStash(): Promise<void> {
    if (isStale() || (!unnamed() && (!loaded || (!busy && !changed())))) return;
    let late: number | null = null;
    try {
      await Promise.race([settle(true), new Promise<never>((_, ng) => (late = window.setTimeout(() => ng(new Error('時間切れ')), LOCK_WAIT_MS)))]);
    } catch {
      if (isStale() || !loaded || !changed()) return;
      const now = current();
      if (now === stashed) return;
      await service.stash(item ? { id: item.id, baseRevId: base } : { name: freshName(), parentId: fresh!.parentId }, encode(now));
      stashed = now;
      host.notice('保存できなかったため、書きかけを暗号化して、この端末に残しました。次に開いた時に保存します。');
    } finally {
      if (late !== null) window.clearTimeout(late);
    }
  }

  // ---- 読み込み ----

  async function load(rev?: Id): Promise<void> {
    if (!item) return;
    const seq = ++reloads;
    const before = loaded ? current() : null;
    message.hidden = true;
    failed = false;
    if (!loaded) setStatus('loading');
    let want = rev ?? item.revId;
    try {
      want = rev ?? service.item(item.id)?.revId ?? item.revId;
      const raw = await service.readText(item.id, want);
      if (isStale() || seq !== reloads) return;
      // 読んでいる間に書き足された分を、消さない
      if (before !== null && current() !== before) {
        arrived = want;
        remote.hidden = false;
        return;
      }
      // 書きかけを捨てて読み直した時だけは、「元に戻す」で取り戻せるようにする
      const discarded = before !== null && before !== saved;
      crlf = raw.includes('\r\n');
      // 単独の CR も、編集欄では改行になる。そろえておかないと、開いただけで書きかけになる
      text = saved = raw.replace(/\r\n?/g, '\n');
      base = want;
      arrived = missed = null;
      remote.hidden = true;
      stopTimer();
      editor?.setText(text, discarded);
      const first = !loaded;
      loaded = true;
      paint();
      setStatus('saved');
      if (mode === 'read') setMode('read');
      else if (first) setMode('edit', focusLater);
      const runs = queue;
      queue = [];
      for (const run of runs) run();
    } catch (e) {
      if (isStale() || seq !== reloads) return;
      const waiting = getErrorCode(e) === 'not-arrived';
      if (!waiting) missed = want;
      if (before !== null) {
        // 書いている文も、いま見せている本文も、そのまま残す
        if (changed()) {
          arrived = want;
          remote.hidden = false;
        } else setStatus(waiting ? 'waiting' : 'saved', waiting ? '新しい版の同期待ち' : '');
        return host.notice(waiting ? '新しい版の内容が、まだ全部届いていません。いまの本文のまま続けられます。' : getErrorMessage(e, '新しい版を読めませんでした。'));
      }
      loaded = false;
      failed = true;
      queue = [];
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
    setMode('edit', !tab);
    // 普段の新規ノートと同じく、先に題を打てるようにする
    if (tab) name!.el.focus();
  }

  return {
    itemId: () => item?.id ?? null,
    title: () => (item ? displayName(item) : (name?.get().trim() ?? '')),
    mode: () => mode,
    markdown: md,
    edit: () => setMode('edit'),
    dirty: () => unnamed() || (loaded && (!!busy || changed())),
    flush: (orStash = false) => (orStash ? (closing ??= settleOrStash().finally(() => (closing = null))) : settle(false)),
    reveal: () => (finder.hasFocus() ? finder.show() : editor?.reveal()),
    onItemsUpdated() {
      if (isStale() || !item) return;
      const latest = service.item(item.id);
      if (!latest) return;
      item = latest;
      // リンク先の名前と埋め込みが変わったかもしれない。次に閲覧へ移る時に描き直す
      drawn = null;
      paint();
      // 待っていた内容が届いたか、読めなかった版の次が届いた
      if (!loaded && failed && latest.revId !== missed && here(latest.revId)) return void load();
      // 開いている版がまだ先端なら、代表が別の枝へ移っても（分岐）、自分の文を差し替えない
      if (!loaded || busy || latest.revId === base || service.revisions(item.id).some((r) => r.revId === base && r.head)) return;
      // 名前や場所が変わっただけなら、本文はそのまま、続きを新しい版から書く
      if (service.sameContent(item.id, base, latest.revId)) {
        base = latest.revId;
        if (!changed()) setStatus('saved');
      } else if (changed()) {
        arrived = latest.revId;
        remote.hidden = false;
      } else if (!here(latest.revId)) setStatus('waiting', '新しい版の同期待ち');
      else if (latest.revId !== missed) void load(latest.revId);
    },
    commands: () => ({
      ...(!failed && { find: () => whenLoaded(() => finder.open()) }),
      ...(md && !failed && { 'toggle-mode': toggle, 'insert-secret': insertSecret, 'make-password': () => openPasswordSheet(host, putPassword) }),
      ...(mode === 'edit' && loaded && { save: () => void save().catch(() => undefined) }),
    }),
    destroy() {
      destroyed = true;
      stopTimer();
      unplace();
      queue = [];
      finder.destroy();
      editor?.destroy();
      preview?.destroy();
      editor = preview = null;
      // 外した部品への参照がどこかに残っても、そこから本文や名前へたどれないようにする
      text = saved = '';
      drawn = stashed = null;
      item = null;
      if (fresh) fresh.name = '';
      name?.set('');
      where.textContent = '';
      clearEl(container);
    },
  };
}
