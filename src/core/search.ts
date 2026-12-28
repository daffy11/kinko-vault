// 金庫の中の検索。解除している間だけ、メモリの中で動く。
// 平文の索引なので、ここからファイル・localStorage・Obsidian の検索へは何も渡さない。ロックで drop() する。
//
// 当て方は 3 段階。
//   1. 語がそのままある（送り仮名・長音・ハイフン・異体字・読みがなの違いは、同じと見なす）
//   2. 空白の無い長い語や話し言葉は、手掛かりになる語へ分けて、珍しい語ほど重く数える
//   3. 打ち間違い・変換ミス。必ず 1 と 2 の後ろに置き、「近い候補」として見せる
import type { Id, ItemInfo, Range, SearchHit, TagInfo } from './api.ts';
import { readingsOf, unvoice, yomiPattern, type YomiPattern } from './yomi.ts';
import { VARIANTS } from './yomi-data.ts';

// ---- 文字を整える ----

const variants = new Map<string, string>();
{
  const c = [...VARIANTS];
  for (let i = 0; i + 1 < c.length; i += 2) variants.set(c[i]!, c[i + 1]!);
}
const VARIANT = new RegExp(`[${[...variants.keys()].join('')}]`, 'gu');

/** 全角と半角、大文字と小文字、ひらがなとカタカナ、異体字（髙と高など）の違いを無くす。人が「同じ字」と思う範囲 */
export function sameLetters(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60))
    .replace(VARIANT, (c) => variants.get(c)!);
}
/** 番号の区切りと、長音・ハイフン。どれも、先頭の 1 字だけを残す */
export const SEPARATORS = [/([\d)])[ \-‐-―−()]+(?=\d)/g, /([ぁ-んa-z])[ー\-‐-―−・]+/g] as const;
/** sameLetters に加えて、長音やハイフンの有無、番号の区切りの違いを無くす。行の数は変わらない */
export function fold(text: string): string {
  return SEPARATORS.reduce((t, re) => t.replace(re, '$1'), sameLetters(text));
}

/** 空白（全角も）で区切った語。 */
export function parseQuery(query: string): string[] {
  return [...new Set(fold(query).split(/\s+/).filter(Boolean))];
}

const isKanji = (c: string | undefined): boolean => !!c && /[々一-鿿豈-﫿]/.test(c);
const isKana = (c: string | undefined): boolean => !!c && c >= 'ぁ' && c <= 'ん';
const KANA_ONLY = /^[ぁ-ん]+$/;
/** 数字や記号だけの語は、1 文字違えば別の物なので、そのままの一致だけにする */
export const EXACT_ONLY = /^[\d\p{P}\p{S}]+$/u;

// ---- 語と、その当て方 ----

export type Find = (text: string) => Range | null;

export interface Term {
  word: string;
  /** そのまま。揺れを同じと見なす物も含む。前にある物ほど確か */
  sure: Find[];
  /** 変換ミスと濁点の違い。使う時に作る */
  rough: Find[] | null;
}

export const literal = (word: string): Find => (text) => {
  const at = text.indexOf(word);
  return at < 0 ? null : [at, at + word.length];
};
const byRegExp = (re: RegExp): Find => (text) => {
  const m = re.exec(text);
  return m && [m.index, m.index + m[0].length];
};
const byYomi = (p: YomiPattern): Find => (text) => p.find(text);

/** 送り仮名の有無を問わない形（申込 と 申し込み）。漢字が 2 つ以上ある語だけ */
function okurigana(word: string): RegExp | null {
  const cs = [...word];
  if (cs.filter(isKanji).length < 2) return null;
  let out = '';
  for (const [i, c] of cs.entries()) {
    const escaped = c.replace(/[\\^$.*+?()[\]{}|\-/]/g, '\\$&');
    if (isKanji(c)) out += escaped + (isKanji(cs[i + 1]) ? '[ぁ-ん]{0,2}' : '');
    else if (isKana(c) && (isKanji(cs[i - 1]) || (isKana(cs[i - 1]) && isKanji(cs[i - 2])))) out += `${escaped}?`;
    else out += escaped;
  }
  return new RegExp(out, 'u');
}

