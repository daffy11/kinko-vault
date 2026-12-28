// 本文の ```secret の欄の、行の読み方。カード・点検・作ったパスワードの入れ先で、同じ決まりを使う。
import { closingFence, CONTAINER, secretLines } from './search.ts';
import { weakness } from './password.ts';

export interface SecretRow {
  /** 本文の何行目か */
  line: number;
  label: string;
  value: string;
}
/** 「項目名: 値」の 1 行。項目名が無ければ、全部を値とみなす */
export function splitRow(text: string): { label: string; value: string } {
  const colon = text.search(/[:：]/);
  // https:// だけの行を、https という項目と間違えない
  return colon > 0 && !/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? { label: text.slice(0, colon).trim(), value: text.slice(colon + 1).trim() } : { label: '', value: text };
}
export function secretRows(text: string): SecretRow[] {
  const lines = text.split('\n');
  const inside = secretLines(lines);
  return lines.flatMap((l, line) => {
    const body = l.replace(CONTAINER, '').trim();
    return inside[line] && body && !/^(?:`{3,}|~{3,})/.test(body) ? [{ line, ...splitRow(body) }] : [];
  });
}
export const isPasswordLabel = (label: string): boolean => /パスワード|パスフレーズ|password|passphrase|^(?:pass|pw|pwd)$/i.test(label.normalize('NFKC'));

export interface Finding<T> {
  note: T;
  label: string;
}
export interface Audit<T> {
  checked: number;
  /** 同じ値を使っている物を、ひとまとまりにする */
  reused: Finding<T>[][];
  weak: (Finding<T> & { why: string })[];
}
/** パスワードの使い回しと、弱い物を探す。値は、結果に入れない */
export function auditPasswords<T>(notes: { note: T; text: string }[]): Audit<T> {
  const same = new Map<string, Finding<T>[]>();
  const weak: Audit<T>['weak'] = [];
  let checked = 0;
  for (const { note, text } of notes)
    for (const { label, value } of secretRows(text)) {
      if (!value || !isPasswordLabel(label)) continue;
      checked++;
      const found = { note, label };
      const list = same.get(value);
      if (list) list.push(found);
      else same.set(value, [found]);
      const why = weakness(value);
      if (why) weak.push({ ...found, why: [...value].length < 12 ? '12 文字未満' : '推測されやすい' });
    }
  return { checked, reused: [...same.values()].filter((l) => l.length > 1), weak };
}

/** 作ったパスワードを入れる所。空の欄があれば埋め、無ければ行か欄を足す。今ある値は書き換えない */
export function placePassword(text: string, cursor: number, value: string): { from: number; to: number; insert: string } {
  const lines = text.split('\n');
  const starts: number[] = [];
  lines.reduce((at, l) => (starts.push(at), at + l.length + 1), 0);
  const inside = secretLines(lines);
  const here = starts.findLastIndex((at) => at <= cursor);
  // カーソルのある欄（始まりと終わりの囲みの行も含む）の、行の範囲
  const isFence = (n: number): boolean => /^(?:`{3,}|~{3,})/.test((lines[n] ?? '').replace(CONTAINER, ''));
  const block = (n: number): [number, number] | null => {
    if (!inside[n]) return inside[n + 1] && isFence(n) ? block(n + 1) : null;
    let [a, b] = [n, n];
    while (inside[a - 1]) a--;
    while (inside[b + 1]) b++;
    return [a, b];
  };
  const now = here >= 0 ? block(here) : null;
  const empty = secretRows(text).filter((r) => !r.value && isPasswordLabel(r.label));
  const target = now ? empty.find((r) => r.line >= now[0] && r.line <= now[1]) : empty[0];
  if (target) {
    const line = lines[target.line]!;
    const label = /^[^:：]*[:：]/.exec(line)![0];
    const from = starts[target.line]! + label.length;
    return { from, to: starts[target.line]! + line.length, insert: ` ${value}` };
  }
  if (now) {
    // 囲みの終わりの行の、すぐ上に足す
    const last = isFence(now[1]) && now[1] > now[0] ? now[1] - 1 : now[1];
    const only = isFence(last);
    const at = only ? starts[last]! : starts[last]! + lines[last]!.length;
    const lead = CONTAINER.exec(lines[last]!)?.[0] ?? '';
    return { from: at, to: at, insert: only ? `${lead}パスワード: ${value}\n` : `\n${lead}パスワード: ${value}` };
  }
  // 閉じ忘れた囲みがあると、末尾に足した欄もその中身になり、伏せられない。先に閉じる
  const close = closingFence(lines);
  const gap = close !== null ? `${text.endsWith('\n') ? '' : '\n'}${close}\n\n` : !text || text.endsWith('\n\n') ? '' : text.endsWith('\n') ? '\n' : '\n\n';
  return { from: text.length, to: text.length, insert: `${gap}\`\`\`secret\nID: \nパスワード: ${value}\n\`\`\`\n` };
}
