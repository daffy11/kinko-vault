import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { webkit } from 'playwright-core';
import { startHarnessServer } from './serve.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SHOTS_DIR = path.join(__dirname, 'shots');

const VIEWPORTS = [
  { name: 'w1280', width: 1280, height: 800, mobile: false, hasTouch: false },
  { name: 'w420', width: 420, height: 800, mobile: false, hasTouch: false },
  { name: 'w390', width: 390, height: 844, mobile: true, hasTouch: true },
];

const THEMES = ['light', 'dark'];

function makeTinyPngBuffer() {
  // 1x1 青色の有効な PNG
  return Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  );
}

async function waitHarnessReady(page) {
  await page.waitForFunction(() => Boolean(window.__kinkoHarness), { timeout: 30_000 });
  await page.evaluate(() => window.__kinkoHarness.ready);
}

async function checkLayoutHealth(page, label, isTouch390) {
  return page.evaluate(
    ({ lbl, checkTouch }) => {
      const issues = [];
      const root = document.querySelector('.kinko-root');
      if (root) {
        if (root.scrollWidth > root.clientWidth + 2) {
          issues.push(`${lbl}: 横はみ出し root (${root.scrollWidth} > ${root.clientWidth})`);
        }
      }
      if (document.documentElement.scrollWidth > document.documentElement.clientWidth + 2) {
        issues.push(
          `${lbl}: 横はみ出し document (${document.documentElement.scrollWidth} > ${document.documentElement.clientWidth})`,
        );
      }

      const phase = window.__kinkoHarness?.getPhase();
      if (phase === 'unlocked') {
        const lockBtn = document.querySelector('.kinko-btn-lock');
        if (!lockBtn) {
          issues.push(`${lbl}: ロックボタンが存在しない`);
        } else {
          const r = lockBtn.getBoundingClientRect();
          if (r.width === 0 || r.height === 0 || r.right > window.innerWidth + 2 || r.top < -1) {
            issues.push(`${lbl}: ロックボタンが画面外 (${JSON.stringify(r)})`);
          }
          if (checkTouch && r.height < 43) {
            issues.push(`${lbl}: モバイルのロックボタン高さ不足 (${r.height}px)`);
          }
        }
      }
      return issues;
    },
    { lbl: label, checkTouch: isTouch390 },
  );
}