export function toTerm(word: string): Term {
  const sure = [literal(word)];
  const okuri = okurigana(word);
  if (okuri) sure.push(byRegExp(okuri));
  if (KANA_ONLY.test(word) && word.length >= 2) {
    const yomi = yomiPattern(word, false);
    if (yomi) sure.push(byYomi(yomi));
  }
  return { word, sure, rough: null };
}

export function roughOf(t: Term): Find[] {
  if (t.rough) return t.rough;
  const out: Find[] = [];
  if (KANA_ONLY.test(t.word) && t.word.length >= 2) {
    // 濁点の付け忘れ・付け間違い
    const plain = unvoice(t.word);
    out.push((text) => literal(plain)(unvoice(text)));
    const yomi = yomiPattern(t.word, true);
    if (yomi) out.push(byYomi(yomi));
  } else for (const reading of readingsOf(t.word)) {
    // 同じ読みの、別の漢字
    const yomi = yomiPattern(reading, false);
    if (yomi) out.push(byYomi(yomi));
  }
  return (t.rough = out);
}

// ---- 語に分ける ----

const STOP = new Set(
  (
    'いつ どこ だれ なに なん 何 誰 次 今 どう どれ どの これ それ あれ する した して したら すれば ある いる ない なる なっ から まで って だっけ っけ ' +
    'けど かも たい ほしい 教え 教えて 知り たく どうやって ばいい いい の は が を に へ と で も や か ね よ な だ です ます でし まし た て る れ ' +
    'さん くん ちゃん こと もの とき 時 日 者 用 先 分 あと 出 方 件 的 中 上 下 一 番 もう まだ どんな あの なんだ なんだっけ いくら 確認 場所'
  ).split(' '),
);
const segmenter = typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter('ja', { granularity: 'word' }) : null;
/** 語の区切りを調べる機能が無い環境では、文字の種類が変わる所で分ける */
const split = (text: string): string[] =>
  segmenter ? [...segmenter.segment(text)].map((x) => x.segment) : (text.match(/[々一-鿿]+[ぁ-ん]{0,2}|[ぁ-ん]+|[a-z]+|\d+|[^\s]/gu) ?? []);

/** 空白の無い長い語や文から、手掛かりになる語だけを取り出す */
export function clues(word: string): string[] {
  const parts = split(word);
  const out: string[] = [];
  for (const [i, x] of parts.entries()) {
    if (STOP.has(x) || /^[\p{P}\p{S}\s]+$/u.test(x)) continue;
    if (KANA_ONLY.test(x)) {
      const next = parts[i + 1];
      if (x.length >= 3) out.push(x);
      // 人の名前などは、短く切れすぎることがある
      else if (next && KANA_ONLY.test(next) && x.length + next.length <= 5) out.push(x + next);
      continue;
    }
    const stem = STEM.exec(x)?.[1];
    if (!stem || !STOP.has(stem)) out.push(x);
  }
  return [...new Set(out)].filter((x) => x !== word);
}
export const STEM = /^([々一-鿿]+)[ぁ-ん]+$/u;

// ---- 索引 ----

interface Doc {
  item: ItemInfo;
  name: string;
  path: string;
  pathFolded: string;
  /** 本文を読んだ版。まだなら null */
  bodyRev: Id | null;
  raw: string;
  body: string;
  tags: string[];
}

interface Match {
  score: number;
  fuzzy: boolean;
  /** 本文の中の位置。名前・フォルダーで当たったら -1 */
  at: number;
}
interface Found extends Match {
  doc: Doc;
}
/** 1 つの項目について、語がどれだけ当たったか（0〜1） */
interface Cover extends Match {
  part: number;
}
const NONE: Cover = { part: 0, score: 0, fuzzy: false, at: -1 };

/** 分けた手掛かりのうち、重さでこの割合以上が当たった物だけを出す */
const MIN_PART = 0.34;
/** いちばん近い物に比べて、この割合より遠い物は出さない */
const NEAR_BEST = 0.6;
/** 語の一部だけの当たりで、これより少ない物は、そのままの当たりが無い時に、数件だけ出す */
const MOSTLY = 0.7;
const MAX_PARTIAL = 5;

