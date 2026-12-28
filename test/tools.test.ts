import assert from 'node:assert/strict';
import { test } from 'node:test';
import { otpCode, otpLeft, parseOtp } from '../src/core/otp.ts';
import { makePassword, passwordBits, type PasswordKind } from '../src/core/password.ts';
import MarkdownIt from 'markdown-it';
import { auditPasswords, placePassword, secretRows, splitRow } from '../src/core/secrets.ts';

test('2 段階認証: RFC 6238 の付録 B の値と一致する', async () => {
  const b32 = (text: string): string => {
    const bits = [...Buffer.from(text)].map((b) => b.toString(2).padStart(8, '0')).join('');
    return (bits.match(/.{1,5}/g) ?? []).map((x) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[parseInt(x.padEnd(5, '0'), 2)]).join('');
  };
  const seed = '1234567890'.repeat(7);
  const want: [number, string, string, string][] = [
    [59, '94287082', '46119246', '90693936'],
    [1111111109, '07081804', '68084774', '25091201'],
    [1234567890, '89005924', '91819424', '93441116'],
    [20000000000, '65353130', '77737706', '47863826'],
  ];
  for (const [at, ...codes] of want)
    for (const [i, [name, size]] of ([['SHA1', 20], ['SHA256', 32], ['SHA512', 64]] as const).entries()) {
      const otp = parseOtp('x', `otpauth://totp/a:b?secret=${b32(seed.slice(0, size))}&algorithm=${name}&digits=8&period=30&issuer=a`)!;
      assert.equal(await otpCode(otp, at * 1000), codes[i]);
    }
  const otp = parseOtp('2FA', 'gezd gnbv gy3t qojq gezd gnbv gy3t qojq')!;
  assert.equal(await otpCode(otp, 59_000), '287082');
  assert.deepEqual([otpLeft(otp, 59_000), otpLeft(otp, 60_000), otpLeft(otp, 89_999)], [1, 30, 1]);
});

test('2 段階認証: 種でない物を、番号にしない', () => {
  for (const [label, value] of [['パスワード', 'GEZDGNBVGY3TQOJQ'], ['2FA', '123456'], ['2FA', '電話で受け取る'], ['2FA', 'ABCDEFG'], ['x', 'otpauth://hotp/a?secret=GEZDGNBVGY3TQOJQ&counter=1'], ['x', 'otpauth://totp/a'], ['x', 'otpauth://totp/a?secret=GEZDGNBVGY3TQOJQ&period=0'], ['x', 'otpauth://totp/a?secret=GEZDGNBVGY3TQOJQ&algorithm=MD5'], ['2段階認証の復旧コード', 'ABCD-EFGH-IJKL-MNOP'], ['2FA backup codes', 'GEZDGNBVGY3TQOJQ'], ['ワンタイム復旧コード', 'GEZDGNBVGY3TQOJQ'], ['hotpot', 'GEZDGNBVGY3TQOJQ']] as const)
    assert.equal(parseOtp(label, value), null, `${label}: ${value}`);
  for (const label of ['2FA', '２ＦＡ', 'TOTP', 'ワンタイムコード', '二段階認証', '2 段階認証の鍵', 'MFA', '二要素認証', '認証アプリ', 'Google OTP']) assert.ok(parseOtp(label, 'GEZDGNBVGY3TQOJQ'), label);
});