async function runFunctionalAndSecurityTests(browser, baseUrl) {
  console.log('=== 操作・安全試験（実中核）開始 ===');
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();

  const externalRequests = [];
  const pageErrors = [];
  const consoleLogs = [];

  page.on('request', (req) => {
    const u = req.url();
    if (!u.startsWith(baseUrl) && !u.startsWith('blob:') && !u.startsWith('data:')) {
      externalRequests.push(u);
    }
  });
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('console', (msg) => consoleLogs.push(msg.text()));

  try {
    // 1. 未作成 -> 修正#10（パスワード強度: 長さのみ判定）を確認してから作成
    await page.goto(`${baseUrl}/?scenario=absent&theme=light`, { waitUntil: 'domcontentloaded' });
    await waitHarnessReady(page);
    assert.equal(await page.evaluate(() => window.__kinkoHarness.getPhase()), 'absent');

    // #10: 11 文字 -> 短すぎます（使えません）、送信不可
    await page.fill('#kinko-create-pw1', 'short123456');
    await page.fill('#kinko-create-pw2', 'short123456');
    await page.check('.kinko-checkbox');
    assert.equal(await page.textContent('.kinko-strength-label'), '短すぎます（使えません）');
    assert.equal(await page.isDisabled('button[type="submit"]'), true);

    // #10: password1234 (12 文字) -> 「十分」ではなく「使えますが、もう少し長くしてください」
    await page.fill('#kinko-create-pw1', 'password1234');
    await page.fill('#kinko-create-pw2', 'password1234');
    assert.equal(await page.textContent('.kinko-strength-label'), '使えますが、もう少し長くしてください');
    assert.equal(await page.isDisabled('button[type="submit"]'), false);

    // #10: 20 文字以上 -> 長さは十分です（無作為に選んだ単語の場合）
    const testPw = 'cobalt-forest-lantern-kinko-2026';
    const secretText = '秘密テスト本文_KINKO_98765_平文漏えい検査';
    const noteName = '機密テストメモ.md';

    await page.fill('#kinko-create-pw1', testPw);
    await page.fill('#kinko-create-pw2', testPw);
    assert.equal(
      await page.textContent('.kinko-strength-label'),
      '長さは十分です（無作為に選んだ単語の場合）',
    );
    await page.click('button[type="submit"]');
    await page.waitForFunction(() => window.__kinkoHarness.getPhase() === 'unlocked', { timeout: 25_000 });
    console.log('[OK] 1. パスワード強度判定 (#10) と金庫の作成・解除が完了');

    // 2. 新規ノート作成 -> CodeMirror に入力 -> Ctrl/Cmd+S で保存
    await page.click('button:has-text("新規ノート")');
    await page.fill('.kinko-modal .kinko-input', noteName);
    await page.click('.kinko-modal button:has-text("作成")');
    await page.waitForSelector('.cm-content', { timeout: 10_000 });

    await page.click('.cm-content');
    await page.keyboard.insertText(`# テスト見出し\n\n${secretText}\n\n![](https://external.invalid/leak.png)`);
    await page.waitForFunction(
      () => document.querySelector('.kinko-save-status')?.getAttribute('data-status') === 'dirty',
    );
    await page.keyboard.press('Control+s');
    await page.waitForFunction(
      () => document.querySelector('.kinko-save-status')?.getAttribute('data-status') === 'saved',
      { timeout: 10_000 },
    );
    console.log('[OK] 2. ノート作成・編集・Ctrl+S 保存を確認');

    // プレビューで外部画像がブロックされネットワーク通信が 0 であることを確認
    await page.click('.kinko-note-view button:has-text("プレビュー")');
    await page.waitForSelector('.kinko-ext-img-blocked', { timeout: 10_000 });
    const blockedText = await page.textContent('.kinko-ext-img-blocked');
    assert.ok(blockedText && blockedText.includes('外部画像（読み込みません）'));
    assert.equal(externalRequests.length, 0, `外部通信が発生: ${externalRequests.join(', ')}`);
    console.log('[OK] 3. プレビューの外部画像遮断・外部通信ゼロを確認');

    // 3. 画像を取り込む -> 表示 -> Blob URL を取得
    const fileInput = page.locator('input[type="file"]:not([accept])');
    await fileInput.setInputFiles({
      name: 'upload-test.png',
      mimeType: 'image/png',
      buffer: makeTinyPngBuffer(),
    });

    await page.waitForSelector('.kinko-image-el', { timeout: 10_000 });
    const blobInfo = await page.evaluate(async () => {
      const img = document.querySelector('.kinko-image-el');
      if (!(img instanceof HTMLImageElement)) return null;
      await new Promise((r) => {
        if (img.complete) r(null);
        else img.onload = () => r(null);
      });
      const res = await fetch(img.src);
      return { url: img.src, naturalWidth: img.naturalWidth, ok: res.ok };
    });
    assert.ok(blobInfo && blobInfo.url.startsWith('blob:') && blobInfo.naturalWidth > 0 && blobInfo.ok);
    console.log('[OK] 4. 画像取り込みと Blob URL 表示を確認');

    // cover(true) の同期覆い確認
    const coverShown = await page.evaluate(() => {
      window.__kinkoHarness.setCover(true);
      const cov = document.querySelector('.kinko-cover');
      const visible = Boolean(cov && !cov.hasAttribute('hidden') && getComputedStyle(cov).display !== 'none');
      window.__kinkoHarness.setCover(false);
      return visible;
    });
    assert.equal(coverShown, true);
    console.log('[OK] 5. cover(true) の同期覆い表示を確認');

    // 4. ロック -> DOM に平文が無い・Blob URL が読めない・canvas が 0
    await page.click('.kinko-btn-lock');
    await page.waitForFunction(() => window.__kinkoHarness.getPhase() === 'locked', { timeout: 10_000 });

    const afterLock = await page.evaluate(
      async ({ targetBlobUrl, forbiddenStrings }) => {
        const bodyText = document.body.textContent || '';
        const leaked = forbiddenStrings.filter((s) => bodyText.includes(s));
        const canvases = [...document.querySelectorAll('canvas')].filter((c) => c.width > 0 || c.height > 0);
        const inputsNonEmpty = [...document.querySelectorAll('input, textarea')].filter(
          (i) => 'value' in i && i.value.length > 0,
        );
        let blobStillReadable = false;
        try {
          const r = await fetch(targetBlobUrl);
          blobStillReadable = r.ok;
        } catch {
          blobStillReadable = false;
        }
        return {
          leaked,
          nonZeroCanvases: canvases.length,
          inputsNonEmpty: inputsNonEmpty.length,
          blobStillReadable,
          localStorageKeys: Object.keys(localStorage).length,
        };
      },
      { targetBlobUrl: blobInfo.url, forbiddenStrings: [secretText, noteName, testPw, 'upload-test.png'] },
    );

    assert.deepEqual(afterLock.leaked, [], `ロック後の DOM に平文残留: ${afterLock.leaked.join(', ')}`);
    assert.equal(afterLock.nonZeroCanvases, 0, 'ロック後に幅/高さ > 0 の canvas が残留');
    assert.equal(afterLock.inputsNonEmpty, 0, 'ロック後に入力欄に値が残留');
    assert.equal(afterLock.blobStillReadable, false, 'ロック後も Blob URL が読めてしまう');
    assert.equal(afterLock.localStorageKeys, 0, 'localStorage に書き込みがある');
    console.log('[OK] 6. ロック後の同期 DOM 消去・Blob 無効化・localStorage 無使用を確認');

    // 5. 誤パスワードの失敗表示と入力欄クリア確認
    await page.fill('#kinko-unlock-pw', 'wrong-password-123');
    await page.click('button[type="submit"]');
    await page.waitForSelector('.kinko-alert-error:not([hidden])', { timeout: 20_000 });
    const pwAfterWrong = await page.inputValue('#kinko-unlock-pw');
    assert.equal(pwAfterWrong, '', 'パスワード入力欄が送信直後に空になっていない');
    console.log('[OK] 7. 誤パスワード時のエラー表示と入力欄クリアを確認');

    // 6. 正パスワードで解除 -> ノート内容が残っていることを確認
    await page.fill('#kinko-unlock-pw', testPw);
    await page.click('button[type="submit"]');
    await page.waitForFunction(() => window.__kinkoHarness.getPhase() === 'unlocked', { timeout: 25_000 });

    await page.evaluate((name) => window.__kinkoHarness.openItemByName(name), noteName);
    await page.waitForSelector('.cm-content', { timeout: 10_000 });
    const restoredText = await page.textContent('.cm-content');
    assert.ok(
      restoredText && restoredText.includes(secretText),
      `ロック解除後にノート内容が残っていない (got: ${restoredText})`,
    );
    console.log('[OK] 8. ロック解除後のノート内容保持を確認');

    // 7. demo シナリオで PDF canvas・secret カード・分岐統合・rollback 警告消し・全再暗号化を確認
    await page.goto(`${baseUrl}/?scenario=demo&theme=light`, { waitUntil: 'domcontentloaded' });
    await waitHarnessReady(page);

    // secret カードの表示・コピー（PC 30 秒カウントダウン）
    await page.evaluate(() => window.__kinkoHarness.openItemByName('アカウントと秘密メモ.md'));
    await page.waitForSelector('.kinko-note-view button:has-text("プレビュー")');
    await page.click('.kinko-note-view button:has-text("プレビュー")');
    await page.waitForSelector('.kinko-secret-card', { timeout: 10_000 });
    await page.click('.kinko-secret-row >> nth=0 >> button:has-text("表示")');
    const revealed = await page.textContent('.kinko-secret-row >> nth=0 >> .kinko-secret-val');
    assert.equal(revealed, 'kinko-user-2026');
    await page.click('.kinko-secret-row >> nth=0 >> button:has-text("コピー")');
    await page.waitForFunction(() => {
      const txt = document.querySelector('.kinko-secret-countdown')?.textContent || '';
      return txt.includes('秒で消去');
    });
    console.log('[OK] 9. secret カードの表示・コピー（自動消去秒数表示）を確認');

    // PDF の canvas 描画・重なりなし・140% 拡大時の縦横比維持 (#14) を確認
    await page.evaluate(() => window.__kinkoHarness.openItemByName('賃貸契約書サンプル.pdf'));
    await page.waitForFunction(() => {
      const canvases = [...document.querySelectorAll('.kinko-pdf-canvas')];
      return canvases.length >= 2 && canvases.every((c) => c instanceof HTMLCanvasElement && c.width > 0 && c.height > 0);
    }, { timeout: 20_000 });

    const pdfOverlap = await page.evaluate(() => {
      const slots = [...document.querySelectorAll('.kinko-pdf-page-slot')].map((el) => el.getBoundingClientRect());
      for (let i = 0; i < slots.length - 1; i++) {
        if (slots[i].bottom > slots[i + 1].top + 0.5) {
          return { overlapped: true, a: slots[i], b: slots[i + 1] };
        }
      }
      return { overlapped: false, count: slots.length };
    });
    assert.equal(pdfOverlap.overlapped, false, `PDF ページ枠が重なっている: ${JSON.stringify(pdfOverlap)}`);

    // 140% へ拡大（100% -> 120% -> 140%）して縦横比が元のページ (612 / 792) と 1% 以内で一致することを確認
    await page.click('.kinko-viewer-toolbar button[aria-label="拡大"]');
    await page.click('.kinko-viewer-toolbar button[aria-label="拡大"]');
    await page.waitForFunction(() => document.querySelector('.kinko-zoom-label')?.textContent === '140%');
    await page.waitForTimeout(350);
    const pdfZoomCheck = await page.evaluate(() => {
      const c = document.querySelector('.kinko-pdf-canvas');
      if (!(c instanceof HTMLCanvasElement)) return null;
      const r = c.getBoundingClientRect();
      const expectedRatio = 612 / 792;
      const actualRatio = r.width / Math.max(1, r.height);
      const diffPct = Math.abs(actualRatio - expectedRatio) / expectedRatio;
      const slots = [...document.querySelectorAll('.kinko-pdf-page-slot')].map((el) => el.getBoundingClientRect());
      let overlapped = false;
      for (let i = 0; i < slots.length - 1; i++) {
        if (slots[i].bottom > slots[i + 1].top + 0.5) overlapped = true;
      }
      return { width: r.width, height: r.height, actualRatio, expectedRatio, diffPct, overlapped };
    });
    assert.ok(pdfZoomCheck && pdfZoomCheck.width > 0 && pdfZoomCheck.height > 0);
    assert.equal(pdfZoomCheck.overlapped, false, '140% 拡大時に PDF ページ枠が重なっている');
    assert.ok(
      pdfZoomCheck.diffPct <= 0.01,
      `140% 拡大時の縦横比ずれが大きい: ${JSON.stringify(pdfZoomCheck)}`,
    );
    console.log('[OK] 10. PDF の canvas 描画・非重複・140% 拡大時の縦横比維持 (#14) を確認');

    // #2: CRLF 改行の保持と、開いただけでは未保存にならないことの確認
    const crlfName = 'CRLF保持テスト.md';
    await page.evaluate(async (name) => {
      const svc = window.__kinkoHarness.getService();
      await svc.createFile(null, name, 'text/markdown', new TextEncoder().encode('一行目\r\n二行目\r\n'));
      window.__kinkoHarness.openItemByName(name);
    }, crlfName);
    await page.waitForFunction(
      () => document.querySelector('.kinko-save-status')?.getAttribute('data-status') === 'saved',
      { timeout: 10_000 },
    );
    await page.click('.cm-content');
    await page.keyboard.insertText('追記');
    await page.keyboard.press('Control+s');
    await page.waitForFunction(
      () => document.querySelector('.kinko-save-status')?.getAttribute('data-status') === 'saved',
      { timeout: 10_000 },
    );
    const savedCrlf = await page.evaluate(async (name) => {
      const svc = window.__kinkoHarness.getService();
      const it = svc.items().find((x) => x.name === name);
      return it ? await svc.readText(it.id) : '';
    }, crlfName);
    assert.ok(savedCrlf.includes('\r\n'), `CRLF が失われた: ${JSON.stringify(savedCrlf)}`);
    assert.ok(!savedCrlf.replace(/\r\n/g, '').includes('\n'), '単独 LF が混入した');
    console.log('[OK] 11. CRLF 開き直後の保存済み維持と編集保存時の CRLF 保持 (#2) を確認');

    // #3: 未保存変更が無い時は同期の新しい版を自動読込（帯なし）、未保存時は帯表示で編集保持
    await page.evaluate(() => window.__kinkoHarness.openItemByName('移行チェックリスト.md'));
    await page.waitForFunction(
      () => document.querySelector('.kinko-save-status')?.getAttribute('data-status') === 'saved',
      { timeout: 10_000 },
    );
    await page.evaluate(() =>
      window.__kinkoHarness.pushRemoteEdit('移行チェックリスト.md', '# 移行チェックリスト\n\n同期で届いた最新版_AUTO_RELOAD'),
    );
    await page.waitForFunction(
      () => (document.querySelector('.cm-content')?.textContent || '').includes('同期で届いた最新版_AUTO_RELOAD'),
      { timeout: 10_000 },
    );
    const bannerHiddenWhenClean = await page.evaluate(() => {
      const b = document.querySelector('.kinko-inline-banner.kinko-alert-info');
      return Boolean(b && b.hasAttribute('hidden'));
    });
    assert.equal(bannerHiddenWhenClean, true, '未保存が無いのに外部更新バナーが出た');

    // 未保存入力ありの状態で同期更新が来たら帯が出て編集中テキストが守られる
    await page.click('.cm-content');
    await page.keyboard.insertText('ローカル未保存編集');
    await page.waitForFunction(
      () => document.querySelector('.kinko-save-status')?.getAttribute('data-status') === 'dirty',
    );
    await page.evaluate(() =>
      window.__kinkoHarness.pushRemoteEdit('移行チェックリスト.md', '# 移行チェックリスト\n\n別の端末からのさらに新しい版'),
    );
    await page.waitForSelector('.kinko-inline-banner.kinko-alert-info:not([hidden])', { timeout: 10_000 });
    const dirtyPreserved = await page.textContent('.cm-content');
    assert.ok(dirtyPreserved && dirtyPreserved.includes('ローカル未保存編集'), '未保存の編集が差し替えられた');
    // テスト終了前に破棄してきれいな状態へ戻す（以降の遷移で保存されないよう新しい版を読み直す）
    await page.click('.kinko-inline-banner.kinko-alert-info button:has-text("新しい版を読み直す")');
    await page.waitForFunction(
      () => document.querySelector('.kinko-save-status')?.getAttribute('data-status') === 'saved',
    );
    console.log('[OK] 12. 同期更新の自動読込と未保存時の保護バナー (#3) を確認');

    // #8 & #9: 標準 Markdown ![](写真.png)・[名前](メモ.md)・壊れた % 文字列・裸の https:// リンク
    const linkTestName = 'リンクと画像解決テスト.md';
    await page.evaluate(async (name) => {
      const svc = window.__kinkoHarness.getService();
      const body = [
        '標準画像: ![](パスポート写し.png)',
        '標準リンク: [チェックリストへ](移行チェックリスト.md)',
        '存在しないリンク: [[存在しない極秘ノート名_XYZ]]',
        '壊れたパーセント: [壊れ](%E0%A4%A) [[%E0%A4%A]]',
        '裸URL: https://example.org/kinko-bare',
      ].join('\n\n');
      await svc.createFile(null, name, 'text/markdown', new TextEncoder().encode(body));
      window.__kinkoHarness.openItemByName(name);
    }, linkTestName);
    await page.waitForSelector('.kinko-note-view button:has-text("プレビュー")');
    await page.click('.kinko-note-view button:has-text("プレビュー")');
    await page.waitForSelector('.kinko-embed-img', { timeout: 10_000 });
    const stdImgLoaded = await page.evaluate(() => {
      const img = document.querySelector('.kinko-embed-img');
      return img instanceof HTMLImageElement && img.src.startsWith('blob:');
    });
    assert.equal(stdImgLoaded, true, '![](パスポート写し.png) が金庫内 blob で表示されない');

    // 裸の URL が linkify され openExternal へ渡ることを確認 (#9)
    await page.click('.kinko-md-body a:has-text("https://example.org/kinko-bare")');
    assert.equal(
      await page.evaluate(() => window.__kinkoHarness.getLastExternalUrl()),
      'https://example.org/kinko-bare',
    );

    // #1: 存在しないリンククリック・フォルダー作成・書き出し・復元で通知に名前が出ないことを確認
    await page.evaluate(() => window.__kinkoHarness.clearNotices());
    await page.click('.kinko-md-body a:has-text("存在しない極秘ノート名_XYZ")');

    // 標準リンク [チェックリストへ](移行チェックリスト.md) で金庫内ノートが開くことを確認 (#8)
    await page.click('.kinko-md-body a:has-text("チェックリストへ")');
    await page.waitForFunction(
      () => document.querySelector('.kinko-detail-title')?.textContent === '移行チェックリスト.md',
      { timeout: 10_000 },
    );

    // フォルダー作成・書き出し・復元でも通知に項目名が出ないことを確認 (#1)
    const secretFolderName = '極秘フォルダー名_ABC';
    await page.click('button:has-text("フォルダー")');
    await page.fill('.kinko-modal .kinko-input', secretFolderName);
    await page.click('.kinko-modal button:has-text("作成")');
    await page.waitForTimeout(200);

    await page.click('.kinko-note-view button:has-text("書き出し")');
    await page.click('.kinko-modal button:has-text("平文のまま書き出す")');
    await page.waitForTimeout(200);

    await page.click('.kinko-segmented button:has-text("ごみ箱")');
    await page.waitForSelector('.kinko-trash-row button:has-text("復元")', { timeout: 10_000 });
    await page.click('.kinko-trash-row >> nth=0 >> button:has-text("復元")');
    await page.waitForTimeout(200);

    const leakedInNotices = await page.evaluate(
      (forbidden) => {
        const notices = window.__kinkoHarness.getAllNotices();
        return notices.filter((n) => forbidden.some((w) => n.includes(w)));
      },
      ['存在しない極秘ノート名_XYZ', secretFolderName, '移行チェックリスト.md', '古い下書き.md'],
    );
    assert.deepEqual(leakedInNotices, [], `host.notice に名前が含まれた: ${leakedInNotices.join(' | ')}`);
    console.log('[OK] 13. 標準Markdown解決・裸URL (#8/#9) と通知に名前が出ないこと (#1) を確認');

    // rollback 警告の発生と「承知した（この警告を消す）」ボタン確認
    await page.evaluate(() => window.__kinkoHarness.triggerRollbackScenario());
    await page.evaluate(() => window.__kinkoHarness.openSettings());
    await page.waitForSelector('button:has-text("承知した（この警告を消す）")', { timeout: 10_000 });
    await page.click('button:has-text("承知した（この警告を消す）")');
    await page.waitForFunction(
      () => !document.querySelector('button')?.textContent?.includes('承知した（この警告を消す）') &&
        document.querySelectorAll('.kinko-warn-item').length === 0,
    );
    console.log('[OK] 14. rollback 警告の表示と dismissRollback() を確認');

    // iPhone (mobile=1) で copySecret が 0 を返した時の案内文確認
    await page.goto(`${baseUrl}/?scenario=demo&theme=light&mobile=1`, { waitUntil: 'domcontentloaded' });
    await waitHarnessReady(page);
    await page.evaluate(() => window.__kinkoHarness.openItemByName('アカウントと秘密メモ.md'));
    await page.click('.kinko-note-view button:has-text("プレビュー")');
    await page.waitForSelector('.kinko-secret-card', { timeout: 10_000 });
    await page.click('.kinko-secret-row >> nth=0 >> button:has-text("コピー")');
    await page.waitForFunction(() => {
      const txt = document.querySelector('.kinko-secret-countdown')?.textContent || '';
      return txt.includes('自動では消えません');
    });
    console.log('[OK] 15. iPhone (copySecret=0) 時の手動消去案内を確認');

    // スマホの検索: 名前・フォルダー・本文、抜粋、確定でキーボードを閉じる、フォルダーの結果から一覧へ戻る
    const names = () => page.locator('.kinko-tree-row .kinko-tree-name').allTextContents();
    const search = async (q) => {
      await page.fill('.kinko-search-input', q);
      await page.waitForFunction(() => /^\d+ 件$/.test(document.querySelector('.kinko-search-status')?.textContent ?? ''), null, { timeout: 5000 });
      await page.waitForTimeout(300);
    };
    await page.setViewportSize({ width: 390, height: 844 });
    await page.click('.kinko-back-btn');
    await search('銀行　ろぐいん');
    assert.deepEqual(await names(), ['アカウントと秘密メモ.md']);
    assert.equal(await page.textContent('.kinko-tree-excerpt'), '銀行ログインID: ••••••', '秘密欄の値が、検索結果に出た');
    assert.equal(await page.isVisible('.kinko-sidebar-actions'), false, '探している間は、結果に場所を譲る');
    await page.press('.kinko-search-input', 'Enter');
    assert.equal(await page.evaluate(() => document.activeElement?.matches('.kinko-search-input')), false, '確定してもキーボードが閉じない');
    await page.focus('.kinko-search-input');
    await page.evaluate(() => {
      const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true });
      Object.defineProperty(enter, 'keyCode', { value: 229 });
      document.querySelector('.kinko-search-input').dispatchEvent(enter);
    });
    assert.equal(await page.evaluate(() => document.activeElement?.matches('.kinko-search-input')), true, '変換の確定で、キーボードが閉じた');
    await page.setViewportSize({ width: 390, height: 300 });
    await search('m');
    await page.evaluate(() => (document.querySelector('.kinko-sidebar-inner').scrollTop = 200));
    await search('契約');
    assert.equal(await page.evaluate(() => document.querySelector('.kinko-sidebar-inner').scrollTop), 0, '語を変えても、前の位置が残った');
    await page.setViewportSize({ width: 390, height: 844 });
    assert.deepEqual(await names(), ['契約', '賃貸契約書サンプル.pdf']);
    await page.click('.kinko-tree-row[data-kind="folder"] .kinko-tree-main');
    assert.equal(await page.inputValue('.kinko-search-input'), '');
    assert.ok((await names()).includes('賃貸契約書サンプル.pdf'), 'フォルダーの場所が開いていない');
    assert.equal(await page.isVisible('.kinko-search-status'), false);
    // 一覧を下へ送ってから項目を開き、戻っても同じ位置
    await page.setViewportSize({ width: 390, height: 460 });
    const top = () => page.evaluate(() => document.querySelector('.kinko-sidebar-inner').scrollTop);
    const pressed = await page.evaluate(() => {
      const box = document.querySelector('.kinko-sidebar-inner');
      box.scrollTop = 220;
      [...document.querySelectorAll('.kinko-tree-row')].find((r) => r.textContent.includes('音声メモ.wav')).querySelector('.kinko-tree-main').click();
      return box.scrollTop;
    });
    assert.equal(pressed, 220, '押しただけで一覧が動いた');
    await page.waitForSelector('.kinko-audio-player');
    await page.click('.kinko-back-btn');
    assert.equal(await top(), 220, '一覧の位置が戻らない');
    console.log('[OK] 16. スマホの検索・秘密欄の伏せ字・フォルダーへの移動・一覧の位置の保持を確認');

    // console / 外部通信 / ページエラー検査
    assert.equal(externalRequests.length, 0, `外部通信あり: ${externalRequests.join(', ')}`);
    assert.equal(pageErrors.length, 0, `ページエラーあり: ${pageErrors.join(' | ')}`);
    for (const logLine of consoleLogs) {
      assert.ok(!logLine.includes(secretText), 'console に平文が出力された');
      assert.ok(!logLine.includes(testPw), 'console にパスワードが出力された');
    }
    console.log('[OK] 17. console 平文ゼロ・ページエラーゼロ・外部通信ゼロを確認');
  } finally {
    await context.close();
  }
}