export class SearchIndex {
  private readonly docs = new Map<Id, Doc>();
  private source: ReadonlyMap<Id, ItemInfo> | null = null;
  private closed = false;

  /** 一覧に合わせる。消えた項目と、版が変わった本文は捨てる。 */
  sync(items: ReadonlyMap<Id, ItemInfo>): void {
    if (this.closed || this.source === items) return;
    this.source = items;
    const paths = new Map<Id, string>();
    const pathOf = (id: Id | null): string => {
      const folder = id === null ? undefined : items.get(id);
      if (!folder) return '';
      const known = paths.get(folder.id);
      if (known !== undefined) return known;
      const up = pathOf(folder.parentId);
      const path = up ? `${up}/${folder.name}` : folder.name;
      paths.set(folder.id, path);
      return path;
    };
    for (const id of [...this.docs.keys()]) if (!items.has(id)) this.docs.delete(id);
    for (const item of items.values()) {
      const old = this.docs.get(item.id);
      const path = pathOf(item.parentId);
      const same = old?.bodyRev === item.revId;
      this.docs.set(item.id, {
        item,
        name: old?.item.name === item.name ? old.name : fold(item.name),
        path,
        pathFolded: old?.path === path ? old.pathFolded : fold(path),
        bodyRev: same ? old.bodyRev : null,
        raw: same ? old.raw : '',
        body: same ? old.body : '',
        tags: same ? old.tags : [],
      });
    }
  }

  hasBody(id: Id): boolean {
    return this.docs.get(id)?.bodyRev != null;
  }
  setBody(id: Id, revId: Id, text: string): void {
    const d = this.docs.get(id);
    if (this.closed || !d || d.item.revId !== revId) return;
    d.bodyRev = revId;
    d.raw = text;
    d.body = fold(text);
    d.tags = tagsIn(text);
  }

  /** 本文にある #タグ。多く使われている順 */
  tags(): TagInfo[] {
    const by = new Map<string, TagInfo>();
    for (const d of this.docs.values())
      for (const name of d.tags) {
        const key = fold(name);
        const t = by.get(key);
        if (t) t.ids.push(d.item.id);
        else by.set(key, { name, ids: [d.item.id] });
      }
    return [...by.values()].sort((a, b) => b.ids.length - a.ids.length || a.name.localeCompare(b.name, 'ja'));
  }

  /** 近い順に返す。打ち間違いや、語の一部だけで当たった物（fuzzy）は後ろに置く。 */
  find(words: string[]): SearchHit[] {
    const steps = this.search(words);
    for (;;) {
      const s = steps.next();
      if (s.done) return s.value;
    }
  }

