// 一覧と検索。フォルダーは開閉だけ、項目の操作は長押し・右クリック・「⋯」のメニューにまとめる。
import type { Id, ItemInfo, KinkoHost, KinkoService, Range, SearchHit, TagInfo } from '../core/api.ts';
import {
  clearEl,
  displayName,
  el,
  extensionTag,
  formatAgo,
  getErrorMessage,
  icon,
  iconButton,
  isAudioMime,
  isImageMime,
  isMarkdownItem,
  isPdfMime,
  isTextItem,
  isVideoMime,
  setIconButton,
  shortName,
  textButton,
  type SortMode,
} from './types.ts';

export interface ListCallbacks {
  open(id: Id): void;
  newNote(parentId: Id | null, name?: string): void;
  itemMenu(item: ItemInfo, at: MouseEvent | HTMLElement): void;
  addMenu(at: HTMLElement): void;
  moreMenu(at: HTMLElement): void;
  importFiles(parentId: Id | null, files: File[]): void;
  restore(item: ItemInfo): void;
  /** この解除の間に開いた項目。新しい順 */
  recents(): Id[];
  /** ヘッダーにロックのボタンを出せない時だけ渡す */
  lock: (() => void) | null;
}

export interface ListHandle {
  refresh(): void;
  select(id: Id | null): void;
  showTrash(): void;
  /** 検索欄へ移る。tag を渡すと、そのタグの項目を並べる */
  search(tag?: string): void;
  setWarnings(count: number): void;
  destroy(): void;
}

type Filter = 'all' | 'recent' | 'note' | 'media';
const FILTERS: [Filter, string][] = [
  ['all', 'すべて'],
  ['recent', '最近'],
  ['note', 'ノート'],
  ['media', '画像・PDF'],
];
const SORTS: [SortMode, string, string][] = [
  ['name-asc', '名前（昇順）', '名前'],
  ['name-desc', '名前（降順）', '名前'],
  ['modified-desc', '更新が新しい順', '新しい順'],
  ['modified-asc', '更新が古い順', '古い順'],
];
/** 平らな一覧に 1 度に並べる数。全部を並べると、件数の多い金庫で入力が重くなる */
const PAGE = 200;
const RECENT = 5;

export function itemIcon(item: ItemInfo, open = false): string {
  if (item.kind === 'folder') return open ? 'folder-open' : 'folder';
  if (isMarkdownItem(item)) return 'file-text';
  if (isImageMime(item.mime, item.name)) return 'image';
  if (isPdfMime(item.mime, item.name)) return 'file-type';
  if (isAudioMime(item.mime, item.name)) return 'music';
  if (isVideoMime(item.mime, item.name)) return 'film';
  return 'file';
}

/** 当たった所を <mark> にして並べる */
export function marked(text: string, ranges: Range[]): DocumentFragment {
  const out = document.createDocumentFragment();
  let at = 0;
  for (const [from, to] of ranges) {
    if (from > at) out.append(text.slice(at, from));
    out.append(el('mark', 'kinko-mark', text.slice(from, to)));
    at = to;
  }
  if (at < text.length) out.append(text.slice(at));
  return out;
}

