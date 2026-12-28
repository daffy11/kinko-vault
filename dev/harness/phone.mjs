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
if (!process.argv[3]) await fs.rm(OUT, { recursive: true, force: true });
await fs.mkdir(OUT, { recursive: true });

const FRAMES = [
  { name: '縦・浮いたバー', nav: true, w: 390, h: 844, kb: 0 },
  { name: '縦・浮いたバー・キーボード', nav: true, w: 390, h: 844, kb: 336 },
  { name: '縦・固定のバー', nav: false, w: 390, h: 844, kb: 0 },
  { name: '縦・固定のバー・キーボード', nav: false, w: 390, h: 844, kb: 336 },
  { name: '小さい縦（SE）・キーボード', nav: true, w: 375, h: 667, kb: 260, top: 20, bottom: 0 },
  { name: '横', nav: true, w: 844, h: 390, kb: 0, top: 0, bottom: 21 },
  // 窓は、押した所の web view に出る。iPhone のサイドバーと設定は、本体とは別の web view で、窓の入れ物の決まりも違う
  { name: '窓・本体・大きい縦・キーボード', windows: true, nav: true, w: 440, h: 956, kb: 346, top: 62 },
  { name: '窓・本体・横・キーボード', windows: true, nav: true, w: 844, h: 390, kb: 209, top: 0, bottom: 21 },
  { name: '窓・サイドバー', windows: true, place: 'is-sidebar-web-view', nav: true, w: 402, h: 874, kb: 0, top: 62 },
  { name: '窓・サイドバー・キーボード', windows: true, place: 'is-sidebar-web-view', nav: true, w: 402, h: 874, kb: 335, top: 62 },
  { name: '窓・サイドバー・小さい縦（SE）・キーボード', windows: true, place: 'is-sidebar-web-view', nav: true, w: 375, h: 667, kb: 304, top: 20, bottom: 0 },
  { name: '窓・サイドバー・横・キーボード', windows: true, place: 'is-sidebar-web-view', nav: true, w: 844, h: 390, kb: 209, top: 0, bottom: 21 },
  { name: '窓・設定のシート', windows: true, place: 'is-native-sheet', nav: true, w: 402, h: 802, kb: 0, top: 0 },
  { name: '窓・設定のシート・キーボード', windows: true, place: 'is-native-sheet', nav: true, w: 402, h: 802, kb: 335, top: 0 },
];