  /** find と同じ。件数が多い時に画面を止めないよう、少しずつ進める */
  *search(words: string[]): Generator<void, SearchHit[]> {
    if (!words.length || this.closed) return [];
    const docs = [...this.docs.values()];
    const terms = words.map(toTerm);

    // 1. 全部の語が、そのままある
    const direct: (Match | null)[][] = [];
    for (const t of terms) direct.push(yield* each(docs, (d) => matchSure(d, t)));
    const found: Found[] = [];
    const done = new Set<Doc>();
    const phrase = words.length > 1 ? words.join(' ') : null;
    for (const [i, doc] of docs.entries()) {
      const ms = direct.map((row) => row[i]!);
      if (!ms.every(Boolean)) continue;
      done.add(doc);
      let at = -1;
      // 抜粋は、語を最も多く含む行にする
      for (const m of ms) if (m.at >= 0 && (at < 0 || countIn(doc.body, m.at, words) > countIn(doc.body, at, words))) at = m.at;
      const bonus = phrase && (doc.name.includes(phrase) || doc.body.includes(phrase)) ? 0.1 : 0;
      found.push({ doc, score: 2 + bonus + ms.reduce((n, m) => n + m.score, 0) / ms.length, fuzzy: false, at });
    }

    // 2 と 3. 語ごとに「丸ごとの打ち間違い」と「分けた手掛かり」の良い方を取る
    const rows: { covers: Cover[]; weight: number }[] = [];
    for (const [k, t] of terms.entries()) rows.push(yield* this.cover(docs, t, direct[k]!));
    const total = rows.reduce((n, r) => n + r.weight, 0);
    const rest: (Found & { part: number })[] = [];
    for (const [i, doc] of docs.entries()) {
      if (done.has(doc)) continue;
      let part = 0;
      let score = 0;
      let fuzzy = false;
      let at = -1;
      for (const r of rows) {
        const c = r.covers[i]!;
        part += (r.weight * c.part) / total;
        score += ((r.weight * c.part) / total) * (0.6 + 0.4 * c.score);
        fuzzy ||= c.fuzzy || c.part < 0.999;
        if (c.at >= 0) at = c.at;
      }
      if (part) rest.push({ doc, part, score, fuzzy, at });
    }
    const best = rest.reduce((n, r) => Math.max(n, r.score), 0);
    const exact = found.length > 0;
    let few = MAX_PARTIAL;
    for (const r of rest.sort((a, b) => b.score - a.score)) {
      if (r.score < best * NEAR_BEST || r.part < MIN_PART) break;
      if (!r.fuzzy || r.part >= MOSTLY || (!exact && few-- > 0)) found.push(r);
    }

    found.sort((a, b) => Number(a.fuzzy) - Number(b.fuzzy) || b.score - a.score || b.doc.item.modifiedAt - a.doc.item.modifiedAt);
    const marks = marker(terms);
    return found.map(({ doc, fuzzy, at }) => ({
      itemId: doc.item.id,
      path: doc.path,
      excerpt: at < 0 ? null : excerpt(doc, at),
      fuzzy,
      marks,
    }));
  }

  /** 1 つの語が、それぞれの項目にどれだけ当たるか */
  private *cover(docs: Doc[], t: Term, direct: (Match | null)[]): Generator<void, { covers: Cover[]; weight: number }> {
    const hits = direct.filter(Boolean).length;
    // そのままの当たりが十分にあれば、打ち間違いまでは探さない
    const whole = hits < ENOUGH ? yield* each(docs, (d) => matchRough(d, t)) : [];
    if (hits) {
      const covers = direct.map((m, i): Cover => (m ? { ...m, part: 1 } : whole[i] ? { ...whole[i], part: WHOLE } : NONE));
      return { covers, weight: rarity(hits, docs.length) };
    }
    const parts: { row: (Match | null)[]; weight: number; sure: number }[] = [];
    for (const word of clues(t.word)) {
      const c = toTerm(word);
      let sure = 1;
      let row = yield* each(docs, (d) => matchSure(d, c));
      if (!row.some(Boolean)) {
        sure = 0.8;
        row = yield* each(docs, (d) => matchRough(d, c));
      }
      const stem = STEM.exec(word)?.[1];
      if (!row.some(Boolean) && stem) {
        // 活用の違い（落とした と 落とす）は、漢字の部分だけで見る
        const s = toTerm(stem);
        sure = stem.length > 1 ? 0.9 : 0.6;
        row = yield* each(docs, (d) => matchSure(d, s));
      }
      const small = [...word].length === 1 || /^\d+$/.test(word) ? 0.35 : 1;
      parts.push({ row, sure, weight: rarity(row.filter(Boolean).length, docs.length) * small });
    }
    const total = parts.reduce((n, p) => n + p.weight, 0) || 1;
    const covers = docs.map((_, i): Cover => {
      const c: Cover = { ...NONE };
      let n = 0;
      for (const p of parts) {
        const m = p.row[i];
        if (!m) continue;
        n++;
        const w = (p.weight * p.sure) / total;
        c.part += w;
        c.score += w * m.score;
        c.fuzzy ||= m.fuzzy || p.sure < 1;
        if (m.at >= 0) c.at = m.at;
      }
      c.fuzzy ||= n < parts.length;
      const m = whole[i];
      return m && c.part < WHOLE ? { ...m, part: WHOLE } : c;
    });
    return { covers, weight: rarity(covers.filter((c) => c.part >= 0.5).length, docs.length) };
  }

