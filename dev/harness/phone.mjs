// iPhone の Obsidian と同じ入れ物の中で、全部の画面について「見切れず、全部の部品に指で届くか」を確かめる。
// 使い方: PLAYWRIGHT_BROWSERS_PATH=... node dev/harness/phone.mjs [手元の Obsidian の app.css]
// app.css を渡すと、自前でまねた入れ物の代わりに、本物の規則で試す（著作物なので、リポジトリには入れない）。
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { webkit } from 'playwright-core';
import { startHarnessServer } from './serve.mjs';

const realCss = process.argv[2] ? await fs.readFile(process.argv[2], 'utf8') : null;
const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'shots', realCss ? 'phone-real' : 'phone');
await fs.rm(OUT, { recursive: true, force: true });
await fs.mkdir(OUT, { recursive: true });

const FRAMES = [
  { name: '縦・浮いたバー', nav: true, w: 390, h: 844, kb: 0 },
  { name: '縦・浮いたバー・キーボード', nav: true, w: 390, h: 844, kb: 336 },
  { name: '縦・固定のバー', nav: false, w: 390, h: 844, kb: 0 },
  { name: '縦・固定のバー・キーボード', nav: false, w: 390, h: 844, kb: 336 },
  { name: '小さい縦（SE）・キーボード', nav: true, w: 375, h: 667, kb: 260, top: 20, bottom: 0 },
  { name: '横', nav: true, w: 844, h: 390, kb: 0, top: 0, bottom: 21 },
];

const open = (p, name) => p.evaluate((n) => window.__kinkoHarness.openItemByName(n), name);
const note = async (p, name) => (await open(p, name), await p.waitForSelector('.cm-content'));
const toList = async (p) => (await p.isVisible('.kinko-back-btn')) && (await p.click('.kinko-back-btn'));
/** [名前, 金庫の状態, 開き方]。同じ状態が続く間は、読み込み直さない */
const SCREENS = [
  ['01 作成', 'absent', async () => undefined],
  ['02 解除', 'locked', async () => undefined],
  ['03 一覧', 'demo', async () => undefined],
  ['04 検索', 'demo', async (p) => {
    await p.fill('.kinko-search-input', '端末');
    await p.waitForSelector('.kinko-tree-excerpt');
  }],
  ['05 編集', 'demo', async (p) => {
    await p.fill('.kinko-search-input', '');
    await note(p, 'アカウントと秘密メモ.md');
  }],
  ['06 プレビュー', 'demo', async (p) => {
    await p.click('.kinko-note-view button:has-text("プレビュー")');
    await p.waitForSelector('.kinko-secret-card');
    await p.waitForSelector('.kinko-embed-img');
  }],
  ['07 分岐のある編集', 'demo', (p) => note(p, '共同編集メモ.md')],
  ['08 統合', 'demo', async (p) => {
    await p.click('button:has-text("分岐を統合")');
    await p.waitForSelector('.kinko-merge-pre');
  }],
  ['09 履歴', 'demo', async (p) => {
    await note(p, '移行チェックリスト.md');
    await p.click('.kinko-note-view button:has-text("履歴")');
    await p.waitForSelector('.kinko-history-row');
    await p.waitForTimeout(150);
  }],
  ['10 画像', 'demo', async (p) => (await open(p, 'パスポート写し.png'), await p.waitForSelector('.kinko-image-el'))],
  ['11 PDF', 'demo', async (p) => (await open(p, '賃貸契約書サンプル.pdf'), await p.waitForSelector('.kinko-pdf-canvas', { timeout: 20_000 }))],
  ['12 そのほかのファイル', 'demo', async (p) => (await open(p, '秘密鍵バックアップ.bin'), await p.waitForSelector('.kinko-generic-card'))],
  ['13 音声', 'demo', async (p) => (await open(p, '音声メモ.wav'), await p.waitForSelector('.kinko-audio-player'))],
  ['14 書き出しの確認', 'demo', async (p) => (await p.click('.kinko-media-view button:has-text("端末へ書き出す")'), await p.waitForSelector('.kinko-modal'))],
  ['15 移動先を選ぶ', 'demo', async (p) => {
    await p.click('.kinko-modal button[aria-label="閉じる"]');
    await p.click('.kinko-media-view button[aria-label="移動"]');
    await p.waitForSelector('.kinko-folder-picker');
  }],
  ['16 名前を付ける', 'demo', async (p) => {
    await p.click('.kinko-modal button[aria-label="閉じる"]');
    await toList(p);
    await p.click('button:has-text("新規ノート")');
    await p.waitForSelector('.kinko-modal .kinko-input');
  }],
  ['17 設定と警告', 'reencrypt', async (p) => (await p.evaluate(() => window.__kinkoHarness.openSettings()), await p.waitForSelector('.kinko-warn-item'))],
];

