// 開いているノートの中だけを探す。当て方の決まりは search.ts と同じで、こちらは「全部の当たりの、正確な位置」を返す。
//
//   そのまま  同じ字（全角と半角、大文字と小文字、ひらがなとカタカナ、異体字は同じ字とみなす）
//   近い      長音・ハイフン・送り仮名の有無、読みがな、濁点の違い、変換ミス、打ち間違い
//
// 「近い」は必ず「そのまま」の後ろに並べ、重なる所には出さない。
// 伏せた値の中は、そのままの当たりだけを探す。値の一部に似た物を並べても、探し物の役に立たないため。
// 平文を持つのは解除中のメモリの中だけで、閉じる時に drop() で捨てる。
import type { Range } from './api.ts';
import { clues, EXACT_ONLY, fold, literal, near, parseQuery, roughOf, sameLetters, SEPARATORS, STEM, toTerm, typosFor, unfold, type Find } from './search.ts';

export interface FindLine {
  text: string;
  /** ここから後ろは、画面では伏せている値 */
  valueAt?: number;
}
export interface PageHit {
  /** 何行目か（0 から）と、その行の中の位置 */
  line: number;
  from: number;
  to: number;
  near: boolean;
}
/** 探す場所。閲覧の画面と、2 つの編集欄が、それぞれ用意する */
export interface FindTarget {
  lines(): FindLine[];
  /** 当たりを全部塗る。now は、いま見せている物の番号（無ければ -1） */
  paint(hits: PageHit[], now: number): void;
  /** その当たりを、見える所へ送る。null でも、上の端で切れた行は戻す */
  show(hit: PageHit | null): void;
  /** いま見えている先頭の行 */
  top(): number;
  /** 印を消す。hit があれば、そこから書き始められるようにする */
  leave(hit: PageHit | null): void;
}

/** 多すぎる当たりは、数えても見きれない */
export const MAX_HITS = 2000;

/** 整えた文と、その 1 字ずつが元の文のどこか */
interface Mapped {
  text: string;
  start: number[];
  end: number[];
}
/** 前の字と 1 つになる記号（濁点など） */
const JOINS = /[\p{M}ﾞﾟ]/u;
const CLUSTER = /[^\p{M}ﾞﾟ][\p{M}ﾞﾟ]*|[\p{M}ﾞﾟ]+/gu;

function mapLetters(text: string): Mapped {
  const all = sameLetters(text);
  const out: Mapped = { text: all, start: [], end: [] };
  if (all.length === text.length && !JOINS.test(text)) {
    for (let i = 0; i < text.length; i++) out.end.push(out.start.push(i));
    return out;
  }
  let joined = '';
  for (const m of text.matchAll(CLUSTER)) {
    const part = sameLetters(m[0]);
    joined += part;
    for (let i = 0; i < part.length; i++) {
      out.start.push(m.index);
      out.end.push(m.index + m[0].length);
    }
  }
  if (joined === all) return out;
  // 1 字ずつ整えると違う形になる文字の並び（ハングルの字母など）
  out.start = [...all].flatMap((c) => [...c]).map((_, i) => unfold(text, i, sameLetters));
  while (out.start.length < all.length) out.start.push(text.length);
  out.end = out.start.map((s, i) => Math.max(s + 1, out.start[i + 1] ?? text.length));
  return out;
}
/** fold と同じ所を取り除き、位置の対応も合わせる */
function mapFold(letters: Mapped): Mapped {
  let now = letters;
  for (const re of SEPARATORS) {
    const next: Mapped = { text: '', start: [], end: [] };
    let from = 0;
    const keep = (to: number): void => {
      next.text += now.text.slice(from, to);
      for (let i = from; i < to; i++) {
        next.start.push(now.start[i]!);
        next.end.push(now.end[i]!);
      }
    };
    for (const m of now.text.matchAll(re)) {
      keep(m.index + m[1]!.length);
      from = m.index + m[0].length;
    }
    if (!from) continue;
    keep(now.text.length);
    now = next;
  }
  return now;
}

