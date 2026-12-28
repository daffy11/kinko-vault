// 画面の操作の点検と、PC の画面の撮影。4 組を並べて動かす。
// 使い方: PLAYWRIGHT_BROWSERS_PATH=... node dev/harness/shots.mjs [手元の Obsidian の app.css]
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { webkit } from 'playwright-core';
import { startHarnessServer } from './serve.mjs';

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'shots', 'pc');
await fs.rm(OUT, { recursive: true, force: true });
await fs.mkdir(OUT, { recursive: true });
const realCss = process.argv[2] ? (await fs.readFile(process.argv[2], 'utf8')).replace(/url\((?!["']?data:)[^)]*\)/g, 'none') : null;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

const server = await startHarnessServer(0);
const browser = await webkit.launch();
let failed = 0;

/** 1 つの窓と、よく使う操作。終わりに、外への通信とページのエラーが無いことを確かめる */
async function session(name, viewport, mobile, body) {
  const context = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile });
  const p = await context.newPage();
  const bad = [];
  const logs = [];
  p.on('request', (r) => !r.url().startsWith(server.baseUrl) && !/^(data|blob):/.test(r.url()) && bad.push(`外部への通信 ${r.url()}`));
  p.on('pageerror', (e) => bad.push(`エラー ${e.message}`));
  p.on('console', (m) => logs.push(m.text()));
  if (realCss) await p.route('**/theme.css', async (r) => r.fulfill({ contentType: 'text/css', body: realCss }));
  const h = (method, ...args) => p.evaluate(([m, a]) => window.__kinkoHarness[m](...a), [method, args]);
  const ui = {
    p,
    h,
    logs,
    async goto(scenario, theme = 'light') {
      await p.goto(`${server.baseUrl}/?scenario=${scenario}&theme=${theme}${mobile ? '&mobile=1' : ''}`);
      await p.waitForFunction(() => window.__kinkoHarness, null, { timeout: 30_000 });
      await p.evaluate((t) => document.body.classList.add(`theme-${t}`), theme);
    },
    open: async (n, ready = '.kinko-prose') => (await h('openItemByName', n), await p.waitForSelector(ready, { timeout: 20_000 })),
    press: (label) => p.click(`.kinko-root button[aria-label="${label}"]:visible`),
    text: (label) => p.click(`.kinko-root button:has-text("${label}"):visible`),
    menu: async (from, label) => (await ui.press(from), await p.click(`.menu-item:has-text("${label}")`)),
    status: (s) => p.waitForFunction((v) => document.querySelector('.kinko-save')?.dataset.status === v, s, { timeout: 15_000 }),
    phase: (s) => p.waitForFunction((v) => window.__kinkoHarness.getPhase() === v, s, { timeout: 25_000 }),
    body: (n) =>
      p.evaluate(async (name) => {
        const s = window.__kinkoHarness.getService();
        return s.readText(s.items().find((i) => i.name === name).id);
      }, n),
    names: () => p.locator(':is(.kinko-row, .kinko-hit) .kinko-name').allTextContents(),
  };
  const ok = (label) => console.log(`ok   ${name}: ${label}`);
  try {
    await body(ui, ok);
    assert.deepEqual(bad, []);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}: ${String(e.stack).split('\n').filter((l) => !/node_modules|node:/.test(l)).slice(0, 14).join('\n     ')}`);
    await p.screenshot({ path: path.join(OUT, `失敗_${name}.png`) });
  }
  await context.close();
}

const PC = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };

const create = async ({ p, h, logs, press, text, menu, status, phase, goto }, ok) => {
  const password = 'cobalt-forest-lantern-2026';
  const secret = '秘密テスト本文_KINKO_98765';
  const note = '機密テストメモ';
  await goto('absent');
  const [a, b] = [p.locator('.kinko-pw-input >> nth=0'), p.locator('.kinko-pw-input >> nth=1')];
  await p.check('.kinko-check-row input');
  for (const weak of ['short123456', 'password1234', 'aaaaaaaaaaaaaaaa', '1234567890123456']) {
    await a.fill(weak);
    await b.fill(weak);
    assert.equal(await p.isDisabled('.kinko-auth-submit'), true, `弱いパスワードが通る: ${weak}`);
    assert.equal(await p.getAttribute('.kinko-field-note', 'data-state'), 'bad');
  }
  await text('おすすめを作る');
  const suggested = await a.inputValue();
  assert.ok(suggested.length >= 24 && suggested === (await b.inputValue()) && (await a.getAttribute('type')) === 'text', 'おすすめが、読める形で両方の欄に入らない');
  assert.equal(await p.isDisabled('.kinko-auth-submit'), false);
  await a.fill(password);
  await b.fill(password);
  await p.click('.kinko-auth-submit');
  await phase('unlocked');
  ok('弱いパスワードを断り、おすすめを作れ、金庫を作れる');

  await menu('追加', '新規ノート');
  assert.equal(await p.textContent('.kinko-save'), '書き始めると保存します');
  assert.equal((await h('getService')) !== undefined && (await p.evaluate(() => window.__kinkoHarness.getService().items().length)), 0, '書く前に、空のノートができた');
  await p.fill('.kinko-title-input', note);
  await p.press('.kinko-title-input', 'Enter');
  await p.keyboard.insertText(`# 見出し\n\n${secret}\n\n![](https://external.invalid/leak.png) ![](//external.invalid/b.png)`);
  await p.keyboard.press('Control+s');
  await status('saved');
  assert.deepEqual(await p.evaluate(() => window.__kinkoHarness.getService().items().map((i) => i.name)), [`${note}.md`]);
  // 閉じた編集欄をつかんでおき、ロックの後に、本文と「いま入力した文字」の控えが残っていないかを見る
  assert.ok(await p.evaluate((w) => (window.heldView = document.querySelector('.cm-content').cmTile.root.view).inputState.insertingText.includes(w), secret), '控えの場所が変わった');
  await p.keyboard.press('Control+e');
  await p.waitForSelector('.kinko-embed-note');
  assert.equal(await p.locator('.kinko-prose img').count(), 0);
  ok('新しいノートは、書いてから 1 つだけできる。外部の画像は読まない');

  await p.setInputFiles('.kinko-picker', { name: 'upload-test.png', mimeType: 'image/png', buffer: PNG });
  await p.waitForSelector('.kinko-image-el');
  const blob = await p.evaluate(async () => {
    const img = document.querySelector('.kinko-image-el');
    await img.decode();
    return (await fetch(img.src)).ok && img.src;
  });
  assert.match(blob, /^blob:/);
  assert.equal(await p.evaluate(() => (window.__kinkoHarness.setCover(true), document.querySelector('.kinko-cover').checkVisibility())), true, '覆いがすぐ出ない');
  await h('setCover', false);
  // 外した要素への参照をつかんでおき、ロックの後に、文字が残っていないかを見る
  await p.evaluate(() => (window.held = [...document.querySelectorAll('.kinko-root *')]));
  await press('ロック');
  await phase('locked');
  const left = await p.evaluate(
    async ([url, words]) => {
      const text = document.body.textContent + document.documentElement.outerHTML + window.held.map((e) => e.textContent + (e.value ?? '') + e.outerHTML).join('') + window.heldView.state.doc + window.heldView.inputState.insertingText;
      return {
        words: words.filter((w) => text.includes(w)),
        inputs: [...document.querySelectorAll('input, textarea')].filter((i) => i.value).length,
        blob: await fetch(url).then((r) => r.ok, () => false),
        storage: localStorage.length + sessionStorage.length,
      };
    },
    [blob, [secret, note, password, 'upload-test']],
  );
  assert.deepEqual(left, { words: [], inputs: 0, blob: false, storage: 0 });
  ok('ロックで、画面・外した部品・入力欄・画像の URL から平文が消える');

  await p.fill('.kinko-pw-input', 'wrong-password-123');
  await p.press('.kinko-pw-input', 'Enter');
  await p.waitForSelector('.kinko-auth-status[data-state="error"]', { timeout: 20_000 });
  assert.equal(await p.inputValue('.kinko-pw-input'), '');
  await p.fill('.kinko-pw-input', password);
  await p.press('.kinko-pw-input', 'Enter');
  await phase('unlocked');
  await h('openItemByName', `${note}.md`);
  await p.waitForFunction((s) => document.querySelector('.kinko-prose')?.textContent.includes(s), secret);
  assert.ok(!logs.some((l) => l.includes(secret) || l.includes(password)), '記録に平文が出た');
  ok('違うパスワードを断り、正しいパスワードで中身が戻る');
};

const desk = async ({ p, h, press, text, menu, status, open, body, names, goto }, ok) => {
  await goto('demo');
  await open('アカウントと秘密メモ.md', '.kinko-secret');
  await press('銀行ログインID を表示');
  assert.equal(await p.textContent('.kinko-secret-val'), 'kinko-user-2026');
  await press('銀行ログインID を隠す');
  const height = () => p.evaluate(() => document.querySelector('.kinko-secret').getBoundingClientRect().height);
  const before = await height();
  await press('ワンタイム復旧コード をコピー');
  assert.equal(await h('getClipboardText'), 'X9K2-M7P4-Q8R1-Z5T3');
  assert.match(await p.textContent('.kinko-secret-status'), /あと \d+ 秒で消去/);
  assert.equal(await height(), before, '押すと、秘密の欄の高さが変わる');
  await h('endClipboard', 'cleared');
  await p.waitForFunction(() => document.querySelector('.kinko-secret-status').textContent === 'クリップボードから消しました');
  await p.click('.kinko-prose .kinko-tag >> nth=0');
  await p.waitForSelector('.kinko-hit');
  assert.deepEqual(await names(), ['アカウントと秘密メモ']);
  await text('すべて');
  ok('秘密の値の表示・コピー・消去の知らせと、タグの絞り込み');

  await open('賃貸契約書サンプル.pdf', '.kinko-pdf-canvas');
  const pages = () =>
    p.evaluate(() => {
      const slots = [...document.querySelectorAll('.kinko-pdf-page-slot')].map((e) => e.getBoundingClientRect());
      const c = document.querySelector('.kinko-pdf-canvas').getBoundingClientRect();
      return { over: slots.some((s, i) => i && slots[i - 1].bottom > s.top + 0.5), ratio: c.width / c.height, width: c.width };
    });
  // 見えていないページは、近づくまで描かない
  await p.waitForFunction(() => document.querySelector('.kinko-pdf-canvas').width > 0);
  const first = await pages();
  await press('拡大');
  await press('拡大');
  await p.waitForTimeout(400);
  const zoomed = await pages();
  assert.ok(!first.over && !zoomed.over && zoomed.width > first.width * 1.2, JSON.stringify([first, zoomed]));
  assert.ok(Math.abs(zoomed.ratio / (612 / 792) - 1) < 0.01, `縦横比 ${zoomed.ratio}`);
  ok('PDF は、拡大しても重ならず、縦横比が変わらない');

  await p.evaluate(() => window.__kinkoHarness.getService().createFile(null, 'CRLF.md', null, new TextEncoder().encode('一行目\r\n二行目\r\n')));
  await open('CRLF.md');
  await press('編集');
  await p.click('.cm-content');
  await status('saved');
  await p.keyboard.insertText('追記');
  await press('閲覧');
  await status('saved');
  const crlf = await body('CRLF.md');
  assert.ok(crlf.includes('追記') && !crlf.replaceAll('\r\n', '').includes('\n'), JSON.stringify(crlf));
  ok('改行の種類（CRLF）を保つ。開いただけでは、未保存にならない');

  await open('移行チェックリスト.md', '.kinko-check');
  await p.click('.kinko-check >> nth=2');
  await status('saved');
  assert.ok((await body('移行チェックリスト.md')).includes('- [x] 端末 B で復号テスト'));
  await h('pushRemoteEdit', '移行チェックリスト.md', '同期で届いた最新版');
  await p.waitForFunction(() => document.querySelector('.kinko-prose').textContent.includes('同期で届いた最新版'));
  await press('編集');
  await p.click('.cm-content');
  await p.keyboard.insertText('手元の書きかけ');
  await status('dirty');
  await h('pushRemoteEdit', '移行チェックリスト.md', 'さらに新しい版');
  await p.waitForSelector('.kinko-notice:has-text("新しい版が届きました")');
  assert.ok((await p.textContent('.cm-content')).includes('手元の書きかけ'));
  await text('読み直す');
  await status('saved');
  assert.equal(await p.textContent('.cm-content'), 'さらに新しい版');
  ok('閲覧のままチェックを付けて保存。届いた版は自動で出し、書きかけがあれば守って知らせる');

  await p.evaluate(() =>
    window.__kinkoHarness
      .getService()
      .createFile(null, 'リンク.md', null, new TextEncoder().encode('![](パスポート写し.png)\n\n[一覧へ](移行チェックリスト.md)\n\n[[無い極秘の名前]] [壊れ](%E0%A4%A) [[%E0%A4%A]]\n\nhttps://example.org/bare')),
  );
  await open('リンク.md', '.kinko-embed-img');
  await p.click('.kinko-prose a:has-text("example.org/bare")');
  assert.equal(await h('getLastExternalUrl'), 'https://example.org/bare');
  await h('clearNotices');
  await p.click('.kinko-prose a:has-text("無い極秘の名前")');
  await p.click('.kinko-prose a:has-text("一覧へ")');
  await p.waitForFunction(() => document.querySelector('.kinko-bar-title')?.textContent === '移行チェックリスト');
  ok('金庫の中の画像とリンク、外部のリンク');

  await menu('追加', '新規フォルダー');
  await p.fill('.modal .kinko-input', '極秘フォルダー');
  await text('作る');
  await p.waitForFunction(() => window.__kinkoHarness.getService().items().some((i) => i.name === '極秘フォルダー'));
  await menu('このノートの操作', 'フォルダーへ移動…');
  await p.click('.suggestion-item:has-text("極秘フォルダー")');
  await p.waitForFunction(() => ((s) => s.item(s.items().find((i) => i.name === '移行チェックリスト.md').parentId)?.name === '極秘フォルダー')(window.__kinkoHarness.getService()));
  await menu('このノートの操作', '名前を変更');
  assert.equal(await p.inputValue('.modal .kinko-input'), '移行チェックリスト');
  await p.fill('.modal .kinko-input', '改名したメモ');
  await text('変更する');
  await p.waitForFunction(() => document.querySelector('.kinko-bar-title').textContent === '改名したメモ');
  await menu('このノートの操作', '暗号化を外して書き出す');
  await text('平文のまま書き出す');
  await p.waitForFunction(() => window.__kinkoHarness.getLastExport()?.name === '改名したメモ.md');
  await menu('このノートの操作', 'ごみ箱へ移動');
  await p.click('.modal .mod-warning');
  await p.waitForSelector('.kinko-home');
  await p.click('.kinko-trash-row');
  await p.click('.kinko-trash-item:has-text("改名したメモ") .kinko-btn');
  await p.waitForFunction(() => window.__kinkoHarness.getService().items().some((i) => i.name === '改名したメモ.md'));
  await text('一覧へ戻る');
  const leaked = (await h('getAllNotices')).filter((n) => /極秘|改名|移行/.test(n));
  assert.deepEqual(leaked, [], '通知に名前が出た');
  ok('移動・改名・書き出し・ごみ箱・戻す。通知に項目名を出さない');

  await h('triggerRollbackScenario');
  await h('openSettings');
  await p.waitForSelector('.kinko-callout-warn .kinko-btn');
  await p.click('.kinko-callout-warn .kinko-btn');
  await p.click('.modal .mod-cta');
  await p.waitForFunction(() => !document.querySelector('.kinko-callout-warn'));
  ok('巻き戻りの警告を出し、承知すると消える');
};

const phone = async ({ p, h, press, text, menu, status, open, names, goto }, ok) => {
  await goto('demo');
  await open('アカウントと秘密メモ.md', '.kinko-secret');
  await press('APIトークン をコピー');
  assert.match(await p.textContent('.kinko-secret-status'), /自動では消えません/);
  await press('戻る');
  const search = async (q, want) => {
    await p.fill('.kinko-search-input', q);
    await p.waitForFunction((n) => document.querySelector('.kinko-list').textContent.includes(n), want);
    await p.waitForTimeout(250);
  };
  await search('銀行　ろぐいん', 'ログインID');
  assert.deepEqual(await names(), ['アカウントと秘密メモ']);
  assert.equal(await p.textContent('.kinko-hit-text'), '銀行ログインID: ••••••', '秘密の値が、検索の結果に出た');
  await p.press('.kinko-search-input', 'Enter');
  const focused = () => p.evaluate(() => document.activeElement?.matches('.kinko-search-input'));
  assert.equal(await focused(), false, '確定しても、キーボードが閉じない');
  await p.focus('.kinko-search-input');
  await p.evaluate(() => {
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true });
    Object.defineProperty(enter, 'keyCode', { value: 229 });
    document.querySelector('.kinko-search-input').dispatchEvent(enter);
  });
  assert.equal(await focused(), true, '変換の確定で、キーボードが閉じた');
  await search('契約', '賃貸');
  assert.deepEqual(await names(), ['契約', '賃貸契約書サンプル']);
  await p.click('.kinko-hit[data-kind="folder"] .kinko-hit-main');
  assert.equal(await p.inputValue('.kinko-search-input'), '');
  assert.ok((await names()).includes('賃貸契約書サンプル'), 'フォルダーの場所が開いていない');
  ok('検索: 秘密の値を伏せる・変換の確定・フォルダーの結果から一覧へ');

  // 一覧を下へ送ってから開き、戻っても同じ位置
  await p.setViewportSize({ width: 390, height: 460 });
  const top = () => p.evaluate(() => document.querySelector('.kinko-list').scrollTop);
  await p.evaluate(() => (document.querySelector('.kinko-list').scrollTop = 200));
  await p.evaluate(() => [...document.querySelectorAll('.kinko-row')].find((r) => r.textContent.includes('音声メモ')).querySelector('.kinko-row-main').click());
  await p.waitForSelector('.kinko-audio-player');
  await press('戻る');
  assert.equal(await top(), 200, '一覧の位置が戻らない');
  await p.setViewportSize(PHONE);

  // 長押しでメニュー。指を離しても開かない。指を滑らせた時は、何も起きない
  const touch = (type, x, y) =>
    p.evaluate(
      ([t, dx, dy]) => {
        const main = [...document.querySelectorAll('.kinko-row')].find((r) => r.textContent.includes('アカウント')).querySelector('.kinko-row-main');
        const r = main.getBoundingClientRect();
        main.dispatchEvent(new PointerEvent(t, { bubbles: true, pointerType: 'touch', clientX: r.left + 20 + dx, clientY: r.top + 20 + dy }));
        if (t === 'pointerup') main.click();
      },
      [type, x, y],
    );
  await touch('pointerdown', 0, 0);
  await p.waitForSelector('.menu');
  await touch('pointerup', 0, 0);
  assert.ok((await p.isVisible('.kinko-list')) && (await p.isVisible('.menu')), '長押しの後に、項目が開いた');
  await h('closePopups');
  await touch('pointerdown', 0, 0);
  await touch('pointermove', 0, 30);
  await p.waitForTimeout(600);
  assert.equal(await p.isVisible('.menu'), false, '送っただけで、メニューが出た');
  ok('一覧の位置を保つ。長押しのメニュー');

  await menu('追加', '新規ノート');
  await p.click('.cm-content');
  await p.keyboard.insertText('牛乳');
  await press('チェックリスト');
  await p.keyboard.press('End');
  await p.keyboard.press('Enter');
  await p.keyboard.insertText('卵');
  const lines = () => p.locator('.cm-line').allTextContents();
  assert.deepEqual(await lines(), ['- [ ] 牛乳', '- [ ] 卵'], 'チェックリストが続かない');
  await press('チェックリスト');
  await press('箇条書き');
  assert.deepEqual(await lines(), ['- [ ] 牛乳', '- 卵']);
  await press('元に戻す');
  await press('秘密の値の欄を入れる');
  assert.ok((await lines()).join('\n').includes('```secret\nID: \nパスワード: '), (await lines()).join('\n'));
  await press('閲覧');
  await p.waitForSelector('.kinko-secret');
  await status('saved');
  await press('戻る');
  assert.ok((await names()).includes('無題'));
  ok('編集バー: チェックリスト・箇条書き・元に戻す・秘密の値');
};

