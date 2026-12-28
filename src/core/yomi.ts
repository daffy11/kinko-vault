// ひらがなで打った語を、漢字で書かれた所にも当てる（けいやく → 契約）。表は yomi-data.ts（tools/make-yomi.mjs が作る）。
import type { Range } from './api.ts';
import { KUN, ON } from './yomi-data.ts';

const VOICED = 'がぎぐげござじずぜぞだぢづでどばびぶべぼぱぴぷぺぽ';
const PLAIN = 'かきくけこさしすせそたちつてとはひふへほはひふへほ';
/** 濁点と半濁点を取る。文字の数は変わらない */
export const unvoice = (s: string): string => s.replace(/[が-ぽ]/g, (c) => PLAIN[VOICED.indexOf(c)] ?? c);

type Table = Map<string, string>;
interface Tables {
  /** 読み → その読みを持つ漢字 */
  full: Table;
  /** 送り仮名を除いた読み（申す の もう） → 漢字 */
  stem: Table;
}
const make = (): Tables => ({ full: new Map(), stem: new Map() });

/** 表は、最初に使う時に 1 度だけ作る */
let ready: { exact: Tables; plain: Tables; on: Map<string, string[]> } | null = null;
function tables() {
  if (ready) return ready;
  const exact = make();
  const plain = make();
  const on = new Map<string, string[]>();
  const put = (t: Table, reading: string, kanji: string): void => void t.set(reading, (t.get(reading) ?? '') + kanji);
  const both = (kind: 'full' | 'stem', reading: string, kanji: string): void => {
    put(exact[kind], reading, kanji);
    put(plain[kind], unvoice(reading), kanji);
  };
  const rows = (data: string): [string, string][] => data.split('|').map((e) => /^([ぁ-んー]+)(.+)$/u.exec(e)!.slice(1) as [string, string]);
  for (const [reading, kanji] of rows(ON)) {
    both('full', reading, kanji);
    // 学校（がく＋こう → がっこう）
    if (reading.length > 1 && /[つくちき]$/.test(reading)) put(exact.full, `${reading.slice(0, -1)}っ`, kanji);
    for (const c of kanji) on.set(c, [...(on.get(c) ?? []), reading]);
  }
  for (const [reading, kanji] of rows(KUN)) {
    both('full', reading, kanji);
    if (reading.length > 1 && /[うくすつぬふむるぐぶい]$/.test(reading)) both('stem', reading.slice(0, -1), kanji);
    if (reading.length > 2 && reading.endsWith('る')) both('stem', reading.slice(0, -2), kanji);
  }
  return (ready = { exact, plain, on });
}

/** 漢字だけの語の、音読みの組み合わせ。変換ミス（保健証 → 保険証）を探すのに使う */
export function readingsOf(word: string): string[] {
  const chars = [...word];
  if (chars.length < 2 || !chars.every((c) => /[々一-鿿]/.test(c))) return [];
  let out = [''];
  for (const c of chars) {
    const on = tables().on.get(c);
    if (!on) return [];
    out = out.flatMap((r) => on.map((x) => r + x)).slice(0, 24);
  }
  return out.filter((r) => r.length >= 3);
}

export interface YomiPattern {
  find(text: string): Range | null;
}
interface Step {
  length: number;
  kanji: Set<string>;
  stem: boolean;
}

/** lax にすると、濁点の違いも許す。読みに当たる漢字が 1 つも無ければ null */
export function yomiPattern(reading: string, lax: boolean): YomiPattern | null {
  const r = lax ? unvoice(reading) : reading;
  const { full, stem } = tables()[lax ? 'plain' : 'exact'];
  const steps: Step[][] = [];
  for (let i = 0; i < r.length; i++) {
    const at: Step[] = [];
    for (let length = Math.min(6, r.length - i); length >= 1; length--) {
      const s = r.slice(i, i + length);
      // 2 つ目より後の漢字は、頭が濁ることがある（手紙 = て＋かみ → てがみ）
      const plain = i ? unvoice(s[0]!) + s.slice(1) : s;
      const look = (t: Table): string => (t.get(s) ?? '') + (plain === s ? '' : (t.get(plain) ?? ''));
      for (const [t, isStem] of [[full, false], [stem, true]] as const) {
        const kanji = look(t);
        if (kanji) at.push({ length, kanji: new Set(kanji), stem: isStem });
      }
    }
    steps.push(at);
  }
  const heads = new Set(steps[0]?.flatMap((s) => [...s.kanji]));
  if (!heads.size) return null;
  const voiced = lax ? [...VOICED].filter((_, i) => PLAIN[i] === r[0]).join('') : '';
  const first = new RegExp(`[${r[0]}${voiced}${[...heads].join('')}]`, 'gu');

  /** text の p から先が、読みの i から先に当たるか。当たれば終わりの位置 */
  const walk = (text: string, p: number, i: number, kanji: number, skipped: boolean): number => {
    if (i === r.length) return kanji ? p : -1;
    const c = text[p];
    if (c === undefined) return -1;
    if (c === r[i] || (lax && unvoice(c) === r[i])) {
      const end = walk(text, p + 1, i + 1, kanji, skipped);
      if (end >= 0) return end;
    }
    for (const s of steps[i]!) {
      if (!s.kanji.has(c)) continue;
      const end = walk(text, p + 1, i + s.length, kanji + 1, skipped);
      if (end >= 0) return end;
      // 送り仮名を省いた書き方（もうしこみ と 申込）
      const next = text[p + 1];
      if (!s.stem || skipped || i + s.length >= r.length || (next && next >= 'ぁ' && next <= 'ん')) continue;
      const shorter = walk(text, p + 1, i + s.length + 1, kanji + 1, true);
      if (shorter >= 0) return shorter;
    }
    return -1;
  };
  return {
    find(text) {
      first.lastIndex = 0;
      for (let m = first.exec(text); m; m = first.exec(text)) {
        const end = walk(text, m.index, 0, 0, false);
        if (end >= 0) return [m.index, end];
      }
      return null;
    },
  };
}