  /** 全部を捨てる。以後は何も受け取らない。 */
  drop(): void {
    this.closed = true;
    this.source = null;
    for (const d of this.docs.values()) {
      d.raw = d.body = d.name = d.path = d.pathFolded = '';
      d.tags = [];
    }
    this.docs.clear();
  }
}
/** 語が丸ごと、打ち間違いとして当たった時の割合 */
const WHOLE = 0.85;
const ENOUGH = 20;

/** 少ない項目にしか無い語ほど重い */
const rarity = (hits: number, all: number): number => Math.log(1 + all / (hits || 0.7));

function* each<T>(docs: Doc[], fn: (d: Doc) => T): Generator<void, T[]> {
  const out: T[] = [];
  let chars = 0;
  for (const d of docs) {
    out.push(fn(d));
    if ((chars += d.body.length + 50) < 200_000) continue;
    chars = 0;
    yield;
  }
  return out;
}

function matchSure(d: Doc, t: Term): Match | null {
  for (const [i, find] of t.sure.entries()) {
    const at = find(d.name)?.[0];
    if (at === undefined) continue;
    if (i) return { score: 0.8, fuzzy: false, at: -1 };
    const whole = d.name === t.word || d.name.replace(/\.[^.]+$/, '') === t.word;
    const edge = at === 0 ? 0.92 : /[\s\p{P}\p{S}]/u.test(d.name[at - 1]!) ? 0.86 : 0.8;
    return { score: whole ? 1 : edge + (0.05 * t.word.length) / d.name.length, fuzzy: false, at: -1 };
  }
  if (t.sure.some((find) => find(d.pathFolded))) return { score: 0.6, fuzzy: false, at: -1 };
  for (const [i, find] of t.sure.entries()) {
    const at = find(d.body)?.[0];
    if (at !== undefined) return { score: 0.5 - 0.04 * i, fuzzy: false, at };
  }
  return null;
}

function matchRough(d: Doc, t: Term): Match | null {
  const { word } = t;
  if (EXACT_ONLY.test(word)) return null;
  for (const find of roughOf(t)) {
    if (find(d.name)) return { score: 0.4, fuzzy: true, at: -1 };
    const at = find(d.body)?.[0];
    if (at !== undefined) return { score: 0.25, fuzzy: true, at };
  }
  const skipping = loose(d.name, word);
  if (skipping) return { score: 0.4 * skipping, fuzzy: true, at: -1 };
  // ETC と ETV のような 3 文字の略語は、名前の中の略語とだけ比べる
  if (/^[a-z]{3}$/.test(word)) {
    for (const [abbr] of d.name.matchAll(/[a-z]{3,4}/g)) if (abbr[0] === word[0] && near(abbr, word, 1) >= 0) return { score: 0.3, fuzzy: true, at: -1 };
    return null;
  }
  const typos = typosFor(word);
  if (!typos) return null;
  if (near(d.name, word, typos) >= 0) return { score: 0.35, fuzzy: true, at: -1 };
  if (near(d.pathFolded, word, typos) >= 0) return { score: 0.25, fuzzy: true, at: -1 };
  const at = near(d.body, word, typos);
  return at < 0 ? null : { score: 0.2, fuzzy: true, at };
}

/** 許す打ち間違いの数。短い語は、1 文字違えば別の語になる */
export const typosFor = (word: string): number => (word.length > 31 ? 0 : word.length >= 9 ? 2 : word.length >= 4 ? 1 : 0);

/** 文字が順番どおりに、飛び飛びで並んでいるか（例: 銀座 → 銀行口座）。戻り値は詰まり具合で、離れすぎなら 0 */
function loose(text: string, term: string): number {
  if (term.length < (/^[\x20-\x7e]+$/.test(term) ? 3 : 2)) return 0;
  let span = Infinity;
  for (let start = text.indexOf(term[0]!); start >= 0; start = text.indexOf(term[0]!, start + 1)) {
    let end = start;
    for (let i = 1; i < term.length && end >= 0; i++) end = text.indexOf(term[i]!, end + 1);
    if (end < 0) break;
    span = Math.min(span, end - start + 1);
  }
  const density = term.length / span;
  return density >= 1 / 3 ? density : 0;
}