/** ブラウザーの中で動く。指で送れる欄だけを送って、全部の部品が、バーにも端にも隠れずに見えるかを調べる */
function inspect() {
  const bad = [];
  const root = document.querySelector('.kinko-root');
  const host = document.querySelector('.view-content').getBoundingClientRect();
  const bar = document.querySelector('.mobile-navbar').getBoundingClientRect();
  const top = host.top;
  const bottom = Math.min(host.bottom, bar.top > host.top ? bar.top : Infinity);
  const label = (e) => `${e.tagName.toLowerCase()}「${(e.getAttribute('aria-label') || e.textContent || e.placeholder || e.type || '').trim().slice(0, 18)}」`;
  const visible = (e) => e.checkVisibility({ visibilityProperty: true }) && !e.closest('.kinko-sr-only') && e.getClientRects().length > 0;
  const scrolls = (e) => /auto|scroll/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight + 1;
  if (root.scrollWidth > root.clientWidth + 1) bad.push(`横にはみ出す ${root.scrollWidth} > ${root.clientWidth}`);

  const modal = root.querySelector('.kinko-modal-host:not([hidden])');
  const area = modal ?? root;
  const all = [...area.querySelectorAll('*')].filter((e) => !e.closest('svg, .cm-editor'));
  const scrollers = [root, ...all].filter(scrolls);
  const reset = () => scrollers.forEach((e) => (e.scrollTop = 0));
  reset();
  // 先頭: 送っていない時に、欄の上端より上にある物は、指では戻れない
  for (const e of all.filter(visible)) {
    const box = [...scrollers].reverse().find((s) => s !== e && s.contains(e)) ?? root;
    const r = e.getBoundingClientRect();
    if (r.height > 0 && r.top < box.getBoundingClientRect().top - 1) bad.push(`${label(e)} の上が切れて、戻れない（${Math.round(r.top)} < ${Math.round(box.getBoundingClientRect().top)}）`);
  }
  // 全部の部品に届く
  let reached = 0;
  for (const e of area.querySelectorAll('button, input, select, textarea, audio, .kinko-md-body a')) {
    if (!visible(e)) continue;
    reset();
    for (let s = e.parentElement; s && root.contains(s); s = s.parentElement) {
      if (!scrolls(s)) continue;
      const [a, b] = [e.getBoundingClientRect(), s.getBoundingClientRect()];
      const end = Math.min(b.bottom, bottom);
      if (a.bottom > end) s.scrollTop += Math.ceil(a.bottom - end);
      else if (a.top < b.top) s.scrollTop -= Math.ceil(b.top - a.top);
    }
    const r = e.getBoundingClientRect();
    // 見える高さより大きい文章欄は、下の端まで送れればよい（上の切れは、先頭の検査で見ている）
    const tall = e.tagName === 'TEXTAREA' && r.bottom <= bottom + 1 && r.bottom > top;
    if (!tall && (r.top < top - 1 || r.bottom > bottom + 1)) {
      bad.push(`${label(e)} が見える所まで来ない（${Math.round(r.top)}〜${Math.round(r.bottom)}、見えるのは ${Math.round(top)}〜${Math.round(bottom)}）`);
      continue;
    }
    const hit = document.elementFromPoint(r.left + r.width / 2, tall ? r.bottom - 8 : r.top + r.height / 2);
    if (!(hit && (e === hit || e.contains(hit) || hit.contains(e) && hit.matches('label')))) bad.push(`${label(e)} が、ほかの物に隠れている（${hit ? label(hit) : '画面外'}）`);
    if (e.tagName === 'BUTTON') {
      if (r.height < 36) bad.push(`${label(e)} が小さい（高さ ${Math.round(r.height)}）`);
      if (e.scrollHeight > e.clientHeight + 2) bad.push(`${label(e)} の中身がはみ出す（${e.scrollHeight} > ${e.clientHeight}）`);
    }
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(e.tagName) && e.type !== 'checkbox' && parseFloat(getComputedStyle(e).fontSize) < 16) bad.push(`${label(e)} の文字が 16px 未満`);
    reached++;
  }
  reset();
  // 行が重ならない
  for (const kind of ['.kinko-tree-row', '.kinko-history-row']) {
    const rows = [...area.querySelectorAll(kind)].filter(visible).map((e) => e.getBoundingClientRect());
    for (let i = 1; i < rows.length; i++) if (rows[i - 1].bottom > rows[i].top + 1) bad.push(`${kind} の ${i} 行目が、次の行に重なる`);
  }
  return { bad: [...new Set(bad)], reached };
}

