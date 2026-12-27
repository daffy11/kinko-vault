// 金庫の中の検索。解除している間だけ、メモリの中で動く。
// 平文の索引なので、ここからファイル・localStorage・Obsidian の検索へは何も渡さない。ロックで drop() する。
import type { Id, ItemInfo, SearchHit } from './api.ts';

/** 全角と半角、大文字と小文字、ひらがなとカタカナの違いを無くす。行の数は変わらない。 */
export function fold(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
}

/** 空白（全角も）で区切った語。全部の語を含む項目だけが当たる。 */
export function parseQuery(query: string): string[] {
  return [...new Set(fold(query).split(/\s+/).filter(Boolean))];
}

interface Doc {
  item: ItemInfo;
  name: string;
  path: string;
  pathFolded: string;
  /** 本文を読んだ版。まだなら null */
  bodyRev: Id | null;
  raw: string;
  body: string;
}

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
  }

  /** 全部の語に当たる項目を、近い順に返す。打ち間違いを補って当たった物（fuzzy）は後ろに置く。 */
  find(terms: string[]): SearchHit[] {
    if (!terms.length) return [];
    const phrase = terms.length > 1 ? terms.join(' ') : null;
    const found: { doc: Doc; score: number; fuzzy: boolean; at: number }[] = [];
    next: for (const doc of this.docs.values()) {
      let score = 0;
      let fuzzy = false;
      let at = -1;
      for (const term of terms) {
        const m = match(doc, term);
        if (!m) continue next;
        score += m.score;
        fuzzy ||= m.fuzzy;
        // 抜粋は、語を最も多く含む行にする
        if (m.at >= 0 && (at < 0 || (!m.fuzzy && countIn(doc.body, m.at, terms) > countIn(doc.body, at, terms)))) at = m.at;
      }
      score /= terms.length;
      if (phrase && (doc.name.includes(phrase) || doc.body.includes(phrase))) score += 0.1;
      found.push({ doc, score, fuzzy, at });
    }
    found.sort((a, b) => Number(a.fuzzy) - Number(b.fuzzy) || b.score - a.score || b.doc.item.modifiedAt - a.doc.item.modifiedAt);
    return found.map(({ doc, fuzzy, at }) => ({ itemId: doc.item.id, path: doc.path, excerpt: at < 0 ? null : excerpt(doc, at), fuzzy }));
  }

  /** 全部を捨てる。以後は何も受け取らない。 */
  drop(): void {
    this.closed = true;
    this.source = null;
    for (const d of this.docs.values()) d.raw = d.body = d.name = d.path = d.pathFolded = '';
    this.docs.clear();
  }
}

// ---- 当たり方と点数 ----

interface Match {
  score: number;
  fuzzy: boolean;
  /** 本文の中の位置。名前・フォルダーで当たったら -1 */
  at: number;
}

function match(doc: Doc, term: string): Match | null {
  const inName = doc.name.indexOf(term);
  if (inName >= 0) {
    const whole = doc.name === term || doc.name.replace(/\.[^.]+$/, '') === term;
    const edge = inName === 0 ? 0.92 : /[\s\p{P}\p{S}]/u.test(doc.name[inName - 1]!) ? 0.86 : 0.8;
    return { score: whole ? 1 : edge + (0.05 * term.length) / doc.name.length, fuzzy: false, at: -1 };
  }
  if (doc.pathFolded.includes(term)) return { score: 0.6, fuzzy: false, at: -1 };
  const inBody = doc.body.indexOf(term);
  if (inBody >= 0) return { score: 0.5, fuzzy: false, at: inBody };

  // 数字や記号だけの語は、1 文字違えば別の物なので、そのままの一致だけにする
  if (/^[\d\p{P}\p{S}]+$/u.test(term)) return null;
  const nameLoose = loose(doc.name, term);
  if (nameLoose) return { score: 0.4 * nameLoose, fuzzy: true, at: -1 };
  const typos = term.length > 31 ? 0 : term.length >= 9 ? 2 : term.length >= 4 ? 1 : 0;
  if (!typos) return null;
  if (near(doc.name, term, typos) >= 0) return { score: 0.35, fuzzy: true, at: -1 };
  if (near(doc.pathFolded, term, typos) >= 0) return { score: 0.25, fuzzy: true, at: -1 };
  const at = near(doc.body, term, typos);
  return at < 0 ? null : { score: 0.2, fuzzy: true, at };
}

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
function near(text: string, term: string, typos: number): number {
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

// ---- 抜粋 ----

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
  if (inSecretBlock(lines, lineNo)) {
    const label = /^(.*?)[:：]/.exec(line)?.[1]?.trim();
    return label ? `${label}: ••••••` : '（秘密欄の中）';
  }
  // 整えた文での位置を、元の文での位置に直す（極端に長い行は、ずれを許して速さを取る）
  let lo = line.length > 20_000 ? Math.min(at - start, line.length) : 0;
  let hi = line.length > 20_000 ? lo : line.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (fold(line.slice(0, mid)).length <= at - start) lo = mid;
    else hi = mid - 1;
  }
  const from = Math.max(0, lo - 12);
  return (from ? '…' : '') + line.slice(from, lo + 100).trim();
}

/** ```secret の中の行は、一覧に値を出さない */
function inSecretBlock(lines: string[], lineNo: number): boolean {
  let fence: string | null = null;
  let secret = false;
  for (let i = 0; i < lineNo; i++) {
    const m = /^ {0,3}(`{3,}|~{3,})\s*(\S*)/.exec(lines[i]!);
    if (!m) continue;
    if (fence === null) {
      fence = m[1]!;
      secret = m[2]!.toLowerCase() === 'secret';
    } else if (m[1]![0] === fence[0] && m[1]!.length >= fence.length && !m[2]) fence = null;
  }
  return fence !== null && secret;
}
