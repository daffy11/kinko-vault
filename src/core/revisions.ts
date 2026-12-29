// 版と分岐の計算。暗号にも保管場所にも依存しない。
import { KinkoError, decodeText, isId } from './crypto.ts';

export type VersionVector = Record<string, number>;

export interface Segment {
  id: string;
  size: number;
}
export interface Content {
  mime: string;
  size: number;
  sha256: string;
  segments: Segment[];
}
export interface Revision {
  rev_id: string;
  item_id: string;
  kind: 'file' | 'folder';
  name: string;
  parent_id: string | null;
  deleted: boolean;
  created_at: number;
  modified_at: number;
  device_id: string;
  vv: VersionVector;
  parents: string[];
  content: Content | null;
}

/** a が b の全部を含むか */
export function covers(a: VersionVector, b: VersionVector): boolean {
  return Object.entries(b).every(([d, n]) => (a[d] ?? 0) >= n);
}
export function mergeVv(vs: VersionVector[]): VersionVector {
  const out: VersionVector = {};
  for (const v of vs) for (const [d, n] of Object.entries(v)) out[d] = Math.max(out[d] ?? 0, n);
  return out;
}
export const supersedes = (a: Revision, b: Revision): boolean => covers(a.vv, b.vv) && !covers(b.vv, a.vv);

/** どの版にも置き換えられていない版。先端は少ないので、残っている先端とだけ比べる */
export function headsOf(revs: Revision[]): Revision[] {
  let heads: Revision[] = [];
  for (const r of revs) {
    if (heads.some((h) => supersedes(h, r))) continue;
    heads = heads.filter((h) => !supersedes(r, h));
    heads.push(r);
  }
  return heads;
}

const sameState = (a: Revision, b: Revision): boolean =>
  a.name === b.name && a.parent_id === b.parent_id && a.deleted === b.deleted && a.content?.sha256 === b.content?.sha256;

/** 中身の違う先端だけにまとめる。2 つ以上なら分岐。 */
export function distinctHeads(heads: Revision[]): Revision[] {
  const out: Revision[] = [];
  for (const h of [...heads].sort(preferred)) if (!out.some((o) => sameState(o, h))) out.push(h);
  return out;
}
/** 代表を選ぶ順番（先頭が代表） */
export function preferred(a: Revision, b: Revision): number {
  return Number(a.deleted) - Number(b.deleted) || b.modified_at - a.modified_at || (a.rev_id < b.rev_id ? 1 : -1);
}

const DEVICE = /^[0-9a-f]{16}$/;
const isInt = (v: unknown, min: number): v is number => Number.isSafeInteger(v) && (v as number) >= min;

export function parseRevision(payload: Uint8Array, revId: string): Revision {
  const fail = (): never => {
    throw new KinkoError('corrupt', '版ファイルの中身が、仕様に合っていません。');
  };
  let r: Revision;
  try {
    r = JSON.parse(decodeText(payload)) as Revision;
  } catch {
    return fail();
  }
  if (!r || typeof r !== 'object' || r.rev_id !== revId || !isId(r.item_id)) fail();
  if (r.kind !== 'file' && r.kind !== 'folder') fail();
  if (typeof r.name !== 'string' || !r.name || r.name.length > 255 || typeof r.deleted !== 'boolean') fail();
  if (r.parent_id !== null && !isId(r.parent_id)) fail();
  if (!isInt(r.created_at, 0) || !isInt(r.modified_at, 0) || !DEVICE.test(r.device_id)) fail();
  if (!r.vv || typeof r.vv !== 'object' || !Object.entries(r.vv).every(([d, n]) => DEVICE.test(d) && isInt(n, 1))) fail();
  if (!isInt(r.vv[r.device_id], 1) || !Array.isArray(r.parents) || !r.parents.every(isId)) fail();
  const c = r.content;
  if ((c === null) !== (r.kind === 'folder' || r.deleted)) fail();
  if (c) {
    if (typeof c.mime !== 'string' || !isInt(c.size, 0) || !/^[0-9a-f]{64}$/.test(c.sha256) || !Array.isArray(c.segments)) fail();
    if (!c.segments.every((s) => s && isId(s.id) && isInt(s.size, 1))) fail();
    if (c.segments.reduce((n, s) => n + s.size, 0) !== c.size) fail();
  }
  return r;
}

export function checkName(name: string): string {
  const n = name.normalize('NFC').trim();
  if (!n) throw new KinkoError('invalid', '名前を入力してください。');
  if (n.length > 255) throw new KinkoError('invalid', '名前は 255 文字までです。');
  if (/[\u0000-\u001f\u007f/\\]/.test(n)) throw new KinkoError('invalid', '名前に / \\ と制御文字は使えません。');
  return n;
}

// ---- 行単位の 3 者比較 ----

/** 最長共通部分列で、a と b の対応する行の組を返す。 */
function matchLines(a: string[], b: string[]): [number, number][] {
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length;
  let eb = b.length;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) {
    ea--;
    eb--;
  }
  const n = ea - s;
  const m = eb - s;
  const pairs: [number, number][] = [];
  for (let i = 0; i < s; i++) pairs.push([i, i]);
  if (n * m <= 25_000_000) {
    const w = m + 1;
    const t = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        t[i * w + j] = a[s + i] === b[s + j] ? t[(i + 1) * w + j + 1]! + 1 : Math.max(t[(i + 1) * w + j]!, t[i * w + j + 1]!);
    for (let i = 0, j = 0; i < n && j < m; ) {
      if (a[s + i] === b[s + j]) pairs.push([s + i++, s + j++]);
      else if (t[(i + 1) * w + j]! >= t[i * w + j + 1]!) i++;
      else j++;
    }
  }
  for (let i = 0; ea + i < a.length; i++) pairs.push([ea + i, eb + i]);
  return pairs;
}

/** 元の文と 2 つの変更を統合する。重なった変更は目印で囲み、clean = false。 */
export function merge3(base: string, left: string, right: string, labels: [string, string]): { text: string; clean: boolean } {
  if (left === right) return { text: left, clean: true };
  const [o, a, b] = [base, left, right].map((s) => s.split('\n')) as [string[], string[], string[]];
  const inA = new Map(matchLines(o, a));
  const inB = new Map(matchLines(o, b));
  const out: string[] = [];
  let clean = true;
  let [po, pa, pb] = [0, 0, 0];
  const flush = (eo: number, ea: number, eb: number): void => {
    const so = o.slice(po, eo).join('\n');
    const la = a.slice(pa, ea);
    const lb = b.slice(pb, eb);
    const [sa, sb] = [la.join('\n'), lb.join('\n')];
    const [ca, cb] = [sa !== so || la.length !== eo - po, sb !== so || lb.length !== eo - po];
    if (!cb || (sa === sb && la.length === lb.length)) out.push(...la);
    else if (!ca) out.push(...lb);
    else {
      clean = false;
      out.push(`<<<<<<< ${labels[0]}`, ...la, '=======', ...lb, `>>>>>>> ${labels[1]}`);
    }
  };
  for (let i = 0; i < o.length; i++) {
    const ia = inA.get(i);
    const ib = inB.get(i);
    if (ia === undefined || ib === undefined) continue;
    flush(i, ia, ib);
    out.push(o[i]!);
    [po, pa, pb] = [i + 1, ia + 1, ib + 1];
  }
  flush(o.length, a.length, b.length);
  return { text: out.join('\n'), clean };
}
