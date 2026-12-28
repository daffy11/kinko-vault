// ページ内検索。当たりの数だけでなく、元の文の中の正確な位置を確かめる
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_HITS, PageText, type FindLine } from '../src/core/page-find.ts';

/** 当たった所を、元の文から切り出して並べる。近い物には ~ を付ける */
function found(lines: (string | FindLine)[], query: string): string[] {
  const all = lines.map((l) => (typeof l === 'string' ? { text: l } : l));
  const { hits, exact } = new PageText(all).find(query);
  assert.equal(hits.filter((h) => !h.near).length, exact, '数え方が合わない');
  for (const [i, a] of hits.entries()) {
    assert.ok(a.from < a.to && a.to <= all[a.line]!.text.length, '行の外を指している');
    for (const b of hits.slice(i + 1)) assert.ok(a.line !== b.line || a.to <= b.from || b.to <= a.from, '当たりが重なっている');
  }
  return hits.map((h) => `${h.line}${h.near ? '~' : ':'}${all[h.line]!.text.slice(h.from, h.to)}`);
}

test('ページ内検索: 同じ字とみなす物は「そのまま」で、上から順に、元の字の位置で返す', () => {
  assert.deepEqual(found(['サクラと桜', 'さくら、ｻｸﾗ'], 'さくら').slice(0, 3), ['0:サクラ', '1:さくら', '1:ｻｸﾗ']);
  assert.deepEqual(found(['ＡＢＣ銀行 abc Abc'], 'aBc'), ['0:ＡＢＣ', '0:abc', '0:Abc']);
  // 1 字が 2 字に、2 字が 1 字になっても、位置がずれない
  assert.deepEqual(found(['㍿山田 ｶﾞｽ料金 か\u3099す'], 'ガス'), ['0:ｶﾞｽ', '0:か\u3099す']);
  assert.deepEqual(found(['前の字㍿後ろの字'], '後ろ'), ['0:後ろ']);
  assert.deepEqual(found(['😀絵文字の後ろ'], '後ろ'), ['0:後ろ']);
  assert.deepEqual(found(['渡邊さん'], '渡辺'), ['0:渡邊']);
});

test('ページ内検索: 「そのまま」を必ず先に、「近い」を後ろに並べる', () => {
  assert.deepEqual(found(['サーバの設定', 'サーバーの設定', 'サーバ'], 'サーバー'), ['1:サーバー', '0~サーバ', '2~サーバ']);
  assert.deepEqual(found(['申込の控え', '申し込みの控え'], '申し込み'), ['1:申し込み', '0~申込']);
  assert.deepEqual(found(['パスワート', 'パスワード'], 'パスワード'), ['1:パスワード', '0~パスワート']);
  assert.deepEqual(found(['passwrod と password'], 'password'), ['0:password', '0~passwrod']);
  // 打ち間違いは、語の途中で切らずに、語の全部を囲む
  assert.deepEqual(found(['合言葉は あらあはま です'], 'あらはま'), ['0~あらあはま']);
  assert.deepEqual(found(['合言葉は あらあはま です'], 'あらああはま'), ['0~あらあはま']);
  assert.deepEqual(found(['the github page'], 'gihtub'), ['0~github']);
});

test('ページ内検索: 読みがな・変換ミス・話し言葉でも当たる', () => {
  assert.deepEqual(found(['銀行の口座'], 'ぎんこう'), ['0~銀行']);
  assert.deepEqual(found(['医院の予約'], '委員'), ['0~医院']);
  assert.deepEqual(found(['会社の保健証'], '保険証'), ['0~保健証']);
  // 分けた語が隣り合っていれば 1 か所と数え、離れていれば分ける
  assert.deepEqual(found(['銀行の暗証番号は封筒の中'], '暗証番号を教えて'), ['0~暗証番号']);
  assert.deepEqual(found(['番号と暗証'], '暗証番号を教えて'), ['0~番号', '0~暗証']);
});

test('ページ内検索: 関係の無い物を拾わない', () => {
  assert.deepEqual(found(['晴れのち曇り'], '銀行'), []);
  // 番号は、1 字違えば別の物
  assert.deepEqual(found(['電話 0312345678'], '0312345679'), []);
  assert.deepEqual(found(['電話 03-1234-5678'], '0312345678'), ['0~03-1234-5678']);
  // カタカナの語を、漢字の読みの一部と比べない
  assert.deepEqual(found(['申請の控え'], 'サーバー'), []);
  assert.deepEqual(found(['何か'], ''), []);
  assert.deepEqual(found(['何か'], '  　'), []);
  assert.deepEqual(found([], '何か'), []);
});

test('ページ内検索: 空白で区切った語は、続きの文が無ければ、語ごとに当てる', () => {
  assert.deepEqual(found(['銀行 口座', '口座と銀行'], '銀行 口座')[0], '0:銀行 口座');
  assert.deepEqual(found(['口座の番号', '銀行の名前'], '銀行 口座'), ['0:口座', '1:銀行']);
});

test('ページ内検索: 伏せた値の中は、そのままの当たりだけにする', () => {
  const secret = (label: string, value: string): FindLine => ({ text: `${label}: ${value}`, valueAt: label.length + 2 });
  assert.deepEqual(found([secret('合言葉', 'password')], 'password'), ['0:password']);
  assert.deepEqual(found([secret('合言葉', 'passwrod')], 'password'), []);
  assert.deepEqual(found([secret('合言葉', 'さくら銀行')], 'ぎんこう'), []);
  // 名前の側は、近い物も当てる
  assert.deepEqual(found([secret('サーバの鍵', 'x')], 'サーバー'), ['0~サーバ']);
});

test('ページ内検索: 多すぎる当たりは上限で止め、片付けた後は何も持たない', () => {
  const page = new PageText([{ text: 'あ'.repeat(MAX_HITS + 50) }]);
  const r = page.find('あ');
  assert.equal(r.hits.length, MAX_HITS);
  assert.equal(r.more, true);
  page.drop();
  assert.deepEqual(page.find('あ').hits, []);
  assert.ok(!JSON.stringify([...Object.values(page)].map((v) => (v instanceof Map ? [...v] : v))).includes('あ'));
});

test('ページ内検索: どんな語でも、当たりは元の文の中に収まり、重ならない', () => {
  const chars = [...'あいアイｱｲガがｶﾞか\u3099ーｰ-‐ 　銀行口座申込しみ0１2aＢc㍿①😀각'];
  let seed = 7;
  const rand = (n: number): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  const word = (n: number): string => Array.from({ length: n }, () => chars[rand(chars.length)]!).join('');
  for (let i = 0; i < 1500; i++) found([word(rand(30)), word(rand(30))], word(1 + rand(5)));
});