async function captureAllVisualShots(browser, baseUrl) {
  console.log('=== 視覚検証スクリーンショット撮影開始 ===');
  await fs.mkdir(SHOTS_DIR, { recursive: true });
  const shotFiles = [];
  const allLayoutIssues = [];

  await Promise.all(
    VIEWPORTS.flatMap((vp) => THEMES.map((theme) => [vp, theme])).map(async ([vp, theme]) => {
      const tag = `${theme}_${vp.name}`;
      const context = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
        hasTouch: vp.hasTouch,
        isMobile: vp.mobile,
      });
      const page = await context.newPage();
      const pageErrors = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      const take = async (screenName) => {
        const filename = `${screenName}_${tag}.png`;
        const fullPath = path.join(SHOTS_DIR, filename);
        await page.waitForTimeout(180);
        const issues = await checkLayoutHealth(page, `${screenName}/${tag}`, vp.width <= 390);
        allLayoutIssues.push(...issues);
        await page.screenshot({ path: fullPath });
        shotFiles.push(filename);
      };

      try {
        const qMobile = vp.mobile ? '&mobile=1' : '';

        // 1. 未作成画面
        await page.goto(`${baseUrl}/?scenario=absent&theme=${theme}${qMobile}`, { waitUntil: 'domcontentloaded' });
        await waitHarnessReady(page);
        await page.fill('#kinko-create-pw1', 'autumn river lantern pocket');
        await page.fill('#kinko-create-pw2', 'autumn river lantern pocket');
        await take('01_absent');

        // 2. ロック中画面
        await page.goto(`${baseUrl}/?scenario=locked&theme=${theme}${qMobile}`, { waitUntil: 'domcontentloaded' });
        await waitHarnessReady(page);
        await take('02_locked');

        // 3〜6. デモ金庫（一覧・ノート編集・ノートプレビュー・画像・PDF・音声・その他・分岐統合・履歴）
        await page.goto(`${baseUrl}/?scenario=demo&theme=${theme}${qMobile}`, { waitUntil: 'domcontentloaded' });
        await waitHarnessReady(page);

        // 3. 一覧（ツリー・分岐/迷子/同期待ちバッジ）
        await take('03_list');

        // 4a. ノート編集 (CodeMirror 6)
        await page.evaluate(() => window.__kinkoHarness.openItemByName('アカウントと秘密メモ.md'));
        await page.waitForSelector('.cm-content', { timeout: 15_000 });
        await take('04a_note_edit');

        // 4b. ノートプレビュー（埋め込み画像・外部画像遮断・secret カード）
        await page.click('.kinko-note-view button:has-text("プレビュー")');
        await page.waitForSelector('.kinko-embed-img', { timeout: 15_000 });
        await page.waitForSelector('.kinko-secret-card', { timeout: 10_000 });
        await take('04b_note_preview');

        // 5a. 画像ビューア
        await page.evaluate(() => window.__kinkoHarness.openItemByName('パスポート写し.png'));
        await page.waitForSelector('.kinko-image-el', { timeout: 15_000 });
        await take('05a_image');

        // 5b. PDF ビューア (pdf.js canvas)
        await page.evaluate(() => window.__kinkoHarness.openItemByName('賃貸契約書サンプル.pdf'));
        await page.waitForFunction(() => {
          const c = document.querySelector('.kinko-pdf-canvas');
          return c instanceof HTMLCanvasElement && c.width > 0 && c.height > 0;
        }, { timeout: 20_000 });
        await take('05b_pdf');

        // 5c. その他ファイル（平文書き出し）
        await page.evaluate(() => window.__kinkoHarness.openItemByName('秘密鍵バックアップ.bin'));
        await page.waitForSelector('.kinko-generic-card', { timeout: 10_000 });
        await take('05c_other_file');

        // 5d. 音声ファイル（Blob URL プレーヤー）
        await page.evaluate(() => window.__kinkoHarness.openItemByName('音声メモ.wav'));
        await page.waitForSelector('.kinko-audio-player', { timeout: 10_000 });
        await take('05d_audio');

        // 6a. 分岐の統合（実中核 2 端末分岐）
        await page.evaluate(() => window.__kinkoHarness.openItemByName('共同編集メモ.md'));
        await page.waitForSelector('button:has-text("分岐を統合")', { timeout: 10_000 });
        await page.click('button:has-text("分岐を統合")');
        await page.waitForSelector('.kinko-merge-grid', { timeout: 15_000 });
        await take('06a_merge');

        // 6b. 版の履歴
        await page.evaluate(() => window.__kinkoHarness.openItemByName('移行チェックリスト.md'));
        await page.waitForSelector('.kinko-note-view button:has-text("履歴")', { timeout: 10_000 });
        await page.click('.kinko-note-view button:has-text("履歴")');
        await page.waitForSelector('.kinko-history-layout', { timeout: 10_000 });
        await take('06b_history');

        // 7a. 設定上部（実中核で全再暗号化＋前の世代の未取り込み変更＋警告一覧）
        await page.goto(`${baseUrl}/?scenario=reencrypt&theme=${theme}${qMobile}`, { waitUntil: 'domcontentloaded' });
        await waitHarnessReady(page);
        await page.evaluate(() => window.__kinkoHarness.openSettings());
        await page.waitForSelector('.kinko-warn-item', { timeout: 15_000 });
        await take('07a_settings_warnings');

        // 7b. 設定下部（全再暗号化と前の世代の取り込み・削除）
        await page.evaluate(() => {
          const body = document.querySelector('.kinko-subview-body');
          if (body) body.scrollTop = body.scrollHeight;
        });
        await take('07b_settings_reencrypt');

        // 8. 覆い (cover) の表示
        await page.evaluate(() => window.__kinkoHarness.setCover(true));
        await take('08_cover');

        if (pageErrors.length > 0) {
          allLayoutIssues.push(`pageerror (${tag}): ${pageErrors.join(' | ')}`);
        }
      } finally {
        await context.close();
      }
    }),
  );

  console.log(`撮影完了: ${shotFiles.length} 枚 (${SHOTS_DIR})`);
  if (allLayoutIssues.length > 0) {
    console.log('レイアウト検査の指摘:');
    for (const issue of allLayoutIssues) console.log(`  - ${issue}`);
  } else {
    console.log('レイアウト検査: 横はみ出し・ロックボタン視認・タッチ領域すべて問題なし');
  }
  return { shotFiles, allLayoutIssues };
}

const server = await startHarnessServer(0);
let browser;
try {
  browser = await webkit.launch({ headless: true });
  // 引数に 操作 か 撮影 を渡すと、片方だけ動かす
  const only = process.argv[2];
  if (only !== '撮影') await runFunctionalAndSecurityTests(browser, server.baseUrl);
  if (only !== '操作') {
    const { allLayoutIssues } = await captureAllVisualShots(browser, server.baseUrl);
    if (allLayoutIssues.length > 0) process.exitCode = 1;
  }
} finally {
  if (browser) await browser.close();
  await server.close();
}