const open = (p, name) => p.evaluate((n) => window.__kinkoHarness.openItemByName(n), name);
const button = (p, label) => p.click(`.kinko-root button[aria-label="${label}"]:visible`);
const text = (p, label) => p.click(`.kinko-root button:has-text("${label}"):visible`);
const pick = (p, label) => p.click(`.menu-item:has-text("${label}")`);
const read = async (p, name) => (await open(p, name), await p.waitForSelector('.kinko-prose'));
const toList = async (p) => {
  if (await p.isVisible('.kinko-back')) await p.click('.kinko-back');
  await p.waitForSelector('.kinko-list');
};
const find = async (p, word) => {
  await p.fill('.kinko-search-input', word);
  // 前の結果は、次の結果が出るまで残る
  await p.waitForFunction((w) => document.querySelector('.kinko-empty-title')?.textContent.includes(w) || [...document.querySelectorAll('.kinko-mark')].some((m) => m.textContent.includes(w)), word);
};
/** 金庫の外（Obsidian のメニュー）が手前に出ている画面。部品に届くかは調べず、画像だけを残す */
const LOOK = true;
/** 開いているノートの中を探す。count は、帯に出るはずの件数 */
const pageFind = async (p, word, count) => {
  if (!(await p.isVisible('.kinko-find-input'))) await p.evaluate(() => window.__kinkoHarness.getUi().commands().find());
  await p.fill('.kinko-find-input', word);
  await p.waitForFunction((c) => document.querySelector('.kinko-find-count').textContent === c, count, { timeout: 5000 });
};
/** 窓が出る画面。windows の枠では、これだけを試す */
const isWindow = (name) => /^(20|21|4[1-9]|65) /.test(name);
/** [名前, 金庫の状態, 開き方, 画像だけか]。同じ状態が続く間は、読み込み直さない */
const SCREENS = [
  ['01 作成', 'absent', async () => undefined],
  ['02 見当たらない金庫', 'missing', async () => undefined],
  ['03 解除', 'locked', async () => undefined],
  ['04 一覧', 'demo', async () => undefined],
  ['05 追加のメニュー', 'demo', (p) => button(p, '追加'), LOOK],
  ['06 項目のメニュー', 'demo', async (p) => {
    await p.evaluate(() => window.__kinkoHarness.closePopups());
    await button(p, 'アカウントと秘密メモ の操作');
  }, LOOK],
  ['07 検索欄に触れた時', 'demo', async (p) => {
    await p.evaluate(() => window.__kinkoHarness.closePopups());
    await p.focus('.kinko-search-input');
    await p.waitForSelector('.kinko-tags .kinko-chip');
  }],
  ['08 検索', 'demo', (p) => find(p, '端末')],
  ['09 検索で見つからない', 'demo', (p) => find(p, 'ぴょこぴょこ')],
  ['10 閲覧', 'demo', async (p) => {
    if (await p.isVisible('.kinko-search-clear')) await button(p, '検索をやめる');
    await read(p, 'アカウントと秘密メモ.md');
    await p.waitForSelector('.kinko-secret');
    await p.waitForSelector('.kinko-embed-img');
  }],
  ['11 コピーした直後', 'demo', (p) => p.click('.kinko-secret-copy')],
  ['12 編集', 'demo', async (p) => {
    await button(p, '編集');
    await p.waitForSelector('.cm-content');
  }],
  ['13 分岐のある編集', 'demo', async (p) => {
    await read(p, '共同編集メモ.md');
    await button(p, '編集');
    await p.waitForSelector('.cm-content');
  }],
  ['14 統合', 'demo', async (p) => {
    await text(p, '統合する');
    await p.waitForSelector('.kinko-merge-pre');
  }],
  ['15 履歴', 'demo', async (p) => {
    await read(p, '移行チェックリスト.md');
    await button(p, 'このノートの操作');
    await pick(p, '以前の版を見る');
    await p.waitForSelector('.kinko-history-row');
    await p.click('.kinko-history-row >> nth=1');
    await p.waitForSelector('.kinko-history-content .kinko-merge-pre');
  }],
  ['16 画像', 'demo', async (p) => (await open(p, 'パスポート写し.png'), await p.waitForSelector('.kinko-image-el'))],
  ['17 PDF', 'demo', async (p) => (await open(p, '賃貸契約書サンプル.pdf'), await p.waitForSelector('.kinko-pdf-canvas', { timeout: 20_000 }))],
  ['18 そのほかのファイル', 'demo', async (p) => (await open(p, '秘密鍵バックアップ.bin'), await p.waitForSelector('.kinko-media-body .kinko-empty'))],
  ['19 音声', 'demo', async (p) => (await open(p, '音声メモ.wav'), await p.waitForSelector('.kinko-audio-player'))],
  ['20 書き出しの確認', 'demo', async (p) => {
    if (!(await p.isVisible('.kinko-audio-player'))) await open(p, '音声メモ.wav');
    await button(p, 'このファイルの操作');
    await pick(p, '暗号化を外して書き出す');
    await p.waitForSelector('.modal');
  }],
  ['21 名前を付ける', 'demo', async (p) => {
    await p.click('.modal [aria-label="閉じる"]');
    await toList(p);
    await button(p, '追加');
    await pick(p, '新規フォルダー');
    await p.waitForSelector('.modal .kinko-input');
  }],
  ['22 ごみ箱', 'demo', async (p) => {
    await p.click('.modal [aria-label="閉じる"]');
    await p.click('.kinko-trash-row');
    await p.waitForSelector('.kinko-trash-item');
  }],
  ['23 新しいノート', 'demo', async (p) => {
    await text(p, '一覧へ戻る');
    await button(p, '追加');
    await pick(p, '新規ノート');
    await p.waitForSelector('.kinko-title-input');
  }],
  ['30 タブ・ノート', 'tab:demo', (p) => p.waitForSelector('.kinko-tab .kinko-edit .kinko-secret')],
  ['31 タブ・秘密の値を開く', 'tab:demo', async (p) => {
    await p.click('.kinko-secret-edit');
    await p.waitForFunction(() => document.querySelector('.kinko-tab .cm-content').innerText.includes('demo-token'));
  }],
  ['32 タブ・閲覧', 'tab:demo', async (p) => {
    await p.evaluate(() => window.__kinkoHarness.getUi().commands()['toggle-mode']());
    await p.waitForSelector('.kinko-tab .kinko-read .kinko-secret');
  }],
  ['33 タブ・分岐', 'tab:demo', async (p) => (await open(p, '共同編集メモ.md'), await p.waitForSelector('.kinko-tab .kinko-notice-warn:visible'))],
  ['34 タブ・統合', 'tab:demo', async (p) => (await text(p, '統合する'), await p.waitForSelector('.kinko-merge-pre'))],
  ['35 タブ・画像', 'tab:demo', async (p) => (await open(p, 'パスポート写し.png'), await p.waitForSelector('.kinko-image-el'))],
  ['36 タブ・そのほか', 'tab:demo', async (p) => (await open(p, '秘密鍵バックアップ.bin'), await p.waitForSelector('.kinko-media-body .kinko-empty'))],
  ['37 タブ・長い題', 'tab:demo', async (p) => (await open(p, 'とても長いファイル名でも一覧や見出しがはみ出さずに省略表示されるか確認するメモ_2026年度版.md'), await p.waitForFunction(() => document.querySelector('.kinko-title')?.textContent.startsWith('とても長い')))],
  ['38 タブ・ロック中', 'tab:locked', (p) => p.waitForSelector('.kinko-tab-message')],
  ['39 タブ・本体の編集欄', 'native:demo', (p) => p.waitForSelector('.kinko-tab .kinko-obsidian-editor .kinko-secret')],
  ['40 タブ・本体の編集欄・分岐', 'native:demo', async (p) => (await open(p, '共同編集メモ.md'), await p.waitForSelector('.kinko-tab .kinko-notice-warn:visible'))],
  ['41 解除の窓', 'tab:locked', async (p) => (await p.evaluate(() => window.__kinkoHarness.openUnlock()), await p.waitForSelector('.kinko-unlock .kinko-pw-input'))],
  ['42 作成の窓', 'tab:absent', async (p) => (await p.evaluate(() => window.__kinkoHarness.openUnlock()), await p.waitForSelector('.kinko-unlock .kinko-pw-input'))],
  ['43 解除の窓・違うパスワード', 'tab:locked', async (p) => {
    await p.evaluate(() => (window.__kinkoHarness.closePopups(), window.__kinkoHarness.openUnlock()));
    await p.fill('.kinko-unlock .kinko-pw-input', '違うパスワード');
    await p.click('.kinko-unlock .kinko-auth-submit');
    await p.waitForSelector('.kinko-unlock .kinko-auth-status[data-state="error"]', { timeout: 20_000 });
  }],
  ['44 見当たらない金庫の窓', 'tab:missing', async (p) => (await p.evaluate(() => window.__kinkoHarness.openUnlock()), await p.waitForSelector('.kinko-unlock .kinko-lost'))],
  ['45 名前を変える窓', 'demo', async (p) => {
    await button(p, 'アカウントと秘密メモ の操作');
    await pick(p, '名前を変更');
    await p.waitForSelector('.modal .kinko-input');
  }],
  ['46 ごみ箱へ移す確認', 'demo', async (p) => {
    await p.click('.modal [aria-label="閉じる"]');
    await button(p, 'アカウントと秘密メモ の操作');
    await pick(p, 'ごみ箱へ移動');
    await p.waitForSelector('.modal');
  }],
  ['50 ページ内検索・閲覧', 'demo', async (p) => {
    await read(p, 'アカウントと秘密メモ.md');
    await button(p, 'このノートの操作');
    await pick(p, 'ページ内を検索');
    await pageFind(p, 'obsidian', '1 / 1');
  }],
  ['51 ページ内検索・秘密の行', 'demo', (p) => pageFind(p, 'demo-token', '1 / 1')],
  ['52 ページ内検索・見つからない', 'demo', (p) => pageFind(p, 'ぴょこぴょこ', '0 件')],
  ['53 ページ内検索・編集', 'demo', async (p) => (await button(p, '編集'), await pageFind(p, 'ひょうじゅんけんさく', '近い 1 / 1'))],
  ['54 タブ・ページ内検索', 'tab:demo', async (p) => (await p.waitForSelector('.kinko-tab .kinko-edit .kinko-secret'), await pageFind(p, 'シート', '0 件'), await pageFind(p, 'obsidian', '1 / 1'))],
  ['55 タブ・ページ内検索・秘密の行', 'tab:demo', (p) => pageFind(p, 'demo-token', '1 / 1')],
  ['56 タブ・ページ内検索・先頭の行', 'tab:demo', (p) => pageFind(p, '銀行', '1 / 2')],
  ['57 タブ・ページ内検索・閲覧', 'tab:demo', async (p) => {
    await p.evaluate(() => window.__kinkoHarness.getUi().commands()['toggle-mode']());
    await p.waitForSelector('.kinko-tab .kinko-read .kinko-secret');
    await pageFind(p, 'obsidian', '1 / 1');
  }],
  ['58 タブ・ページ内検索・分岐', 'tab:demo', async (p) => (await open(p, '共同編集メモ.md'), await p.waitForSelector('.kinko-tab .kinko-notice-warn:visible'), await pageFind(p, '端末', '1 / 1'))],
  ['59 タブ・ページ内検索・本体の編集欄', 'native:demo', async (p) => (await p.waitForSelector('.kinko-tab .kinko-obsidian-editor .kinko-secret'), await pageFind(p, 'obsidian', '1 / 1'))],
  ['60 タブ・ページ内検索・本体の編集欄・秘密の行', 'native:demo', (p) => pageFind(p, 'demo-token', '1 / 1')],
  ['61 タブ・ページ内検索・本体の編集欄・タグ', 'native:demo', (p) => pageFind(p, '#銀行', '1 / 1')],
  ['62 ページ内検索・閲覧・タグ', 'demo', async (p) => (await read(p, 'アカウントと秘密メモ.md'), await pageFind(p, '#銀行 #認証', '1 / 1'))],
  ['63 2 段階認証と URL・閲覧', 'demo', async (p) => {
    await p.evaluate(() => window.__kinkoHarness.addNote('番号と長い名前のログイン.md', '```secret\nURL: https://a.example/login\nID・メール: demo@example.com\nパスワード: demo-password\n2段階認証: GEZDGNBVGY3TQOJQ\nとても長い項目名を付けた時の復旧コード: \n```\n'));
    await read(p, '番号と長い名前のログイン.md');
    await p.waitForFunction(() => /\d{3} \d{3}/.test(document.querySelector('.kinko-otp-code')?.textContent));
  }],
  ['64 2 段階認証と URL・編集', 'demo', async (p) => (await button(p, '編集'), await p.waitForSelector('.kinko-edit .kinko-otp'))],
  ['65 パスワードを作る窓', 'demo', async (p) => {
    if (!(await p.isVisible('.kinko-otp'))) await read(p, 'アカウントと秘密メモ.md');
    await button(p, 'このノートの操作');
    await pick(p, 'パスワードを作る');
    await p.waitForSelector('.kinko-maker');
    await p.fill('.kinko-maker-range', '64');
  }],
  ['66 パスワードの点検', 'demo', async (p) => {
    if (await p.isVisible('.modal')) await p.click('.modal [aria-label="閉じる"]');
    await toList(p);
    for (const n of ['一つ目のとても長い名前のノートで、折り返しがどうなるかを確かめる', '二つ目']) await p.evaluate((n) => window.__kinkoHarness.addNote(n + '.md', '```secret\nパスワード: same-weak\n```'), n);
    await p.evaluate(() => window.__kinkoHarness.openSettings());
    await text(p, '点検する');
    await p.waitForSelector('.kinko-audit-row');
  }],
  ['24 設定と警告', 'reencrypt', async (p) => (await p.evaluate(() => window.__kinkoHarness.openSettings()), await p.waitForSelector('.kinko-callout-warn'))],
];