/** 打ち間違い（抜け・余分・違う字・隣との入れ替わり）が typos 個までの場所。無ければ -1 */
export function near(text: string, term: string, typos: number): number {
  const n = term.length;
  // typos+1 個に分ければ、どれか 1 つはそのまま含まれる。そこだけを詳しく比べる
  for (let i = 0; i <= typos; i++) {
    const from = Math.floor((i * n) / (typos + 1));
    const piece = term.slice(from, Math.floor(((i + 1) * n) / (typos + 1)));
    if (i > 0) {
      // 分けた境目での入れ替わりは、両側の 2 つとも壊すので、先に見る
      const swapped = text.indexOf(term.slice(0, from - 1) + term[from]! + term[from - 1]! + term.slice(from + 1));
      if (swapped >= 0) return swapped;
    }
    let tries = 0;
    for (let at = text.indexOf(piece); at >= 0 && tries < 500; at = text.indexOf(piece, at + 1), tries++) {
      const start = Math.max(0, at - from);
      if (distanceWithin(text.slice(Math.max(0, start - typos), start + n + typos), term, typos)) return start;
    }
  }
  return -1;
}

/** window のどこかに、term との違いが max 個以内の部分があるか */
function distanceWithin(window: string, term: string, max: number): boolean {
  const w = window.length;
  let before: number[] = [];
  let row = new Array<number>(w + 1).fill(0);
  for (let i = 1; i <= term.length; i++) {
    const now = [i];
    let least = i;
    for (let j = 1; j <= w; j++) {
      let d = Math.min(row[j - 1]! + (term[i - 1] === window[j - 1] ? 0 : 1), row[j]! + 1, now[j - 1]! + 1);
      if (i > 1 && j > 1 && term[i - 1] === window[j - 2] && term[i - 2] === window[j - 1]) d = Math.min(d, before[j - 2]! + 1);
      now.push(d);
      if (d < least) least = d;
    }
    if (least > max) return false;
    before = row;
    row = now;
  }
  return Math.min(...row) <= max;
}

// ---- 当たった所の強調 ----

/** 画面に出す短い文の、当たった所を返す。画面に出す分だけ計算するため、関数で渡す */
function marker(terms: Term[]): (text: string) => Range[] {
  const finds = terms.flatMap((t) => [t, ...clues(t.word).map(toTerm)]).map((t) => (): Find[] => [...t.sure, ...roughOf(t), nearFind(t.word)]);
  return (text) => {
    const folded = fold(text);
    const out: Range[] = [];
    for (const list of finds)
      for (const find of list()) {
        const r = find(folded);
        if (!r) continue;
        out.push([unfold(text, r[0]), unfold(text, r[1])]);
        break;
      }
    // 重なりと隣り合わせを、1 つにまとめる
    const joined: Range[] = [];
    for (const [from, to] of out.filter(([a, b]) => a < b).sort((a, b) => a[0] - b[0])) {
      const last = joined[joined.length - 1];
      if (last && from <= last[1]) last[1] = Math.max(last[1], to);
      else joined.push([from, to]);
    }
    return joined;
  };
}
const nearFind = (word: string): Find => (text) => {
  if (EXACT_ONLY.test(word) || !typosFor(word)) return null;
  const at = near(text, word, typosFor(word));
  return at < 0 ? null : [at, Math.min(text.length, at + word.length)];
};