export function mountSidebar(container: HTMLElement, service: KinkoService, host: KinkoHost, on: ListCallbacks, getGeneration: () => number): ListHandle {
  clearEl(container);
  let destroyed = false;
  const startGen = getGeneration();

  let selected: Id | null = null;
  let filter: Filter = 'all';
  let sort: SortMode = 'name-asc';
  let trash = false;
  let tag: string | null = null;
  /** null は、まだ集めていない */
  let tags: TagInfo[] | null = null;
  let query = '';
  let hits: SearchHit[] | null = null;
  /** まだ本文を読んでいない件数。null は、読み終わったか探し始める前 */
  let left: number | null = null;
  let suggesting = false;
  let shown = PAGE;
  let timer: number | null = null;
  let abort: AbortController | null = null;
  const expanded = new Set<Id>();

  // 1 段目: 検索・追加・そのほか
  const top = el('div', 'kinko-list-top');
  const pill = el('div', 'kinko-search');
  const input = el('input', 'kinko-search-input');
  input.type = 'search';
  input.placeholder = '金庫を検索';
  input.setAttribute('aria-label', '名前・フォルダー・本文を検索');
  input.enterKeyHint = 'search';
  input.autocomplete = 'off';
  input.setAttribute('autocapitalize', 'off');
  input.setAttribute('autocorrect', 'off');
  input.spellcheck = false;
  const clearBtn = iconButton(host, 'x', '検索をやめる', () => {
    const typed = input.value !== '';
    leaveSearch();
    if (typed) input.focus();
  });
  clearBtn.classList.add('kinko-search-clear');
  pill.append(icon(host, 'search'), input, clearBtn);
  const addBtn = iconButton(host, 'plus', '追加', () => on.addMenu(addBtn));
  addBtn.classList.add('kinko-add');
  const moreBtn = iconButton(host, 'more-horizontal', 'そのほか', () => on.moreMenu(moreBtn));
  moreBtn.classList.add('kinko-more');
  top.append(pill, addBtn, moreBtn);
  if (on.lock) top.append(iconButton(host, 'lock', 'ロック', on.lock));

  // 2 段目: 絞り込み。高さは変わらない
  const strip = el('div', 'kinko-strip');
  strip.setAttribute('role', 'toolbar');
  strip.setAttribute('aria-label', '絞り込み');
  const chips = el('div', 'kinko-strip-scroll');

  const list = el('div', 'kinko-list');
  const drop = el('div', 'kinko-drop', 'ここに放すと、金庫へ取り込みます');
  drop.hidden = true;
  container.append(top, strip, list, drop);

  const isStale = (): boolean => destroyed || getGeneration() !== startGen || service.phase() !== 'unlocked';

  // ---- 並べる ----

  function sorted(items: ItemInfo[]): ItemInfo[] {
    const by = {
      'name-asc': (a: ItemInfo, b: ItemInfo) => displayName(a).localeCompare(displayName(b), 'ja', { numeric: true }),
      'name-desc': (a: ItemInfo, b: ItemInfo) => displayName(b).localeCompare(displayName(a), 'ja', { numeric: true }),
      'modified-desc': (a: ItemInfo, b: ItemInfo) => b.modifiedAt - a.modifiedAt,
      'modified-asc': (a: ItemInfo, b: ItemInfo) => a.modifiedAt - b.modifiedAt,
    }[sort];
    return items.slice().sort((a, b) => Number(b.kind === 'folder') - Number(a.kind === 'folder') || by(a, b));
  }
  const fits = (i: ItemInfo): boolean => {
    if (tag !== null && !tags?.find((t) => t.name === tag)?.ids.includes(i.id)) return false;
    if (filter === 'note') return i.kind === 'file' && isTextItem(i);
    if (filter === 'media') return i.kind === 'file' && (isImageMime(i.mime, i.name) || isPdfMime(i.mime, i.name));
    return filter !== 'recent' || i.kind === 'file';
  };
  /** この解除の間に開いた物を先に、残りは更新の新しい順 */
  function recent(items: ItemInfo[]): ItemInfo[] {
    const order = new Map(on.recents().map((id, i) => [id, i]));
    return items
      .filter((i) => i.kind === 'file')
      .sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity) || b.modifiedAt - a.modifiedAt);
  }
  function folderPath(item: ItemInfo): string {
    const names: string[] = [];
    for (let p = item.parentId, n = 0; p && n < 64; n++) {
      const f = service.item(p);
      if (!f) break;
      names.unshift(f.name);
      p = f.parentId;
    }
    return names.join(' › ');
  }

  function render(): void {
    if (isStale()) return;
    const scroll = list.scrollTop;
    renderStrip();
    clearBtn.hidden = !input.value && !suggesting;
    clearEl(list);
    list.removeAttribute('role');
    if (trash) renderTrash();
    else if (query.trim()) renderHits();
    else if (suggesting) renderSuggest();
    else if (tag !== null && !tags) list.append(status(`#${tag} を探しています…`));
    else if (tag !== null) renderFlat(sorted(service.items().filter(fits)), `#${tag}`);
    else if (filter === 'recent') renderFlat(recent(service.items()), '最近使った項目');
    else if (filter !== 'all') renderFlat(sorted(service.items().filter(fits)), FILTERS.find(([f]) => f === filter)![1]);
    else renderTree();
    list.scrollTop = scroll;
  }

  function chip(label: string, active: boolean, run: () => void, cls = ''): HTMLButtonElement {
    const b = el('button', `kinko-chip clickable-icon ${cls}`.trim(), label);
    b.type = 'button';
    b.setAttribute('aria-pressed', String(active));
    b.addEventListener('click', () => {
      run();
      list.scrollTop = 0;
      shown = PAGE;
      render();
    });
    return b;
  }
  function renderStrip(): void {
    const scroll = chips.scrollLeft;
    chips.replaceChildren();
    strip.replaceChildren(chips);
    if (trash) {
      chips.append(chip('一覧へ戻る', false, () => (trash = false), 'kinko-chip-back'), el('span', 'kinko-strip-title', 'ごみ箱'));
      return;
    }
    for (const [f, label] of FILTERS) chips.append(chip(label, filter === f && tag === null, () => ((filter = f), (tag = null))));
    // 何も打っていない間は、下の「タグ」に件数つきで全部出ている
    if (query.trim() || tag !== null || (suggesting && filter !== 'all')) {
      const names = (tags ?? []).map((t) => t.name).slice(0, 12);
      if (tag !== null && !names.includes(tag)) names.unshift(tag);
      for (const name of names) chips.append(chip(`#${name}`, tag === name, () => (tag = tag === name ? null : name), 'kinko-chip-tag'));
    }
    if (!query.trim() && !suggesting && filter !== 'recent') {
      const b = el('button', 'kinko-sort clickable-icon');
      b.type = 'button';
      b.setAttribute('aria-label', '並べ替え');
      b.append(icon(host, 'arrow-up-down'), SORTS.find(([m]) => m === sort)![2]);
      b.addEventListener('click', () =>
        host.menu(
          b,
          SORTS.map(([mode, title]) => ({ title, icon: mode.endsWith('asc') ? 'arrow-up-narrow-wide' : 'arrow-down-wide-narrow', checked: mode === sort, run: () => ((sort = mode), render()) })),
        ),
      );
      strip.append(b);
    }
    chips.scrollLeft = scroll;
  }

  function badges(item: ItemInfo): HTMLElement[] {
    const out: HTMLElement[] = [];
    const ext = extensionTag(item);
    if (ext) out.push(el('span', 'kinko-ext', ext));
    if (item.conflict) out.push(el('span', 'kinko-badge kinko-badge-warn', '分岐'));
    if (item.orphan) out.push(el('span', 'kinko-badge', '迷子'));
    if (item.kind === 'file' && service.revisions(item.id).find((r) => r.revId === item.revId)?.available === false) out.push(el('span', 'kinko-badge', '同期待ち'));
    return out;
  }
  /** 押す・長押し・右クリック・「⋯」を付ける */
  function wire(row: HTMLElement, main: HTMLElement, item: ItemInfo, open: () => void): void {
    row.dataset.itemId = item.id;
    row.dataset.kind = item.kind;
    let press: number | null = null;
    let held = false;
    let from = [0, 0];
    const cancel = (): void => {
      if (press !== null) window.clearTimeout(press);
      press = null;
    };
    main.addEventListener('pointerdown', (e) => {
      held = false;
      if (e.pointerType === 'mouse') return;
      from = [e.clientX, e.clientY];
      cancel();
      press = window.setTimeout(() => {
        press = null;
        held = true;
        on.itemMenu(item, row);
      }, 480);
    });
    main.addEventListener('pointermove', (e) => {
      if (press !== null && Math.hypot(e.clientX - from[0]!, e.clientY - from[1]!) > 8) cancel();
    });
    for (const type of ['pointerup', 'pointercancel', 'pointerleave'] as const) main.addEventListener(type, cancel);
    // 長押しでメニューを出した後に、指を離した分を「押した」と数えない
    main.addEventListener('touchend', (e) => held && e.preventDefault());
    main.addEventListener('click', () => {
      if (!held) open();
      held = false;
    });
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      cancel();
      if (!held) on.itemMenu(item, e);
    });
    const more = iconButton(host, 'more-horizontal', `${displayName(item)} の操作`, () => on.itemMenu(item, more));
    more.classList.add('kinko-row-more');
    row.append(more);
  }

  function renderTree(): void {
    const items = service.items();
    const byParent = new Map<Id | null, ItemInfo[]>();
    for (const i of items) byParent.set(i.parentId, [...(byParent.get(i.parentId) ?? []), i]);
    list.setAttribute('role', 'tree');
    list.setAttribute('aria-label', '金庫の項目');
    const walk = (parent: Id | null, depth: number): void => {
      for (const item of sorted(byParent.get(parent) ?? [])) {
        const open = item.kind === 'folder' && expanded.has(item.id);
        const row = el('div', 'kinko-row');
        row.setAttribute('role', 'treeitem');
        row.setAttribute('aria-level', String(depth + 1));
        if (item.kind === 'folder') row.setAttribute('aria-expanded', String(open));
        if (item.id === selected) row.setAttribute('aria-selected', 'true');
        for (let i = 0; i < depth; i++) row.append(el('span', 'kinko-indent'));
        const main = el('button', 'kinko-row-main clickable-icon');
        main.type = 'button';
        main.append(
          item.kind === 'folder' ? icon(host, open ? 'chevron-down' : 'chevron-right', 'kinko-chev') : el('span', 'kinko-chev'),
          icon(host, itemIcon(item, open)),
          el('span', 'kinko-name', shortName(item)),
          ...badges(item),
        );
        row.append(main);
        wire(row, main, item, () => {
          if (item.kind === 'file') return on.open(item.id);
          if (!expanded.delete(item.id)) expanded.add(item.id);
          render();
        });
        if (item.kind === 'folder') dropInto(row, item.id);
        list.append(row);
        if (open) walk(item.id, depth + 1);
      }
    };
    walk(null, 0);
    if (!items.length) {
      const empty = el('div', 'kinko-empty');
      empty.append(
        el('div', 'kinko-empty-title', 'まだ何も入っていません'),
        el('p', 'kinko-empty-text', '「＋」から、ノート・写真・ファイルを入れられます。'),
        textButton('新規ノート', () => on.newNote(null), 'mod-cta'),
      );
      list.append(empty);
    }
    const count = service.trash().length;
    const foot = el('button', 'kinko-trash-row clickable-icon');
    foot.type = 'button';
    foot.append(icon(host, 'trash-2'), el('span', '', 'ごみ箱'), el('span', 'kinko-count', String(count)));
    foot.addEventListener('click', () => {
      showTrash();
    });
    list.append(foot);
  }

  function flatRow(item: ItemInfo, hit: SearchHit | null): HTMLElement {
    const row = el('div', 'kinko-hit');
    if (hit?.fuzzy) row.classList.add('kinko-is-fuzzy');
    if (item.id === selected) row.setAttribute('aria-selected', 'true');
    const main = el('button', 'kinko-hit-main clickable-icon');
    main.type = 'button';
    const body = el('span', 'kinko-hit-body');
    const line = el('span', 'kinko-hit-title');
    const name = el('span', 'kinko-name');
    name.append(marked(shortName(item), hit?.marks(shortName(item)) ?? []));
    line.append(name, ...badges(item));
    const meta = el('span', 'kinko-hit-meta');
    const path = folderPath(item);
    if (path) meta.append(marked(path, hit?.marks(path) ?? []), ' ・ ');
    meta.append(formatAgo(item.modifiedAt));
    body.append(line, meta);
    if (hit?.excerpt) {
      const text = el('span', 'kinko-hit-text');
      text.append(marked(hit.excerpt, hit.marks(hit.excerpt)));
      body.append(text);
    }
    main.append(icon(host, itemIcon(item)), body);
    row.append(main);
    wire(row, main, item, () => {
      if (item.kind === 'file') {
        if (suggesting) {
          suggesting = false;
          input.blur();
        }
        return on.open(item.id);
      }
      // フォルダーは、検索をやめて、一覧の中のその場所を開く
      for (let f: ItemInfo | null = item; f; f = f.parentId ? service.item(f.parentId) : null) expanded.add(f.id);
      filter = 'all';
      tag = null;
      leaveSearch();
      list.querySelector(`[data-item-id="${item.id}"]`)?.scrollIntoView({ block: 'center' });
    });
    return row;
  }
  function more(total: number): void {
    if (total > shown) list.append(textButton(`残り ${total - shown} 件を表示`, () => ((shown += PAGE), render()), 'kinko-load-more'));
  }
  const status = (text: string, right = ''): HTMLElement => {
    const s = el('div', 'kinko-status');
    s.setAttribute('role', 'status');
    s.append(el('span', '', text), el('span', 'kinko-status-right', right));
    return s;
  };

  function renderFlat(items: ItemInfo[], title: string): void {
    list.append(status(title, `${items.length} 件`));
    for (const i of items.slice(0, shown)) list.append(flatRow(i, null));
    more(items.length);
    if (!items.length) list.append(el('div', 'kinko-empty-line', '当てはまる項目はありません。'));
  }

  /** 検索欄に触れて、まだ何も打っていない時 */
  function renderSuggest(): void {
    if (tag !== null || filter !== 'all') return renderFlat(sorted(service.items().filter(fits)), tag !== null ? `#${tag}` : FILTERS.find(([f]) => f === filter)![1]);
    list.append(status('最近使った項目'));
    for (const i of recent(service.items()).slice(0, RECENT)) list.append(flatRow(i, null));
    if (!tags?.length) return;
    list.append(status('タグ'));
    const cloud = el('div', 'kinko-tags');
    for (const t of tags.slice(0, 40)) cloud.append(chip(`#${t.name} ${t.ids.length}`, false, () => (tag = t.name), 'kinko-chip-tag'));
    list.append(cloud);
  }

  function renderHits(): void {
    if (hits === null) {
      list.append(status('検索しています…'));
      return;
    }
    const live = hits.flatMap((h) => {
      const item = service.item(h.itemId);
      return item && fits(item) ? [[h, item] as const] : [];
    });
    const near = live.filter(([h]) => h.fuzzy).length;
    const exact = live.length - near;
    list.append(
      status(
        !live.length ? '0 件' : !exact ? `そのままの一致なし・近い候補 ${near} 件` : near ? `${exact} 件と、近い候補 ${near} 件` : `${exact} 件`,
        left ? `本文を確認中（残り ${left} 件）` : '',
      ),
    );
    if (!live.length && !left) return renderNothing(hits.length);
    let divided = !exact;
    for (const [hit, item] of live.slice(0, shown)) {
      if (hit.fuzzy && !divided) {
        divided = true;
        const d = el('div', 'kinko-divider');
        d.append(el('span', '', '近い候補'), el('span', 'kinko-status-right', '打ち間違いや、一部の語の一致'));
        list.append(d);
      }
      list.append(flatRow(item, hit));
    }
    more(live.length);
  }
  function renderNothing(outside: number): void {
    const word = query.trim();
    const narrowed = filter !== 'all' || tag !== null;
    const box = el('div', 'kinko-empty');
    box.append(el('div', 'kinko-empty-title', `「${word}」は見つかりません`));
    box.append(
      el(
        'p',
        'kinko-empty-text',
        narrowed && outside
          ? `絞り込みの外に ${outside} 件あります。`
          : '名前・フォルダー・ノートの本文を探しました。画像や PDF の中の文字と、まだ同期が届いていない物は探せません。',
      ),
    );
    if (narrowed) box.append(textButton('絞り込みを外して探す', () => ((filter = 'all'), (tag = null), render()), 'mod-cta'));
    box.append(textButton('この名前で新規ノートを作る', () => on.newNote(null, word)));
    list.append(box);
  }

  function renderTrash(): void {
    const items = sorted(service.trash());
    const days = host.settings().retentionDays;
    list.append(status(days ? `消してから ${days} 日ほどで、戻せなくなります` : '自動では消えません', `${items.length} 件`));
    for (const item of items) {
      const row = el('div', 'kinko-row kinko-trash-item');
      const info = el('div', 'kinko-row-main');
      const texts = el('span', 'kinko-hit-body');
      const line = el('span', 'kinko-hit-title');
      line.append(el('span', 'kinko-name', shortName(item)));
      if (extensionTag(item)) line.append(el('span', 'kinko-ext', extensionTag(item)));
      texts.append(line, el('span', 'kinko-hit-meta', `最後の更新 ${formatAgo(item.modifiedAt)}`));
      info.append(icon(host, itemIcon(item)), texts);
      row.append(info, textButton('戻す', () => on.restore(item)));
      list.append(row);
    }
    if (!items.length) list.append(el('div', 'kinko-empty-line', 'ごみ箱は空です。'));
  }

  // ---- 検索 ----

  function stop(): void {
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
    abort?.abort();
    abort = null;
  }
  function leaveSearch(): void {
    stop();
    input.value = query = '';
    hits = left = null;
    suggesting = false;
    list.scrollTop = 0;
    render();
  }
  /** keep: 同期などで中身が変わった時の探し直し。前の結果を出したまま差し替える */
  function run(keep = false): void {
    stop();
    query = input.value;
    if (!keep) {
      list.scrollTop = 0;
      shown = PAGE;
    }
    const text = query.trim();
    if (!text) {
      hits = left = null;
      render();
      return;
    }
    trash = false;
    if (hits === null) render();
    else clearBtn.hidden = false;
    timer = window.setTimeout(async () => {
      timer = null;
      if (isStale()) return;
      const ac = (abort = new AbortController());
      const show = (found: SearchHit[], rest: number | null): void => {
        if (isStale() || ac.signal.aborted) return;
        hits = found;
        left = rest;
        render();
      };
      try {
        show(await service.search(text, ac.signal, show), null);
      } catch (e) {
        if (isStale() || ac.signal.aborted) return;
        host.notice(getErrorMessage(e, '検索に失敗しました。'));
        show(hits ?? [], null);
      }
    }, keep ? 60 : 160);
  }
  async function loadTags(): Promise<void> {
    try {
      const found = await service.tags();
      if (isStale()) return;
      const sum = (all: TagInfo[] | null): string | undefined => all?.map((t) => `${t.name}:${t.ids.length}`).join();
      const same = sum(tags) === sum(found);
      tags = found;
      if (!same || tag !== null) render();
    } catch {
      // タグが出ないだけ。検索はそのまま使える
    }
  }

  input.addEventListener('focus', () => {
    void loadTags();
    if (suggesting || trash) return;
    suggesting = true;
    if (!query.trim()) render();
  });
  input.addEventListener('blur', () => {
    if (!suggesting || query.trim()) return;
    window.setTimeout(() => {
      if (isStale() || document.activeElement === input || !suggesting) return;
      suggesting = false;
      render();
    }, 120);
  });
  input.addEventListener('input', () => {
    suggesting = true;
    run();
  });
  input.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return; // 日本語の変換を確定する Enter（Safari は 229 で知らせる）
    if (e.key === 'Escape') {
      e.preventDefault();
      leaveSearch();
      input.blur();
    } else if (e.key === 'Enter') {
      if (host.mobile) return input.blur(); // キーボードを閉じて、結果を広く見せる
      const first = list.querySelector<HTMLElement>('.kinko-hit-main');
      if (query.trim() && first) first.click();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      list.querySelector<HTMLElement>('.kinko-hit-main, .kinko-row-main')?.focus();
    }
  });
  // 候補を押した時に検索欄の焦点を外さない。外れると、押し終わる前に並びが変わる
  for (const area of [list, strip])
    area.addEventListener('mousedown', (e) => {
      if (document.activeElement === input) e.preventDefault();
    });
  list.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const all = [...list.querySelectorAll<HTMLElement>('.kinko-hit-main, button.kinko-row-main, .kinko-trash-row')];
    const at = all.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    e.preventDefault();
    if (e.key === 'ArrowUp' && at === 0) input.focus();
    else all[at + (e.key === 'ArrowDown' ? 1 : -1)]?.focus();
  });

  // ---- ファイルを放して取り込む ----

  const hasFiles = (e: DragEvent): boolean => !!e.dataTransfer?.types.includes('Files');
  function dropInto(row: HTMLElement, id: Id): void {
    row.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      row.classList.add('kinko-is-drop');
    });
    row.addEventListener('dragleave', () => row.classList.remove('kinko-is-drop'));
    row.addEventListener('drop', (e) => {
      row.classList.remove('kinko-is-drop');
      if (!e.dataTransfer?.files.length) return;
      e.preventDefault();
      e.stopPropagation();
      endDrag();
      expanded.add(id);
      on.importFiles(id, [...e.dataTransfer.files]);
    });
  }
  let depth = 0;
  const endDrag = (): void => {
    depth = 0;
    drop.hidden = true;
  };
  const drags: [string, (e: DragEvent) => void][] = [
    ['dragenter', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth++;
      drop.hidden = false;
    }],
    ['dragover', (e) => hasFiles(e) && e.preventDefault()],
    ['dragleave', () => --depth <= 0 && endDrag()],
    ['drop', (e) => {
      endDrag();
      if (!e.dataTransfer?.files.length) return;
      e.preventDefault();
      on.importFiles(null, [...e.dataTransfer.files]);
    }],
  ];
  for (const [type, fn] of drags) container.addEventListener(type, fn as (e: Event) => void);

  function showTrash(): void {
    stop();
    input.value = query = '';
    hits = left = null;
    suggesting = false;
    trash = true;
    list.scrollTop = 0;
    render();
  }

  for (const item of service.items()) if (item.kind === 'folder' && item.parentId === null) expanded.add(item.id);
  render();

  return {
    refresh() {
      if (isStale()) return;
      if (query.trim()) run(true);
      else render();
      if (tag !== null || suggesting) void loadTags();
    },
    select(id) {
      selected = id;
      for (let p = id ? service.item(id)?.parentId : null, n = 0; p && n < 64; n++) {
        expanded.add(p);
        p = service.item(p)?.parentId ?? null;
      }
      render();
    },
    showTrash,
    search(name) {
      trash = false;
      if (name === undefined) {
        input.focus();
        input.select();
        return;
      }
      leaveSearch();
      filter = 'all';
      tag = name.replace(/^#/, '');
      render();
      void loadTags();
    },
    setWarnings(count) {
      moreBtn.classList.toggle('kinko-has-warning', count > 0);
      setIconButton(host, moreBtn, 'more-horizontal', count ? `そのほか（警告 ${count} 件）` : 'そのほか');
    },
    destroy() {
      destroyed = true;
      stop();
      query = '';
      hits = null;
      tags = null;
      tag = selected = null;
      expanded.clear();
      for (const [type, fn] of drags) container.removeEventListener(type, fn as (e: Event) => void);
      clearEl(container);
    },
  };
}