/** 打ち間違いの当たりの、始まりと終わり */
const nearRange = (word: string): Find | null => {
  const typos = EXACT_ONLY.test(word) ? 0 : typosFor(word);
  return typos
    ? (text) => {
        const at = near(text, word, typos);
        return at < 0 ? null : bestRange(text, word, Math.max(0, at - typos), at + word.length + 2 * typos);
      }
    : null;
};
/** from〜to の中で、term にいちばん近い部分 */
function bestRange(text: string, term: string, from: number, to: number): Range {
  const w = text.slice(from, to);
  let cost = new Array<number>(w.length + 1).fill(0);
  let begin = cost.map((_, j) => j);
  let before: { cost: number[]; begin: number[] } | null = null;
  for (let i = 1; i <= term.length; i++) {
    const c = [i];
    const b = [0];
    for (let j = 1; j <= w.length; j++) {
      // 同じ手数なら、前から始まる方を取る
      const better = (n: number, from: number): boolean => n < least || (n === least && from < at);
      const same = term[i - 1] === w[j - 1];
      let [least, at] = [cost[j - 1]! + (same ? 0 : 1), begin[j - 1]!];
      if (better(cost[j]! + 1, begin[j]!)) [least, at] = [cost[j]! + 1, begin[j]!];
      if (better(c[j - 1]! + 1, b[j - 1]!)) [least, at] = [c[j - 1]! + 1, b[j - 1]!];
      if (before && j > 1 && term[i - 1] === w[j - 2] && term[i - 2] === w[j - 1] && better(before.cost[j - 2]! + 1, before.begin[j - 2]!)) [least, at] = [before.cost[j - 2]! + 1, before.begin[j - 2]!];
      c.push(least);
      b.push(at);
    }
    before = { cost, begin };
    [cost, begin] = [c, b];
  }
  let end = 1;
  const size = (j: number): number => j - begin[j]!;
  const off = (j: number): number => Math.abs(size(j) - term.length);
  // 同じ近さなら、語の途中で切れないように、長い方を取る
  for (let j = 2; j <= w.length; j++) if (cost[j]! < cost[end]! || (cost[j] === cost[end] && (off(j) < off(end) || (off(j) === off(end) && size(j) > size(end))))) end = j;
  return [from + begin[end]!, from + end];
}

interface Finder {
  find: Find;
  /** 伏せた値の中も探すか */
  inValues: boolean;
}

export class PageText {
  private lines: FindLine[];
  private readonly letters: string[];
  private readonly folded: string[];
  private maps = new Map<number, { letters: Mapped; folded: Mapped }>();

  constructor(lines: FindLine[]) {
    this.lines = lines;
    this.letters = lines.map((l) => sameLetters(l.text));
    this.folded = this.letters.map((t) => SEPARATORS.reduce((s, re) => s.replace(re, '$1'), t));
  }