/** ブラウザーの中で動く。指で送れる欄だけを送って、全部の部品が、バーにも端にも隠れずに見えるかを調べる */
function inspect([atTop, whole]) {
  const bad = [];
  const root = document.querySelector('.kinko-root');
  const modal = document.querySelector('.modal-container');
  const host = (modal ?? document.querySelector('.view-content')).getBoundingClientRect();
  const bar = document.querySelector('.mobile-navbar').getBoundingClientRect();
  const pills = [...document.querySelectorAll('.native-pill')].filter((e) => e.checkVisibility()).map((e) => e.getBoundingClientRect());
  // 浮いているボタンの高さの所は、送って隠れてもよいが、押す物はその下で押せる
  const top = Math.max(host.top, ...pills.map((r) => r.bottom));
  const keyboard = document.getElementById('keyboard').getBoundingClientRect();
  if (modal) {
    // 空いている高さが余っているのに、窓が縮んで中身を隠していない
    const [box, content] = [modal.querySelector('.modal'), modal.querySelector('.modal-content')];
    const room = (keyboard.height ? keyboard.top : innerHeight) - box.getBoundingClientRect().top;
    const [need, has] = [content.scrollHeight, content.clientHeight];
    if (need > has + 1 && (whole || box.offsetHeight < room - 24)) bad.push(`窓が ${box.offsetHeight}px に縮んで、中身 ${need}px のうち ${has}px しか見えない（空いている高さは ${Math.round(room)}px）`);
  }
  const bottom = Math.min(host.bottom, modal ? (keyboard.height ? keyboard.top : Infinity) : bar.top > host.top ? bar.top : Infinity);
  const label = (e) => `${e.tagName.toLowerCase()}「${(e.getAttribute('aria-label') || e.textContent || e.placeholder || e.type || '').trim().slice(0, 18)}」`;
  const visible = (e) => e.checkVisibility({ visibilityProperty: true }) && e.getClientRects().length > 0;
  const scrolls = (e) => /auto|scroll/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight + 1;
  if (root.scrollWidth > root.clientWidth + 1) bad.push(`横にはみ出す ${root.scrollWidth} > ${root.clientWidth}`);

  const area = modal ?? root;
  for (const e of modal?.querySelectorAll('.modal, .modal *') ?? []) if (/auto|scroll/.test(getComputedStyle(e).overflowX) && e.scrollWidth > e.clientWidth + 1) bad.push(`窓が横に送れてしまう ${e.className} ${e.scrollWidth} > ${e.clientWidth}`);
  const all = [...area.querySelectorAll('*')].filter((e) => !e.closest('svg, .cm-content'));
  const scrollers = [area, ...all].filter(scrolls);
  // 開いた時に、題が上へ隠れていない
  const started = [...area.querySelectorAll('.cm-scroller')].filter((e) => visible(e) && e.scrollTop > 0);
  if (atTop && started.length) bad.push(`開いた時に、本文が ${started[0].scrollTop}px 送られている`);
  const reset = () => [area, ...all].forEach((e) => (e.scrollTop || e.scrollLeft) && e.scrollTo(0, 0));
  reset();
  // 先頭: 送っていない時に、欄の上端より上にある物は、指では戻れない
  for (const e of all.filter(visible)) {
    const box = [...scrollers].reverse().find((s) => s !== e && s.contains(e)) ?? area;
    const r = e.getBoundingClientRect();
    if (r.height > 0 && r.top < box.getBoundingClientRect().top - 1) bad.push(`${label(e)} の上が切れて、戻れない（${Math.round(r.top)} < ${Math.round(box.getBoundingClientRect().top)}）`);
  }
  // 送っていない時に、右上のボタンと重ならず、8px は空いている
  const words = all.filter((e) => visible(e) && (e.matches('button, input, .kinko-title') || [...e.childNodes].some((n) => n.nodeType === 3 && n.data.trim())));
  for (const e of words)
    for (const r of [...e.getClientRects()].filter((r) => r.width && r.height))
      for (const pill of pills) if (r.right > pill.left && r.left < pill.right && r.bottom > pill.top - 8 && r.top < pill.bottom + 7.5) bad.push(`${label(e)} が、右上のボタンに重なるか近すぎる（上端 ${Math.round(r.top)}、ボタンの下端 ${Math.round(pill.bottom)}）`);
  // 全部の部品に届く
  let reached = 0;
  for (const e of area.querySelectorAll('button, input, select, textarea, audio, .kinko-prose a')) {
    if (!visible(e)) continue;
    reset();
    for (let s = e.parentElement; s && area.contains(s); s = s.parentElement) {
      if (!scrolls(s)) continue;
      const [a, b] = [e.getBoundingClientRect(), s.getBoundingClientRect()];
      const end = Math.min(b.bottom, bottom);
      const start = Math.max(b.top, top);
      if (a.bottom > end) s.scrollTop += Math.ceil(a.bottom - end);
      else if (a.top < start) s.scrollTop -= Math.ceil(start - a.top);
    }
    for (let s = e.parentElement; s && area.contains(s); s = s.parentElement) {
      if (!/auto|scroll/.test(getComputedStyle(s).overflowX) || s.scrollWidth <= s.clientWidth + 1) continue;
      const [a, b] = [e.getBoundingClientRect(), s.getBoundingClientRect()];
      s.scrollLeft += a.left + a.width / 2 - (b.left + b.width / 2);
    }
    // 途中で折り返したリンクは、1 行目だけを見る
    const r = e.getClientRects()[0];
    // 見える高さより大きい文章欄は、下の端まで送れればよい（上の切れは、先頭の検査で見ている）
    const tall = e.tagName === 'TEXTAREA' && r.bottom <= bottom + 1 && r.bottom > top;
    if (!tall && (r.top < top - 1 || r.bottom > bottom + 1)) {
      bad.push(`${label(e)} が見える所まで来ない（${Math.round(r.top)}〜${Math.round(r.bottom)}、見えるのは ${Math.round(top)}〜${Math.round(bottom)}）`);
      continue;
    }
    const hit = document.elementFromPoint(r.left + r.width / 2, tall ? r.bottom - 8 : r.top + r.height / 2);
    if (!(hit && (e === hit || e.contains(hit) || hit.contains(e) && hit.matches('label')))) bad.push(`${label(e)} が、ほかの物に隠れている（${hit ? label(hit) : '画面外'}）`);
    if (e.tagName === 'BUTTON') {
      const [x, y] = [r.left + r.width / 2, r.top + r.height / 2];
      if (!e.disabled && ![-14, 14].every((d) => y + d < top || y + d > bottom || e.contains(document.elementFromPoint(x, y + d)))) bad.push(`${label(e)} の押せる範囲が、縦 28px 未満（見た目の高さ ${Math.round(r.height)}）`);
      if (getComputedStyle(e).position === 'static' && e.scrollHeight > e.clientHeight + 2) bad.push(`${label(e)} の中身がはみ出す（${e.scrollHeight} > ${e.clientHeight}）`);
    }
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(e.tagName) && e.type !== 'checkbox' && parseFloat(getComputedStyle(e).fontSize) < 16) bad.push(`${label(e)} の文字が 16px 未満`);
    reached++;
  }
  reset();
  // 行が重ならない
  for (const kind of ['.kinko-row', '.kinko-hit', '.kinko-history-row']) {
    const rows = [...area.querySelectorAll(kind)].filter(visible).map((e) => e.getBoundingClientRect());
    for (let i = 1; i < rows.length; i++) if (rows[i - 1].bottom > rows[i].top + 1) bad.push(`${kind} の ${i} 行目が、次の行に重なる`);
  }
  return { bad: [...new Set(bad)], reached };
}

