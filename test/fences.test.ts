// ```secret の欄は、閲覧・編集・検索・版の見比べ・点検・タグの、どこでも同じ所が欄になる。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EditorState } from '@codemirror/state';
import MarkdownIt from 'markdown-it';
import { coverLine, readFences, secretFences, secretLines } from '../src/core/fences.ts';
import { parseQuery, SearchIndex } from '../src/core/search.ts';
import { auditPasswords, placePassword, secretRows } from '../src/core/secrets.ts';
import { secretCards } from '../src/ui/secret-cards.ts';

const V = '#Zq7vKx92Lm';
const F = '```';
const md = new MarkdownIt({ html: false, linkify: true, breaks: true });
const cards = secretCards(() => ({ el: null as never, destroy: () => undefined }), () => undefined);
const editing = (doc: string): EditorState => EditorState.create({ doc, extensions: cards.extension, selection: { anchor: doc.length } });
/** 閲覧の画面で、値が ```secret の中にだけ出るか */
const readSafe = (text: string, value: string): boolean =>
  md
    .parse(readFences(text).text, {})
    .flatMap((t) => [t, ...(t.children ?? [])])
    .filter((t) => t.content.includes(value))
    .every((t) => t.type === 'fence' && /^secret$/i.test(t.info.trim().split(/\s+/)[0]!));

const CASES: Record<string, string> = {
  基準: `${F}secret\nパスワード: ${V}\n${F}\n`,
  '1 行の ```code``` の後': `${F}npm install${F}\n\n${F}secret\nパスワード: ${V}\n${F}\n`,
  '引用の中で閉じ忘れた囲みの後': `> ${F}js\n> let a\n\n${F}secret\nパスワード: ${V}\n${F}\n`,
  '箇条書きの中で閉じ忘れた囲みの後': `- ${F}js\n  let a\n\n本文\n\n${F}secret\nパスワード: ${V}\n${F}\n`,
  '4 字下げ': `手順\n    ${F}secret\n    パスワード: ${V}\n    ${F}\n`,
  'タブ 1 つ(段落の後)': `手順\n\t${F}secret\n\tパスワード: ${V}\n\t${F}\n`,
  'タブ 1 つ(空の行の後)': `手順\n\n\t${F}secret\n\tパスワード: ${V}\n\t${F}\n`,
  '箇条書きの中のタブ 2 つ': `- 手順\n\t\t${F}secret\n\t\tパスワード: ${V}\n\t\t${F}\n`,
  '箇条書きの中のタブ 1 つ': `- 手順\n\t${F}secret\n\tパスワード: ${V}\n\t${F}\n`,
  番号の箇条書き: `1. ${F}secret\n   パスワード: ${V}\n   ${F}\n`,
  全角の空白: `${F}　secret\nパスワード: ${V}\n${F}\n`,
  後ろに語: `${F}secret 銀行\nパスワード: ${V}\n${F}\n`,
  '後ろに `': `${F}secret \`x\nパスワード: ${V}\n${F}\n`,
  大文字: `${F}SECRET\nパスワード: ${V}\n${F}\n`,
  '~~~': `~~~secret\nパスワード: ${V}\n~~~\n`,
  長い囲み: `${F}\`secret\n${F}\nパスワード: ${V}\n${F}\`\n`,
  '終わりの後ろに全角の空白': `${F}secret\nパスワード: ${V}\n${F}　\n後\n`,
  CRLF: `${F}secret\r\nパスワード: ${V}\r\n${F}\r\n`,
  'CR だけ': `${F}secret\rパスワード: ${V}\r${F}\r`,
  '終わりが 4 字下げ': `${F}secret\nパスワード: x\n    ${F}\n\n${F}secret\nパスワード: ${V}\n${F}\n`,
  '中に「- ```」の行': `${F}secret\nメモ: x\n- ${F}\nパスワード: ${V}\n${F}\n`,
  '中に ``` で始まる値': `~~~secret\nパスワード: x\n${F}パスワード: ${V}\n~~~\n`,
  入れ子の引用: `> > ${F}secret\n> > パスワード: ${V}\n> > ${F}\n`,
  コールアウト: `> [!note]\n> ${F}secret\n> パスワード: ${V}\n> ${F}\n`,
  '引用の中のタブ 2 つ': `> 手順\n>\t\t${F}secret\n>\t\tパスワード: ${V}\n>\t\t${F}\n`,
  '文の途中の ```': `文 ${F}\n${F}secret\nパスワード: ${V}\n${F}\n`,
  '別の囲みの書き方の説明の後': `${F}\`md\n${F}secret\n${F}\n${F}\`\n\n${F}secret\nパスワード: ${V}\n${F}\n`,
};

test('```secret の書き方が違っても、どの画面でも値を伏せる', () => {
  for (const [name, raw] of Object.entries(CASES)) {
    const text = raw.replace(/\r\n?/g, '\n');
    assert.ok(readSafe(text, V), `閲覧: ${name}`);
    assert.ok(cards.hidden(editing(text), text.indexOf(V)), `編集: ${name}`);
    const inside = secretLines(text);
    assert.ok(!text.split('\n').map((l, i) => (inside[i] ? coverLine(l) : l)).join('\n').includes(V), `版の見比べ: ${name}`);
    const index = new SearchIndex();
    index.sync(new Map([['a', { id: 'a', kind: 'file', name: 'n.md', parentId: null, revId: 'r', modifiedAt: 1 } as never]]));
    index.setBody('a', 'r', raw);
    assert.ok(!index.find(parseQuery('パスワード'))[0]!.excerpt!.includes(V.slice(1)), `検索: ${name}`);
    assert.deepEqual(index.tags(), [], `タグ: ${name}`);
    assert.ok(auditPasswords([{ note: 1, text: raw }]).checked > 0, `点検: ${name}`);
  }
});

