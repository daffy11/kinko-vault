// ページ内検索の帯。閲覧の画面と 2 つの編集欄で、同じ物を使う。
//
// 打った語と当たりは、画面の部品とメモリの中だけに置く。閉じると当たりを、ノートを離れると語も捨てる。
import type { KinkoHost } from '../core/api.ts';
import { PageText, type FindTarget, type PageHit } from '../core/page-find.ts';
import { el, icon, iconButton } from './types.ts';

export interface FindBar {
  el: HTMLElement;
  /** 開いて、欄に焦点を入れる。もう開いていれば、打ち直せるようにする */
  open(): void;
  close(): void;
  isOpen(): boolean;
  hasFocus(): boolean;
  /** 次（1）か前（-1）の当たりへ。閉じていれば開く */
  step(by: 1 | -1): void;
  /** いまの当たりを、見える所へ送り直す */
  show(): void;
  /** 本文が変わったか、閲覧と編集が切り替わった。いまの場所のまま探し直す */
  refresh(): void;
  destroy(): void;
}

const WAIT_MS = 120;

export function createFindBar(
  host: KinkoHost,
  on: {
    /** いま探す場所。まだ読み込んでいなければ null */
    target(): FindTarget | null;
    /** 開いた・閉じた */
    toggled(open: boolean): void;
  },
): FindBar {
  const root = el('div', 'kinko-find');
  root.hidden = true;
  root.setAttribute('role', 'search');
  const row = el('div', 'kinko-find-row');
  const pill = el('div', 'kinko-find-field');
  const input = el('input', 'kinko-find-input');
  input.type = 'text';
  input.placeholder = 'ページ内を検索';
  input.setAttribute('aria-label', 'このノートの中を検索');
  input.enterKeyHint = 'search';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.setAttribute('autocapitalize', 'off');
  input.setAttribute('autocorrect', 'off');
  const count = el('span', 'kinko-find-count');
  count.setAttribute('role', 'status');
  const more = el('span', 'kinko-find-near');
  pill.append(icon(host, 'search'), input, more, count);
  const prev = iconButton(host, 'chevron-up', '前の当たり', () => step(-1));
  const next = iconButton(host, 'chevron-down', '次の当たり', () => step(1));
  row.append(pill, prev, next, iconButton(host, 'x', '検索を閉じる', () => close()));
  root.append(row);

  let page: PageText | null = null;
  let target: FindTarget | null = null;
  let hits: PageHit[] = [];
  let exact = 0;
  let capped = false;
  let now = -1;
  /** 探し始める場所。打っている間は動かさない */
  let from: { line: number; from: number } = { line: 0, from: 0 };
  let timer: number | null = null;

  const after = (h: PageHit): boolean => h.line > from.line || (h.line === from.line && h.from >= from.from);
  /** 見ていた場所から下で、いちばん近い物。そのままの当たりを先に見る */
  function pick(): number {
    if (!hits.length) return -1;
    const [first, last] = exact ? [0, exact] : [0, hits.length];
    for (let i = first; i < last; i++) if (after(hits[i]!)) return i;
    return first;
  }
  function stop(): void {
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
  }
  function paint(): void {
    target?.paint(hits, now);
    const typed = input.value.trim() !== '';
    const isNear = now >= exact;
    const near = hits.length - exact;
    count.textContent = !typed ? '' : !hits.length ? '0 件' : isNear ? `近い ${now - exact + 1} / ${near}${capped ? '+' : ''}` : `${now + 1} / ${exact}${capped && !near ? '+' : ''}`;
    more.textContent = typed && !isNear && near ? `近い ${near}${capped ? '+' : ''}` : '';
    pill.classList.toggle('kinko-is-none', typed && !hits.length);
    prev.disabled = next.disabled = hits.length < 2;
  }
  /** move は、当たりを見える所へ送るか */
  function run(move: boolean): void {
    stop();
    if (root.hidden) return;
    const at = on.target();
    if (at !== target) {
      target?.leave(null);
      target = at;
      page?.drop();
      page = null;
      // 行の数え方は、閲覧と編集で違う
      from = { line: at?.top() ?? 0, from: 0 };
    }
    if (!target) return;
    if (!input.value.trim()) [hits, exact, capped] = [[], 0, false];
    else ({ hits, exact, more: capped } = (page ??= new PageText(target.lines())).find(input.value));
    now = pick();
    paint();
    if (move) show();
  }
  function soon(move: boolean): void {
    stop();
    timer = window.setTimeout(() => run(move), WAIT_MS);
  }
  function show(): void {
    const hit = hits[now];
    if (hit) target?.show(hit);
  }
  function step(by: 1 | -1): void {
    if (root.hidden) return open();
    if (timer !== null) run(false);
    if (!hits.length) return;
    now = (now + by + hits.length) % hits.length;
    from = { line: hits[now]!.line, from: hits[now]!.from };
    paint();
    show();
  }
  function open(): void {
    if (root.hidden) {
      root.hidden = false;
      target = on.target();
      from = { line: target?.top() ?? 0, from: 0 };
      on.toggled(true);
    }
    // 押した流れの中で焦点を入れると、iPhone でもキーボードが出る
    input.focus({ preventScroll: true });
    input.select();
    run(true);
  }
  function close(): void {
    if (root.hidden) return;
    const hit = hits[now] ?? null;
    clear();
    root.hidden = true;
    target?.leave(hit);
    target = null;
    on.toggled(false);
  }
  function clear(): void {
    stop();
    page?.drop();
    page = null;
    hits = [];
    exact = 0;
    now = -1;
  }

  input.addEventListener('input', () => soon(true));
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    // スマホの「検索」は、打ち終わった合図。キーボードを閉じて、当たりを広く見せる
    if (input.ownerDocument.body.classList.contains('is-phone')) {
      if (timer !== null) run(true);
      input.blur();
    } else step(e.shiftKey ? -1 : 1);
  });
  root.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    close();
  });
  // 前・次を押しても、キーボードの出方を変えない
  for (const b of [prev, next]) b.addEventListener('pointerdown', (e) => e.preventDefault());
  for (const b of [prev, next]) b.addEventListener('mousedown', (e) => e.preventDefault());

  return {
    el: root,
    open,
    close,
    isOpen: () => !root.hidden,
    hasFocus: () => input === input.ownerDocument.activeElement,
    step,
    show,
    refresh() {
      if (root.hidden) return;
      page?.drop();
      page = null;
      soon(false);
    },
    /** 欄の文字は、画面を片付ける側（clearEl）が消す */
    destroy() {
      clear();
      target = null;
    },
  };
}