/** PC の明暗と、広い窓・細い横欄 */
const shoot = (theme, width) => async ({ p, h, press, text, menu, open, goto }, ok) => {
  let n = 0;
  const take = async (name) => {
    await p.waitForTimeout(80);
    const wide = await p.evaluate(() => [document.querySelector('.kinko-root'), document.documentElement].map((e) => e.scrollWidth - e.clientWidth));
    assert.ok(wide.every((w) => w <= 1), `${name} が横にはみ出す ${wide}`);
    await p.screenshot({ path: path.join(OUT, `${theme}_${width}_${String(++n).padStart(2, '0')}_${name}.png`) });
  };
  await goto('absent', theme);
  await take('作成');
  await goto('locked', theme);
  await take('解除');
  await goto('demo', theme);
  await take('最初');
  await open('アカウントと秘密メモ.md', '.kinko-embed-img');
  await take('閲覧');
  const find = async (word, count) => (await p.fill('.kinko-find-input', word), await p.waitForFunction((c) => document.querySelector('.kinko-find-count').textContent === c, count));
  await menu('このノートの操作', 'ページ内を検索');
  await find('銀行', '1 / 2');
  await take('ページ内検索_閲覧');
  await find('ぴょこぴょこ', '0 件');
  await take('ページ内検索_0件');
  await press('編集');
  await p.waitForSelector('.cm-content');
  await find('ひみつ', '近い 1 / 1');
  await take('ページ内検索_編集_近い');
  await find('demo-token', '1 / 1');
  await take('ページ内検索_編集_秘密の行');
  await press('検索を閉じる');
  await p.waitForFunction(() => !document.querySelector('.kinko-found, .kinko-found-row'));
  await take('編集');
  await open('パスポート写し.png', '.kinko-image-el');
  await take('画像');
  await open('賃貸契約書サンプル.pdf', '.kinko-pdf-canvas');
  await take('PDF');
  await open('共同編集メモ.md');
  await take('分岐');
  await text('統合する');
  await p.waitForSelector('.kinko-merge-pre');
  await take('統合');
  await open('移行チェックリスト.md');
  await menu('このノートの操作', '以前の版を見る');
  await p.click('.kinko-history-row >> nth=1');
  await p.waitForSelector('.kinko-history-content .kinko-merge-pre');
  await take('履歴');
  await press('戻る');
  if (width < 760) await press('戻る');
  await p.fill('.kinko-search-input', 'たんまつ');
  await p.waitForSelector('.kinko-hit .kinko-mark');
  await take('検索');
  await goto('reencrypt', theme);
  await h('openSettings');
  await p.waitForSelector('.kinko-callout-warn');
  await take('設定');
  ok(`${n} 枚`);
};

try {
  await Promise.all([
    session('作成からロック', PC, false, create),
    session('PC の操作', PC, false, desk),
    session('スマホの操作', PHONE, true, phone),
    ...['light', 'dark'].flatMap((t) => [1280, 420].map((w) => session(`撮影 ${t} ${w}`, { width: w, height: 800 }, false, shoot(t, w)))),
  ]);
} finally {
  await browser.close();
  await server.close();
}
console.log(failed ? `失敗 ${failed}` : '全部合格');
process.exit(failed ? 1 : 0);