/** 整えた文での位置を、元の文での位置に直す */
export function unfold(text: string, at: number, by = fold): number {
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (by(text.slice(0, mid)).length <= at) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// ---- 抜粋とタグ ----

function lineAt(text: string, at: number): [number, number] {
  const end = text.indexOf('\n', at);
  return [text.lastIndexOf('\n', at - 1) + 1, end < 0 ? text.length : end];
}
function countIn(body: string, at: number, terms: string[]): number {
  const line = body.slice(...lineAt(body, at));
  return terms.filter((t) => line.includes(t)).length;
}

function excerpt(doc: Doc, at: number): string {
  // fold() は行の数を変えないので、何行目かで元の文に戻れる
  const [start] = lineAt(doc.body, at);
  let lineNo = 0;
  for (let i = doc.body.indexOf('\n'); i >= 0 && i < start; i = doc.body.indexOf('\n', i + 1)) lineNo++;
  const lines = doc.raw.split('\n', lineNo + 1);
  const line = (lines[lineNo] ?? '').trimEnd();
  if (secretLines(lines)[lineNo]) {
    const label = /^(.*?)[:：]/.exec(line.replace(CONTAINER, ''))?.[1]?.trim();
    return label ? `${label}: ••••••` : '（秘密欄の中）';
  }
  // 極端に長い行は、ずれを許して速さを取る
  const lo = line.length > 20_000 ? Math.min(at - start, line.length) : unfold(line, at - start);
  const from = Math.max(0, lo - 12);
  return (from ? '…' : '') + line.slice(from, lo + 100).trim();
}

/** 引用と箇条書きの記号。この中にも囲みを書ける */
export const CONTAINER = /^(?:\s|>|[-*+]\s|\d{1,9}[.)]\s)*/;

/** ```secret の中の 1 行の、値だけを伏せる。囲みの印と空の行は、そのまま */
export const coverLine = (line: string): string =>
  !line.trim() || /^[\s>]*(?:`{3,}|~{3,})/.test(line) ? line : `${/^[^:：]*[:：]\s*/.exec(line)?.[0] ?? CONTAINER.exec(line)?.[0] ?? ''}••••••`;
/** それぞれの行が、```secret の中かどうか */
export const secretLines = (lines: string[]): boolean[] => scanFences(lines).inside;
/** 本文の終わりまで閉じていない囲みを、閉じる 1 行。無ければ null */
export const closingFence = (lines: string[]): string | null => scanFences(lines).close;
function scanFences(lines: string[]): { inside: boolean[]; close: string | null } {
  let fence: string | null = null;
  let secret = false;
  let lead = '';
  const inside = lines.map((line) => {
    const inside = fence !== null && secret;
    const m = /^(`{3,}|~{3,})\s*(\S*)/.exec(line.replace(CONTAINER, ''));
    if (m && fence === null) {
      fence = m[1]!;
      secret = m[2]!.toLowerCase() === 'secret';
      // 箇条書きの印は、続きの行では空白にする
      lead = (CONTAINER.exec(line)?.[0] ?? '').replace(/[^\s>]/g, ' ');
    } else if (m && fence !== null && m[1]![0] === fence[0] && m[1]!.length >= fence.length && !m[2]) fence = null;
    return inside;
  });
  return { inside, close: fence === null ? null : lead + fence };
}

/** 本文の #タグ と、先頭の設定欄の tags。囲みの中は見ない */
function tagsIn(text: string): string[] {
  if (!text.includes('#') && !text.startsWith('---')) return [];
  const out = new Set<string>();
  let body = text;
  const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (front) {
    body = text.slice(front[0].length);
    const m = /^tags?:[ \t]*(.*(?:\r?\n[ \t]*-[ \t]+.*)*)/m.exec(front[1]!);
    for (const t of (m?.[1] ?? '').split(/[\s,[\]"']+/)) if (t && t !== '-') out.add(t.replace(/^#/, ''));
  }
  body = body.replace(/^(?:\s|>|[-*+]\s)*(`{3,}|~{3,})[\s\S]*?(?:^(?:\s|>)*\1.*$|$(?![\s\S]))/gm, '').replace(/`[^`\n]*`/g, '');
  for (let at = body.indexOf('#'); at >= 0; at = body.indexOf('#', at + 1)) {
    const name = tagAt(body, at);
    if (name) out.add(name);
  }
  return [...out];
}
/** text の at の「#」から始まるタグの名前。番号だけの物と、語の途中の # は数えない */
export function tagAt(text: string, at: number): string | null {
  if (at > 0 && !/[\s(（「、。]/.test(text[at - 1]!)) return null;
  const name = /^[\p{L}\p{N}_/-]+/u.exec(text.slice(at + 1, at + 101))?.[0];
  return name && !/^\d+$/.test(name) ? name : null;
}