test('パスワード作り: 長さ・種類・ばらつき', () => {
  const only: Record<PasswordKind, RegExp> = { symbols: /^[A-HJ-NP-Za-km-z2-9!#$%&*+=?@_-]+$/, alnum: /^[A-HJ-NP-Za-km-z2-9]+$/, spoken: /^[a-z](?:[a-z-]*[a-z])?$/, digits: /^\d+$/ };
  for (const kind of Object.keys(only) as PasswordKind[])
    for (let n = 8; n <= 64; n++) {
      const p = makePassword(kind, n);
      assert.equal(p.length, n);
      assert.match(p, only[kind]);
      if (kind === 'symbols') assert.ok(/[A-Z]/.test(p) && /[a-z]/.test(p) && /\d/.test(p) && /[^A-Za-z0-9]/.test(p));
    }
  // どの字も、同じくらい出る（偏りがあれば、まず通らない幅）
  const count = new Map<string, number>();
  for (let i = 0; i < 2000; i++) for (const c of makePassword('digits', 50)) count.set(c, (count.get(c) ?? 0) + 1);
  for (const n of count.values()) assert.ok(Math.abs(n - 10_000) < 600, String(n));
  assert.equal(new Set(Array.from({ length: 500 }, () => makePassword('alnum', 20))).size, 500);
  assert.ok(passwordBits('symbols', 20) > 120 && passwordBits('digits', 8) === 26 && passwordBits('spoken', 20) < 60);
});

test('点検: 使い回しと弱い物だけを、値を出さずに挙げる', () => {
  const block = (...rows: string[]): string => ['文 パスワード: abc', '```secret', ...rows, '```'].join('\n');
  const got = auditPasswords([
    { note: 'a', text: block('ID: same', 'パスワード: Kx7-vq2Rz9_mTb') },
    { note: 'b', text: block('ID: same', 'Password： Kx7-vq2Rz9_mTb', '暗証番号: 1234') },
    { note: 'c', text: `> ${block('ログインパスワード: password1234', 'pw: short', 'パスワード: ').replaceAll('\n', '\n> ')}` },
  ]);
  assert.deepEqual([got.checked, got.reused.map((g) => g.map((f) => f.note)), got.weak.map((w) => [w.note, w.label, w.why])], [4, [['a', 'b']], [['c', 'ログインパスワード', '推測されやすい'], ['c', 'pw', '12 文字未満']]]);
  assert.ok(!/Kx7|password1234|short/.test(JSON.stringify(got)));
});

test('作ったパスワードの入れ先: 空の欄を埋め、今ある値は書き換えない', () => {
  const put = (text: string, cursor = 0): string => {
    const { from, to, insert } = placePassword(text, cursor, 'NEW');
    return text.slice(0, from) + insert + text.slice(to);
  };
  const block = (pw: string): string => `\`\`\`secret\nID: a\nパスワード:${pw}\nURL: \n\`\`\``;
  assert.equal(put(`前\n${block('')}\n後`), `前\n${block(' NEW')}\n後`);
  // カーソルのある欄を先にする
  const two = `${block(' ')}\n\n${block('')}`;
  assert.equal(put(two, two.length), `${block(' ')}\n\n${block(' NEW')}`);
  // 埋まっていれば、行を足す
  assert.equal(put(block(' OLD'), 15), '```secret\nID: a\nパスワード: OLD\nURL: \nパスワード: NEW\n```');
  assert.equal(put('```secret\n```', 3), '```secret\nパスワード: NEW\n```');
  assert.equal(put('> ```secret\n> ID: a\n> ```', 14), '> ```secret\n> ID: a\n> パスワード: NEW\n> ```');
  assert.equal(put('> ```secret\n> パスワード:\n> ```', 14), '> ```secret\n> パスワード: NEW\n> ```');
  assert.equal(put(''), '```secret\nID: \nパスワード: NEW\n```\n');
  assert.equal(put(`文\n${block(' OLD')}`), `文\n${block(' OLD')}\n\n\`\`\`secret\nID: \nパスワード: NEW\n\`\`\`\n`);
  // 閉じ忘れた囲みの中身にしない。値は、必ず伏せて見せる欄に入る
  const md = new MarkdownIt();
  for (const open of ['~~~\n文', '文\n```js\nlet a;\n', '````\n```', '> ~~~\n> 文\n\n文', '- ```js\n  文\n', '```secret\nID: a'])
    for (const text of [open, `${open}\n`]) {
      const after = put(text);
      assert.ok(secretRows(after).some((r) => r.value === 'NEW'), after);
      const shown = md.parse(after, {}).filter((t) => t.content.includes('NEW'));
      assert.deepEqual(shown.map((t) => [t.type, t.info]), [['fence', 'secret']], after);
    }
  assert.deepEqual([splitRow('https://a.example/'), splitRow('URL: https://a.example/')], [{ label: '', value: 'https://a.example/' }, { label: 'URL', value: 'https://a.example/' }]);
});
