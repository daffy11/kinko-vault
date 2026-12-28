// 新しいパスワードの検査と、作り方。
import { randomBytes } from './crypto.ts';

export const MIN_PASSWORD = 12;

const COMMON = ['password', 'passwort', 'qwerty', 'asdfgh', 'zxcvbn', 'iloveyou', 'letmein', 'welcome', 'admin', 'dragon', 'monkey', 'kinko', 'obsidian', 'ぱすわーど'];

/** 使えない時は、その理由。使える時は null */
export function weakness(password: string): string | null {
  const text = password.normalize('NFKC');
  const chars = [...text.toLowerCase()];
  if (chars.length < MIN_PASSWORD) return `パスワードは ${MIN_PASSWORD} 文字以上にしてください。`;
  let rest = chars.join('').replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
  for (const word of COMMON) {
    // passw0rd のような置き換えも、同じ語とみなす
    const plain = (): number => rest.replace(/[013457@$!]/g, (c) => 'oieastasi'['013457@$!'.indexOf(c)]!).indexOf(word);
    for (let at = plain(); at >= 0; at = plain()) rest = rest.slice(0, at) + rest.slice(at + word.length);
  }
  // 同じ文字の続き・連番・短い繰り返しは、何文字あっても 1 つ分の強さしか無い
  let steps = 0;
  const left = [...rest];
  for (let i = 1; i < left.length; i++) {
    const d = left[i]!.codePointAt(0)! - left[i - 1]!.codePointAt(0)!;
    if (Math.abs(d) > 1) steps++;
  }
  const repeated = /^(.{1,8}?)\1+.{0,7}$/su.test(rest) ? (/^(.{1,8}?)\1+/su.exec(rest)![1]!.length) : Infinity;
  if (new Set(left).size < 6 || steps < 6 || repeated < 8) return '推測されやすいパスワードです。同じ文字の繰り返し・連番・よく使われる語を避けてください。';
  return null;
}

/**
 * 小文字だけの、読み上げられるパスワード（例: kubote-misara-…）。
 * 1 音は 70 通り。12 音で約 73 ビットになり、無作為に選んだ単語 6 つ（約 77 ビット）に近い。
 */
export function suggestPassword(): string {
  const consonants = 'bdghjkmnprstwz';
  const vowels = 'aeiou';
  const sounds: string[] = [];
  while (sounds.length < 12) {
    for (const b of randomBytes(32)) if (b < 210 && sounds.length < 12) sounds.push(consonants[Math.floor((b % 70) / 5)]! + vowels[(b % 70) % 5]!);
  }
  return [0, 3, 6, 9].map((i) => sounds.slice(i, i + 3).join('')).join('-');
}

// ---- ノートに書く、ほかのサービスのパスワード ----

export type PasswordKind = 'symbols' | 'alnum' | 'spoken' | 'digits';
// 見間違えやすい I l 1 O 0 は使わない
const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER = 'abcdefghijkmnopqrstuvwxyz';
const DIGIT = '23456789';
/** 使えないサービスが少ない記号だけ */
const MARK = '!#$%&*+-=?@_';
const SOUND = 'bdghjkmnprstwz';
const SETS: Record<PasswordKind, string[]> = { symbols: [UPPER, LOWER, DIGIT, MARK], alnum: [UPPER, LOWER, DIGIT], spoken: [SOUND, 'aeiou'], digits: ['0123456789'] };

/** 0 以上 n 未満の、偏りの無い乱数 */
function below(n: number): number {
  for (;;) for (const b of randomBytes(16)) if (b < 256 - (256 % n)) return b % n;
}
const pick = (from: string): string => from[below(from.length)]!;

/** 無作為に作る。記号・英数字では、どの種類の字も 1 つは入れる */
export function makePassword(kind: PasswordKind, length: number): string {
  const sets = SETS[kind];
  // 6 音ごとに - で区切る。どの長さで切っても、終わりが - にならないようにする
  if (kind === 'spoken') {
    let out = '';
    for (let n = 0; out.length < length; n++) out += n && n % 6 === 0 && out.length < length - 1 ? `-${pick(sets[n % 2]!)}` : pick(sets[n % 2]!);
    return out.slice(0, length);
  }
  const all = sets.join('');
  for (;;) {
    const out = Array.from({ length }, () => pick(all)).join('');
    if (length < sets.length || sets.every((s) => [...out].some((c) => s.includes(c)))) return out;
  }
}
/** 総当たりにかかる手間（ビット） */
export function passwordBits(kind: PasswordKind, length: number): number {
  if (kind !== 'spoken') return Math.floor(length * Math.log2(SETS[kind].join('').length));
  let bits = 0;
  // makePassword と同じ数え方で、- の分を除く
  for (let n = 0, at = 0; at < length; n++) {
    at += n && n % 6 === 0 && at < length - 1 ? 2 : 1;
    bits += Math.log2(SETS.spoken[n % 2]!.length);
  }
  return Math.floor(bits);
}