test('```secret``` と 1 行で書いた文や、囲みの書き方の説明を、欄と間違えない', () => {
  for (const text of [`${F}secret${F} の欄に書く\n本文\n`, `${F}secret x${F}\n本文\n`, `${F}md\n    ${F}secret\n本文\n${F}\n本文\n`, `secret ${F}\n本文\n`, `${F}secrets\n本文\n${F}\n`])
    assert.deepEqual(secretFences(text), [], text);
  const open = secretFences(`前\n${F}secret\n値: x\n`);
  assert.deepEqual([open.length, open[0]!.closed, open[0]!.first, open[0]!.last], [1, false, 1, 3]);
});

let seed = 11;
const rnd = (n: number): number => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) % n;
};
const LINES = ['', '', '文', '- 項目', '> 引用', '1. 番号', F, F, `> ${F}`, `  ${F}`, `\t${F}`, `${F}　`, `${F}js`, `${F}npm i${F}`, `${F}secret`, `${F}secret`, `~~~ secret`, '~~~', `> ${F}secret`, `- ${F}secret`, `\t\t${F}secret`, `　${F}secret`, `${F}${F}`, '    字下げ', '# 見出し', '| a | b |', '|---|---|', '===', 'パスワード: VAL', '> パスワード: VAL', '\tパスワード: VAL'];

test('でたらめな本文でも、行の数は変わらず、2 度読んでも同じで、欄のつもりの行は全部欄になる', () => {
  const seen = { secret: 0, loose: 0 };
  for (let round = 0; round < 3000; round++) {
    const text = Array.from({ length: 1 + rnd(12) }, () => LINES[rnd(LINES.length)]!).join('\n');
    const one = readFences(text);
    assert.equal(one.text.split('\n').length, text.split('\n').length, text);
    if (one.fences.some((f) => f.secret)) seen.secret++;
    if (one.text !== text) seen.loose++;
    const two = readFences(one.text);
    assert.deepEqual([two.text, two.fences], [one.text, one.fences], text);
    const at = (n: number) => one.fences.find((f) => f.first <= n && n <= f.last);
    text.split('\n').forEach((l, n) => {
      if (!/^[\s>-]*(?:```|~~~)\s*secret$/.test(l)) return;
      const f = at(n);
      assert.ok(f && (f.secret || f.first < n), `${n + 1} 行目が欄にならない\n${text}`);
    });
  }
  assert.ok(seen.secret > 1000 && seen.loose > 500, JSON.stringify(seen));
});

test('打つたびに全部は読み直さなくても、カードの場所は、読み直した時と同じ', () => {
  const words = ['あ', 'x', ' ', '\n', F, '- ', '> ', 'secret', '\n\n', 'パスワード: y'];
  for (let round = 0; round < 400; round++) {
    let state = editing(Array.from({ length: 3 + rnd(12) }, () => LINES[rnd(LINES.length)]!).join('\n'));
    for (let i = 0; i < 12; i++) {
      const from = rnd(state.doc.length + 1);
      const to = Math.min(state.doc.length, from + (rnd(3) ? 0 : rnd(4)));
      state = state.update({ changes: { from, to, insert: rnd(4) ? words[rnd(words.length)]! : '' }, selection: { anchor: 0 } }).state;
      const fresh = EditorState.create({ doc: state.doc, extensions: cards.extension });
      for (let at = 0; at <= state.doc.length; at++) assert.equal(cards.hidden(state, at), cards.hidden(fresh, at), `${at} 文字目\n${state.doc.toString()}`);
    }
  }
});

test('まとめての置き換えは、伏せた欄の中を変えず、知らせる。開いている欄と、ほかの変更は変える', () => {
  const told: string[] = [];
  const mine = secretCards(() => ({ el: null as never, destroy: () => undefined }), (how) => told.push(how));
  const doc = `2024\n\n${F}secret\nPW: x2024y\n${F}\n\n2024`;
  const all = (state: EditorState, userEvent: string): string => {
    const changes = [...state.doc.toString().matchAll(/2024/g)].map((m) => ({ from: m.index, to: m.index + 4, insert: '2025' }));
    return state.update({ changes, userEvent }).state.doc.toString();
  };
  const state = EditorState.create({ doc, extensions: mine.extension });
  const want = `2025\n\n${F}secret\nPW: x2024y\n${F}\n\n2025`;
  assert.equal(all(state, 'searchReplace'), want);
  assert.equal(all(state, 'input.replace.all'), want);
  assert.deepEqual(told, ['kept', 'kept']);
  const open = state.update({ selection: { anchor: doc.indexOf('x2024y') } }).state;
  assert.equal(all(open, 'searchReplace'), doc.replaceAll('2024', '2025'));
  assert.equal(all(state, 'input.type'), doc.replaceAll('2024', '2025'));
});

test('作ったパスワードは、どんな本文でも、伏せて見せられる所に入る', () => {
  const put = (text: string, cursor: number): string => {
    const e = placePassword(text, cursor, 'NEW-123');
    return text.slice(0, e.from) + e.insert + text.slice(e.to);
  };
  for (let round = 0; round < 1500; round++) {
    const text = Array.from({ length: rnd(9) }, () => LINES[rnd(LINES.length)]!.replace('VAL', '')).join('\n');
    const after = put(text, rnd(3) ? rnd(text.length + 1) : -1);
    assert.ok(readSafe(after, 'NEW-123'), `閲覧で見える\n${text}\n---\n${after}`);
    assert.ok(secretRows(after).some((r) => r.value === 'NEW-123'), `欄に入っていない\n${text}\n---\n${after}`);
  }
});