const server = await startHarnessServer(0);
const browser = await webkit.launch();
let failed = 0;
let reached = 0;
let count = 0;
const setKeyboard = (p, f, on) =>
  p.evaluate(([kb, top, bottom]) => {
    const s = document.documentElement.style;
    s.setProperty('--keyboard-height', `${kb}px`);
    s.setProperty('--safe-area-inset-top', `${top}px`);
    s.setProperty('--safe-area-inset-bottom', `${kb ? 0 : bottom}px`);
    // 本物の app.css で試す時も、キーボードの場所を塗る
    document.getElementById('keyboard').style.cssText = `position:fixed;inset:auto 0 0;height:${kb}px;background:#70747c`;
  }, [on ? f.kb : 0, f.top ?? 59, f.bottom ?? 34]);

async function runFrame(f, index) {
  const context = await browser.newContext({ viewport: { width: f.w, height: f.h }, isMobile: true, hasTouch: true });
  const p = await context.newPage();
  const lines = [];
  const problem = (screen, message) => {
    failed++;
    lines.push(`  ✗ ${screen}: ${message}`);
  };
  p.on('pageerror', (e) => problem('画面', e.message));
  if (realCss) {
    await p.route('**/theme.css', (r) => r.fulfill({ contentType: 'text/css', body: '' }));
    await p.route('**/obsidian-frame.css', (r) => r.fulfill({ contentType: 'text/css', body: realCss.replace(/url\((?!["']?data:)[^)]*\)/g, 'none') }));
  }
  let state = '';
  for (const [name, scenario, go] of SCREENS) {
    try {
      if (state !== scenario) {
        await p.goto(`${server.baseUrl}/phone.html?scenario=${scenario}&mobile=1&theme=dark`);
        await p.waitForFunction(() => window.__kinkoHarness, null, { timeout: 30_000 });
        await p.evaluate((nav) => document.body.classList.add('theme-dark', ...(nav ? ['is-floating-nav'] : [])), f.nav);
        state = scenario;
      }
      await setKeyboard(p, f, false);
      await go(p);
      await setKeyboard(p, f, true);
      await p.waitForTimeout(120);
      const r = await p.evaluate(inspect);
      reached += r.reached;
      count++;
      if (!r.reached) problem(name, '調べる部品が 1 つも無い');
      // 検索の結果は、送らなくても 1 件目が見える
      if (name.startsWith('04')) {
        const seen = await p.evaluate(() => {
          const e = document.querySelector('.kinko-tree-row').getBoundingClientRect();
          return e.top + 40 <= Math.min(document.querySelector('.view-content').getBoundingClientRect().bottom, document.querySelector('.mobile-navbar').getBoundingClientRect().top);
        });
        if (!seen) problem(name, '1 件目の結果が、見える範囲に無い');
      }
      for (const b of r.bad) problem(name, b);
      await p.screenshot({ path: path.join(OUT, `${index + 1}_${name}.png`) });
    } catch (e) {
      problem(name, String(e.message).split('\n')[0]);
      state = '';
    }
  }
  // 入力欄に触れてキーボードが出た時、その欄とボタンが見える所に来る
  if (f.kb) {
    for (const [scenario, field] of [['absent', '#kinko-create-pw1'], ['absent', '#kinko-create-pw2'], ['locked', '#kinko-unlock-pw']]) {
      await p.goto(`${server.baseUrl}/phone.html?scenario=${scenario}&mobile=1&theme=dark`);
      await p.waitForFunction(() => window.__kinkoHarness);
      await p.evaluate((nav) => document.body.classList.add('theme-dark', ...(nav ? ['is-floating-nav'] : [])), f.nav);
      await setKeyboard(p, f, false);
      await p.waitForTimeout(80);
      await p.tap(field);
      await setKeyboard(p, f, true);
      await p.waitForTimeout(200);
      const seen = await p.evaluate((sel) => {
        const host = document.querySelector('.view-content').getBoundingClientRect();
        const ok = (e) => ((r) => r.top >= host.top - 1 && r.bottom <= host.bottom + 1)(e.getBoundingClientRect());
        return { field: ok(document.querySelector(sel)), focused: document.activeElement?.matches(sel) };
      }, field);
      count++;
      if (!seen.field || !seen.focused) problem(`キーボードを出した ${field}`, `見えない・外れた ${JSON.stringify(seen)}`);
    }
  }
  await context.close();
  console.log([`${lines.length ? 'FAIL' : 'ok  '} ${f.name}（${f.w}×${f.h}、キーボード ${f.kb}）`, ...lines].join('\n'));
}

console.log(realCss ? '入れ物: 手元の Obsidian の app.css' : '入れ物: obsidian-frame.css');
try {
  await Promise.all(FRAMES.map(runFrame));
} finally {
  await browser.close();
  await server.close();
}
console.log(failed ? `失敗 ${failed}` : `全部合格: ${count} 画面、部品 ${reached} 個すべてに届く`);
process.exit(failed ? 1 : 0);
