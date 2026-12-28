// ページ内検索の印を、閲覧の画面に付ける。
import type { FindLine, FindTarget, PageHit } from '../core/page-find.ts';

/** 「項目名: 値」の、値が始まる所 */
export function valueStart(line: string): number {
  const colon = line.search(/[:：]/);
  return colon > 0 ? colon + 1 : 0;
}
/** 伏せた値の行を囲む。null で外す */
export function markRow(row: HTMLElement, found: { near: boolean; now: boolean } | null): void {
  row.classList.toggle('kinko-found-row', !!found);
  row.classList.toggle('kinko-is-near', !!found?.near);
  row.classList.toggle('kinko-is-now', !!found?.now);
}

/** 秘密の値のカードの、行の元の文。カードを片付けると空になる */
export const secretText = new WeakMap<Element, () => string>();

interface Piece {
  node: Text;
  /** node の中の何文字目からか */
  offset: number;
  length: number;
}
interface Line extends FindLine {
  pieces: Piece[];
  /** 秘密の値のカードの行 */
  row: HTMLElement | null;
  el: Element;
}
const BLOCKS = new Set(['ADDRESS', 'BLOCKQUOTE', 'DD', 'DIV', 'DL', 'DT', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HR', 'LI', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'TBODY', 'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL']);

/** 画面の文字を、上から行に分ける。太字やリンクで切れている語も、1 つの行としてつなぐ */
function read(root: Element): Line[] {
  const out: Line[] = [];
  let line: Line | null = null;
  const text = (node: Text): void => {
    let offset = 0;
    for (const [i, part] of node.data.split('\n').entries()) {
      if (i) line = null;
      if (part) {
        if (!line) out.push((line = { text: '', pieces: [], row: null, el: node.parentElement! }));
        line.text += part;
        line.pieces.push({ node, offset, length: part.length });
      }
      offset += part.length + 1;
    }
  };
  const walk = (el: Element): void => {
    for (const child of el.childNodes) {
      if (child.nodeType === 3) text(child as Text);
      else if (child.nodeType === 1) visit(child as Element);
    }
  };
  const visit = (el: Element): void => {
    if (el.matches('.kinko-secret')) {
      line = null;
      for (const row of el.querySelectorAll<HTMLElement>('.kinko-secret-row')) {
        const raw = secretText.get(row)?.();
        if (raw) out.push({ text: raw, valueAt: valueStart(raw), pieces: [], row, el: row });
      }
    } else if (el.matches('.kinko-embed')) {
      // 読み込み中の文や大きさは探さない。項目の名前だけ
      line = null;
      for (const name of el.querySelectorAll('.kinko-name')) walk(name);
      line = null;
    } else if (el.tagName === 'BR') line = null;
    else if (el.namespaceURI?.endsWith('svg')) return;
    else {
      const block = BLOCKS.has(el.tagName);
      if (block) line = null;
      walk(el);
      if (block) line = null;
    }
  };
  visit(root);
  return out;
}

/** body の中を探し、scroller を送る */
/** 送る所のうち、見えている範囲。スマホでは、下に浮いているバーの裏まで続いていることがある */
export function seenArea(scroller: HTMLElement): { top: number; bottom: number; height: number } {
  const { top, bottom } = scroller.getBoundingClientRect();
  const covered = Math.max(0, parseFloat(getComputedStyle(scroller).getPropertyValue('--kinko-bottom')) || 0);
  const end = Math.min(bottom, (scroller.closest('.kinko-root') ?? scroller).getBoundingClientRect().bottom - covered);
  return { top, bottom: end, height: end - top };
}
/** 見えている範囲の、端に寄りすぎていない所にあるか。もう見えている当たりのために、画面を動かさない */
export const inView = (r: { top: number; bottom: number }, box: { top: number; height: number }): boolean => r.top >= box.top + box.height * 0.12 && r.bottom <= box.top + box.height * 0.7;
/** 上の端で切れている文字の行の、いちばん上と下。無ければ、どちらも端と同じ */
function cutLine(scroller: HTMLElement, edge: number): { top: number; bottom: number } {
  const doc = scroller.ownerDocument;
  const { left, width } = scroller.getBoundingClientRect();
  const cut = { top: edge, bottom: edge };
  for (const part of [0.1, 0.3, 0.5]) {
    const at = doc.elementFromPoint(left + width * part, edge + 1);
    if (!at || !scroller.contains(at)) continue;
    const range = doc.createRange();
    range.selectNodeContents(at);
    for (const r of range.getClientRects()) {
      // 画像やカードなどの高い物は、切れていてよい
      if (r.height <= 0 || r.height >= 64 || r.top >= edge - 1 || r.bottom <= edge + 1) continue;
      cut.top = Math.min(cut.top, r.top);
      cut.bottom = Math.max(cut.bottom, r.bottom);
    }
  }
  return cut;
}
/** 上の端で文字の行が切れていたら、全部見える所まで戻すか、全部隠れる所まで送る。hit は、隠してはいけない当たり */
export function uncut(scroller: HTMLElement, hit?: { top: number; bottom: number }): void {
  const { top: edge, bottom: end } = seenArea(scroller);
  const cut = cutLine(scroller, edge);
  if (cut.top === edge) return;
  // 当たりの下に空いている分だけ、すき間を取る。2px は、当たりの枠
  const room = (hit ? end - 2 - hit.bottom : Infinity) - (edge - cut.top);
  const back = edge - cut.top + Math.min(4, Math.max(0, room));
  const on = Math.ceil(cut.bottom - edge);
  const canBack = scroller.scrollTop > 0 && room >= 0;
  const canGoOn = scroller.scrollTop + on <= scroller.scrollHeight - scroller.clientHeight && (!hit || hit.top - on >= edge + 4);
  if (canGoOn && (on <= 6 || !canBack)) scroller.scrollTop += on;
  else if (canBack) {
    scroller.scrollTop -= back;
    // すき間から、1 つ上の行の下の端がのぞいたら、その分だけ詰める
    const peek = Math.ceil(cutLine(scroller, edge).bottom - edge);
    if (peek <= 6) scroller.scrollTop += peek;
  }
}
export function readFind(body: HTMLElement, scroller: HTMLElement): FindTarget {
  let marks = new Map<PageHit, HTMLElement[]>();
  function clear(): void {
    const parents = new Set<Node>();
    for (const m of [...marks.values()].flat()) {
      if (m.classList.contains('kinko-found-row')) markRow(m, null);
      else if (m.parentNode) {
        parents.add(m.parentNode);
        m.replaceWith(...m.childNodes);
      }
    }
    for (const p of parents) p.normalize();
    marks = new Map();
  }
  return {
    lines: () => read(body).map(({ text, valueAt }) => ({ text, ...(valueAt !== undefined && { valueAt }) })),
    paint(hits, now) {
      clear();
      const lines = read(body);
      // 後ろから順に包めば、前の文字の位置は変わらない
      const order = hits.map((hit, i) => ({ hit, now: i === now })).sort((a, b) => b.hit.line - a.hit.line || b.hit.from - a.hit.from);
      for (const { hit, now: isNow } of order) {
        const line = lines[hit.line];
        if (!line) continue;
        if (line.row) {
          const { row } = line;
          markRow(row, { near: hit.near && !(row.classList.contains('kinko-found-row') && !row.classList.contains('kinko-is-near')), now: isNow || row.classList.contains('kinko-is-now') });
          marks.set(hit, [row]);
          continue;
        }
        const made: HTMLElement[] = [];
        let end = line.text.length;
        for (const p of [...line.pieces].reverse()) {
          const start = end - p.length;
          const [from, to] = [Math.max(hit.from, start) - start, Math.min(hit.to, end) - start];
          end = start;
          if (from >= to) continue;
          p.node.splitText(p.offset + to);
          const mid = p.node.splitText(p.offset + from);
          const mark = body.ownerDocument.createElement('span');
          mark.className = `kinko-found${hit.near ? ' kinko-is-near' : ''}${isNow ? ' kinko-is-now' : ''}`;
          made[0]?.classList.add('kinko-goes-back');
          if (made.length) mark.classList.add('kinko-goes-on');
          mid.replaceWith(mark);
          mark.append(mid);
          made.unshift(mark);
        }
        marks.set(hit, made);
      }
    },
    show(hit) {
      const mark = hit && marks.get(hit)?.[0];
      if (!mark) return uncut(scroller);
      const [r, box] = [mark.getBoundingClientRect(), seenArea(scroller)];
      if (!inView(r, box)) scroller.scrollTop += r.top + r.height / 2 - (box.top + box.height * 0.4);
      // 横に送れる表やコードの中
      for (let p = mark.parentElement; p && p !== scroller; p = p.parentElement) {
        if (p.scrollWidth <= p.clientWidth + 1) continue;
        const [m, b] = [mark.getBoundingClientRect(), p.getBoundingClientRect()];
        if (m.left < b.left || m.right > b.right) p.scrollLeft += m.left - b.left - 24;
      }
      uncut(scroller, mark.getBoundingClientRect());
    },
    top() {
      const from = scroller.getBoundingClientRect().top;
      const lines = read(body);
      const i = lines.findIndex((l) => l.el.getBoundingClientRect().bottom > from);
      return i < 0 ? 0 : i;
    },
    leave: clear,
  };
}
