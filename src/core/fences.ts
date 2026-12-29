// 囲み（``` と ~~~）の読み方。閲覧の画面と同じ markdown-it に読ませ、編集・検索・点検・統合も、その結果を使う。
// 読み方が 2 つあると、片方で伏せた値が、もう片方で見えてしまう。
import MarkdownIt from 'markdown-it';

export interface Fence {
  /** 始まりの印の行と、囲みの最後の行（閉じてあれば、終わりの印の行）。0 から数える */
  first: number;
  last: number;
  closed: boolean;
  /** 引用か箇条書きの中 */
  nested: boolean;
  mark: string;
  secret: boolean;
  /** 囲みの中の文。引用の記号と、囲みの字下げは除いてある */
  body: string;
}

/** 引用と箇条書きの記号。この中にも囲みを書ける */
export const CONTAINER = /^(?:\s|>|[-*+]\s|\d{1,9}[.)]\s)*/;

const md = new MarkdownIt({ html: false });
// 囲みの場所だけが要る。文の中の飾りは読まない
md.core.ruler.enableOnly(['normalize', 'block']);

const ANY = /`{3}|~{3}/;
const CLOSE = /^[\s>]*(?:`{3,}|~{3,})\s*$/;
const SECRET = /^(`{3,}|~{3,})\s*secret(?=[\s`]|$)(.*)$/i;

function parse(lines: string[]): Fence[] {
  return md.parse(lines.join('\n'), {}).flatMap((t) => {
    if (t.type !== 'fence' || !t.map) return [];
    const [first, end] = t.map;
    const rows = t.content ? t.content.split('\n').length - (t.content.endsWith('\n') ? 1 : 0) : 0;
    const closed = end - first - 1 > rows && CLOSE.test(lines[end - 1]!);
    // 閉じずに終わる本文の、最後の空の行も中に入れる。そこから書き足せるため
    const tail = !closed && end === lines.length - 1 && !lines[end];
    const lang = md.utils.unescapeAll(t.info).trim().split(/\s+/)[0]!;
    return [{ first, last: tail ? end : end - 1, closed, nested: t.level > 0, mark: t.markup, secret: lang.toLowerCase() === 'secret', body: t.content }];
  });
}

/**
 * 本文の囲みを、上から順に返す。
 * 深い字下げや全角の空白のせいで囲みと読まれない ```secret は、欄のつもりで書いた物とみなし、印の行だけをそろえて読む。
 * text は、そろえた後の文。行の数は変わらない。閲覧の画面は、これを描く。
 */
export function readFences(text: string): { text: string; fences: Fence[] } {
  if (!ANY.test(text)) return { text, fences: [] };
  const lines = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => (CLOSE.test(l) ? l.trimEnd() : l));
  let fences = parse(lines);
  if (/secret/i.test(text)) {
    for (let i = 0, n = 0; i < lines.length; i++) {
      while (n < fences.length && fences[n]!.last < i) n++;
      if (n < fences.length && fences[n]!.first <= i) {
        i = fences[n]!.last;
        continue;
      }
      const lead = CONTAINER.exec(lines[i]!)![0];
      const m = SECRET.exec(lines[i]!.slice(lead.length));
      // ```secret``` のように 1 行の中で閉じている物は、文の中のコード
      if (!m || m[2]!.includes(m[1]!)) continue;
      const quote = lead.replace(/[^>]/g, '');
      const mark = m[1]!;
      lines[i] = `${quote}${mark}secret`;
      const end = new RegExp(`^${quote ? '[\\s>]*' : '\\s*'}\\${mark[0]!}{${mark.length},}$`);
      for (let j = i + 1; j < lines.length && (!quote || /^\s*>/.test(lines[j]!)); j++) {
        if (!end.test(lines[j]!)) continue;
        lines[j] = quote + mark;
        break;
      }
      fences = parse(lines);
      while (n < fences.length && fences[n]!.last < i) n++;
      if (n < fences.length && fences[n]!.first <= i) i = fences[n]!.last;
    }
  }
  return { text: lines.join('\n'), fences };
}

/** ```secret の欄だけ */
export const secretFences = (text: string): Fence[] => (/secret/i.test(text) ? readFences(text).fences.filter((f) => f.secret) : []);

/** それぞれの行が、```secret の欄の中身かどうか。囲みの印の行は含まない */
export function secretLines(text: string): boolean[] {
  const inside: boolean[] = new Array<boolean>(text.split('\n').length).fill(false);
  for (const f of secretFences(text)) inside.fill(true, f.first + 1, f.closed ? f.last : f.last + 1);
  return inside;
}

/** 欄の中の 1 行の、値だけを伏せる。空の行はそのまま */
export const coverLine = (line: string): string => (!line.trim() ? line : `${/^[^:：]*[:：]\s*/.exec(line)?.[0] ?? CONTAINER.exec(line)?.[0] ?? ''}••••••`);