  /** そのままの当たりを上から順に、その後ろに近い当たりを上から順に並べる */
  find(query: string): { hits: PageHit[]; exact: number; more: boolean } {
    const out = new Map<number, PageHit[]>();
    let count = 0;
    const add = (line: number, from: number, to: number, isNear: boolean): boolean => {
      const row = out.get(line) ?? [];
      if (count >= MAX_HITS || from >= to || row.some((h) => from < h.to && to > h.from)) return false;
      row.push({ line, from, to, near: isNear });
      out.set(line, row);
      count++;
      return true;
    };

    const phrase = sameLetters(query).trim();
    const words = parseQuery(query);
    if (!phrase || !words.length) return { hits: [], exact: 0, more: false };

    // 1. そのまま。空白で区切った語は、続きの文として見つからず、どの語もある時に、語ごとに数える
    this.exact(phrase, add);
    if (!count && words.length > 1) {
      const each = [...new Set(phrase.split(/\s+/))];
      if (each.every((w) => this.letters.some((t) => t.includes(w)))) for (const w of each) this.exact(w, add);
    }
    const exact = count;

    // 2. 近い
    const typed = query.normalize('NFKC').toLowerCase().split(/\s+/).filter(Boolean);
    // カタカナで打った語（サーバーなど）は、漢字の読みとは比べない
    const loan = new Set(typed.filter((w) => /[ァ-ヶ]/.test(w)).map(fold));
    const kinds = <T>(word: string, finds: T[]): T[] => (loan.has(word) && /^[ぁ-ん]+$/.test(word) ? finds.slice(0, 1) : finds);
    const terms = words.map(toTerm);
    const run = (finders: Finder[]): void => {
      for (const f of finders) for (let i = 0; i < this.folded.length && count < MAX_HITS; i++) this.near(i, f, out, add);
    };
    run(terms.flatMap((t) => kinds(t.word, t.sure).map((find, i) => ({ find, inValues: i === 0 }))));
    const rough = (short: boolean): Finder[] =>
      terms.flatMap((t) => {
        // 2 文字以下の語は、濁点や字が違えばほとんど別の語なので、ほかに何も無い時だけにする
        if (EXACT_ONLY.test(t.word) || t.word.length <= 2 !== short) return [];
        const typo = nearRange(t.word);
        return [...kinds(t.word, roughOf(t)), ...(typo ? [typo] : [])].map((find) => ({ find, inValues: false }));
      });
    run(rough(false));
    if (!count) run(rough(true));
    // 3. 何も無ければ、長い語や話し言葉を、手掛かりになる語へ分ける
    const split = !count;
    if (split)
      for (const clue of typed.flatMap(clues)) {
        const had = count;
        const word = fold(clue);
        run((/[ァ-ヶ]/.test(clue) ? [literal(word)] : toTerm(word).sure).map((find) => ({ find, inValues: false })));
        const stem = STEM.exec(word)?.[1];
        if (count === had && stem) run([{ find: literal(stem), inValues: false }]);
      }

    const hits = [...out.values()].flat().sort((a, b) => Number(a.near) - Number(b.near) || a.line - b.line || a.from - b.from);
    // 分けた語が隣り合っていれば、1 つの当たりにする（「暗証」「番号」を 2 か所と数えない）
    if (split)
      for (let i = hits.length - 1; i > 0; i--) {
        const [a, b] = [hits[i - 1]!, hits[i]!];
        if (a.line === b.line && a.to === b.from) hits.splice(i - 1, 2, { ...a, to: b.to });
      }
    return { hits, exact, more: count >= MAX_HITS };
  }

  private exact(word: string, add: (line: number, from: number, to: number, near: boolean) => boolean): void {
    for (const [i, text] of this.letters.entries())
      for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + word.length)) {
        const { start, end } = this.map(i).letters;
        add(i, start[at]!, end[at + word.length - 1]!, false);
      }
  }

  /** 1 行の中の、まだ当たっていない所だけを探す */
  private near(i: number, { find, inValues }: Finder, out: Map<number, PageHit[]>, add: (line: number, from: number, to: number, near: boolean) => boolean): void {
    const { text, valueAt } = this.lines[i]!;
    if (!find(this.folded[i]!)) return;
    const { folded } = this.map(i);
    const limit = inValues || valueAt === undefined ? text.length : valueAt;
    // 当たった所で行を切り、残りをそれぞれ探す
    const cuts = (out.get(i) ?? []).map((h): Range => [h.from, h.to]).sort((a, b) => a[0] - b[0]);
    const todo: Range[] = [];
    let from = 0;
    for (const [a, b] of [...cuts, [limit, Infinity] as Range]) {
      let to = from;
      while (to < folded.text.length && folded.end[to]! <= a) to++;
      if (to > from) todo.push([from, to]);
      from = to;
      while (from < folded.text.length && folded.start[from]! < b) from++;
    }
    for (let part = todo.pop(); part; part = todo.pop()) {
      const r = find(folded.text.slice(...part));
      if (!r || r[0] >= r[1]) continue;
      const [a, b] = [part[0] + r[0], part[0] + r[1]];
      let end = folded.end[b - 1]!;
      // 取り除いてから比べた長音は、当たりに含めて見せる（サーバ と サーバー）
      while (end < limit && /[ーｰ]/.test(text[end]!)) end++;
      if (!add(i, folded.start[a]!, end, true)) continue;
      if (a > part[0]) todo.push([part[0], a]);
      if (b < part[1]) todo.push([b, part[1]]);
    }
  }

  private map(i: number): { letters: Mapped; folded: Mapped } {
    let m = this.maps.get(i);
    if (!m) {
      const letters = mapLetters(this.lines[i]!.text);
      this.maps.set(i, (m = { letters, folded: mapFold(letters) }));
    }
    return m;
  }

  drop(): void {
    this.lines = [];
    this.letters.length = this.folded.length = 0;
    this.maps.clear();
  }
}