/** ブラウザーの中で動く。いま見ている当たりが、検索の帯と、下のバーやキーボードの間に見えているか */
function foundSeen() {
  const box = (s) => document.querySelector(s).getBoundingClientRect();
  const bar = box('.kinko-find');
  const pills = [...document.querySelectorAll('.native-pill')].filter((e) => e.checkVisibility()).map((e) => e.getBoundingClientRect().bottom);
  const bad = [];
  if (bar.top < Math.max(box('.view-content').top, ...pills) - 1) bad.push(`検索の帯が、右上のボタンに重なる（上端 ${Math.round(bar.top)}）`);
  if (document.activeElement !== document.querySelector('.kinko-find-input')) bad.push('検索の欄に、焦点が無い');
  if (document.querySelector('.kinko-find-count').textContent === '0 件') return document.querySelector('.kinko-found, .kinko-is-now') ? [...bad, '0 件なのに、印が残っている'] : bad;
  const now = document.querySelector('.kinko-is-now')?.getBoundingClientRect();
  if (!now) return [...bad, 'いまの当たりに、印が無い'];
  const bottom = Math.min(box('.view-content').bottom, box('.mobile-navbar').top > bar.top ? box('.mobile-navbar').top : Infinity, box('#keyboard').height ? box('#keyboard').top : Infinity);
  if (now.top < bar.bottom - 1 || now.bottom > bottom + 1) bad.push(`いまの当たりが見えない（${Math.round(now.top)}〜${Math.round(now.bottom)}、見えるのは ${Math.round(bar.bottom)}〜${Math.round(bottom)}）`);
  // 枠は、途切れず、1 つにつながっている
  const parts = [...document.querySelectorAll('.kinko-is-now:not(.kinko-secret-row)')];
  for (const [i, e] of parts.entries()) {
    const s = getComputedStyle(e);
    if (s.outlineStyle !== 'none' || s.textDecorationStyle !== 'solid' || s.boxShadow === 'none') bad.push(`枠が 1 本の線になっていない（${s.outlineStyle}・${s.textDecorationStyle}・${s.boxShadow}）`);
    if (e.classList.contains('kinko-goes-back') !== i > 0 || e.classList.contains('kinko-goes-on') !== i < parts.length - 1) bad.push(`枠が ${parts.length} つに割れている`);
  }
  // 帯のすぐ下で、文字の行が切れていない
  const scroller = [...document.querySelectorAll('.kinko-read, .cm-scroller')].find((e) => e.checkVisibility());
  const edge = scroller.getBoundingClientRect().top;
  const words = document.createTreeWalker(scroller, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  while (words.nextNode()) {
    range.selectNodeContents(words.currentNode);
    for (const r of range.getClientRects()) if (r.width && r.height < 64 && r.top < edge - 1 && r.bottom > edge + 1.5 && !words.currentNode.parentElement.closest('.kinko-secret, .kinko-embed-note')) bad.push(`帯のすぐ下で「${words.currentNode.data.trim().slice(0, 12)}」が切れている（${Math.round(edge - r.top)}px）`);
  }
  return bad;
}

const server = await startHarnessServer(0);
const browser = await webkit.launch();
let failed = 0;
let reached = 0;
let count = 0;
const setKeyboard = (p, f, on) =>
  p.evaluate(([kb, top, bottom, place]) => {
    const s = document.documentElement.style;
    s.setProperty('--keyboard-height', `${kb}px`);
    s.setProperty('--safe-area-inset-top', `${top}px`);
    // 本体は、iOS から受け取った位置をここへ入れる。横向きでは、余白より下に来る
    // 別の web view へは、写されない
    if (!place) s.setProperty('--native-header-top', `${Math.max(top, 12)}px`);
    if (!place) s.setProperty('--native-header-bottom', `${Math.max(top, 12) + 44}px`);
    s.setProperty('--safe-area-inset-bottom', `${kb ? 0 : bottom}px`);
    // 本物の app.css で試す時も、キーボードの場所を塗る
    document.getElementById('keyboard').style.cssText = `position:fixed;inset:auto 0 0;height:${kb}px;background:#70747c`;
  }, [on ? f.kb : 0, f.top ?? 59, f.bottom ?? 34, f.place]);

/** scenario は、金庫の状態。普段のタブで開く画面は、前に tab: を付ける */
async function load(p, f, scenario) {
  const [state, view = ''] = scenario.split(':').reverse();
  await p.goto(`${server.baseUrl}/phone.html?scenario=${state}&view=${view && 'tab'}&editor=${view}&mobile=1&theme=dark&body=${[f.nav && 'is-floating-nav,has-native-chrome', f.place].filter(Boolean).join()}&type=${view ? 'kinko-item' : ''}`);
  await p.waitForFunction(() => window.__kinkoHarness, null, { timeout: 30_000 });
}

/** 1 つの枠で、screens を順に開く */
async function runScreens(f, index, screens, lines) {
  const context = await browser.newContext({ viewport: { width: f.w, height: f.h }, isMobile: true, hasTouch: true });
  const p = await context.newPage();
  p.setDefaultTimeout(20_000);
  // 本体と同じく、画面を開く前から、上の余白が決まっている
  await p.addInitScript(([top, bottom, place]) => {
    const set = () => {
      const s = document.documentElement.style;
      s.setProperty('--safe-area-inset-top', `${top}px`);
      s.setProperty('--safe-area-inset-bottom', `${bottom}px`);
      if (!place) s.setProperty('--native-header-top', `${Math.max(top, 12)}px`);
      if (!place) s.setProperty('--native-header-bottom', `${Math.max(top, 12) + 44}px`);
    };
    document.documentElement ? set() : document.addEventListener('readystatechange', set, { once: true });
  }, [f.top ?? 59, f.bottom ?? 34, f.place]);
  const problem = (screen, message) => {
    failed++;
    lines.push(`  ✗ ${screen}: ${message}`);
  };
  p.on('pageerror', (e) => problem('画面', e.message));
  if (realCss) {
    for (const own of ['theme', 'menu']) await p.route(`**/${own}.css`, (r) => r.fulfill({ contentType: 'text/css', body: '' }));
    await p.route('**/obsidian-frame.css', (r) => r.fulfill({ contentType: 'text/css', body: realCss.replace(/url\((?!["']?data:)[^)]*\)/g, 'none') }));
  }
  let state = '';
  for (const [name, scenario, go, look] of screens) {
    try {
      if (state !== scenario) {
        await load(p, f, scenario);
        state = scenario;
      }
      await setKeyboard(p, f, false);
      await go(p);
      await setKeyboard(p, f, true);
      await p.waitForTimeout(120);
      count++;
      if (look) {
        await p.screenshot({ path: path.join(OUT, `${index + 1}_${name}.png`) });
        continue;
      }
      const finding = name.includes('ページ内検索');
      if (finding) {
        // 編集部品は、次の描画で送る。込んでいる時は遅れるので、落ち着くまで待つ
        let left = await p.evaluate(foundSeen);
        for (let i = 0; left.length && i < 10; i++) left = (await p.waitForTimeout(100), await p.evaluate(foundSeen));
        for (const b of left) problem(name, b);
        await p.screenshot({ path: path.join(OUT, `${index + 1}_${name}.png`) });
      }
      const r = await p.evaluate(inspect, [/タブ・(ノート|分岐|長い題|本体の編集欄)/.test(name) && !f.kb, /解除の窓/.test(name)]);
      reached += r.reached;
      if (!r.reached) problem(name, '調べる部品が 1 つも無い');
      // 検索の結果は、送らなくても 1 件目が見える
      if (name.startsWith('08')) {
        const seen = await p.evaluate(() => {
          const e = document.querySelector('.kinko-hit').getBoundingClientRect();
          return e.top + 40 <= Math.min(document.querySelector('.view-content').getBoundingClientRect().bottom, document.querySelector('.mobile-navbar').getBoundingClientRect().top);
        });
        if (!seen) problem(name, '1 件目の結果が、見える範囲に無い');
      }
      for (const b of r.bad) problem(name, b);
      if (!finding) await p.screenshot({ path: path.join(OUT, `${index + 1}_${name}.png`) });
    } catch (e) {
      problem(name, String(e.message).split('\n')[0]);
      state = '';
    }
  }
  // 入力欄に触れてキーボードが出た時、その欄とボタンが見える所に来る
  if (f.kb && screens.some(([name]) => name.startsWith('03'))) {
    for (const [scenario, field] of [['absent', '.kinko-new-pw .kinko-field:nth-child(1) input'], ['absent', '.kinko-new-pw .kinko-field:nth-child(2) input'], ['locked', '.kinko-pw-input']]) {
      await load(p, f, scenario);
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
}
/** 使い方: phone.mjs [app.css] [画面の番号の頭。5 なら 50〜59 だけ] */
const only = process.argv[3] ?? '';
async function runFrame(f, index) {
  const lines = [];
  const mine = SCREENS.filter(([name]) => name.startsWith(only) && (!f.windows || isWindow(name)));
  // 検索の画面は、ほかの画面の続きではないので、並べて動かす
  const groups = [mine.filter(([name]) => !name.includes('ページ内検索')), mine.filter(([name]) => name.includes('ページ内検索'))];
  await Promise.all(groups.filter((g) => g.length).map((g) => runScreens(f, index, g, lines)));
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
