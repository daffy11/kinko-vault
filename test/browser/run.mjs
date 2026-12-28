// プラグイン全体（main.ts・画面・Worker での 64 MiB の鍵導出）を、隔離したブラウザーで通しで試す。
// 使い方: PLAYWRIGHT_BROWSERS_PATH=... node test/browser/run.mjs [webkit|chromium]
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import esbuild from 'esbuild';
import * as pw from 'playwright-core';
import { kdfWorker } from '../../esbuild.config.mjs';

const built = await esbuild.build({
  entryPoints: ['test/browser/page.ts'],
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  alias: { obsidian: './test/browser/obsidian-stub.ts' },
  plugins: [kdfWorker],
  logLevel: 'error',
});
const js = built.outputFiles[0].text;
const server = http.createServer((q, r) => {
  if (q.url === '/page.js') return r.setHeader('content-type', 'text/javascript').end(js);
  if (q.url === '/styles.css') return r.setHeader('content-type', 'text/css').end(existsSync('styles.css') ? readFileSync('styles.css') : '');
  r.setHeader('content-type', 'text/html; charset=utf-8').end('<!doctype html><link rel=stylesheet href=/styles.css><body><script src=/page.js></script>');
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const url = `http://localhost:${server.address().port}/`;
let failed = 0;

async function run(name) {
  const browser = await pw[name].launch();
  const page = await browser.newPage();
  const problems = [];
  page.on('pageerror', (e) => problems.push('pageerror ' + e.message));
  page.on('console', (m) => m.type() === 'error' && problems.push('console ' + m.text()));
  const outside = [];
  page.on('request', (r) => !r.url().startsWith(url) && !/^(blob|data):/.test(r.url()) && outside.push(r.url()));
  const step = async (label, fn) => {
    try {
      const extra = await fn();
      console.log(`ok   ${name}: ${label}${extra ? ` — ${extra}` : ''}`);
    } catch (e) {
      failed++;
      console.log(`FAIL ${name}: ${label}\n     ${String(e.message).split('\n').slice(0, 12).join('\n     ')}`);
    }
  };
  await page.goto(url);

  await step('読み込みと、金庫の画面を開く', () =>
    page.evaluate(async () => {
      const app = (globalThis.app = new FakeApp());
      const p = (globalThis.plugin = new KinkoPlugin(app));
      p.data = { hideSeconds: 60 };
      await p.onload();
      await p.activate();
      if (p.service.phase() !== 'absent') throw new Error(p.service.phase());
    }));
  await step('入口: リボン・設定の中のボタン・ファイルの長押しから、金庫だけを開く', () =>
    page.evaluate(async () => {
      const wait = () => new Promise((r) => setTimeout(r, 20));
      const close = () => app.leaves.splice(0).forEach((l) => (void l.view.onClose(), l.view.contentEl.remove()));
      const check = async (label, press) => {
        close();
        press();
        await wait();
        if (app.leaves.length !== 1 || !app.leaves[0].view.contentEl.querySelector('.kinko-auth-box')) throw new Error(`${label} で開かない`);
        press();
        await wait();
        if (app.leaves.length !== 1) throw new Error(`${label} を 2 度押すと、2 つ開く`);
      };
      const [icon, ...more] = plugin.ribbon;
      if (more.length || icon.icon !== 'vault' || icon.title !== '金庫を開く') throw new Error(JSON.stringify(plugin.ribbon));
      await check('リボン', icon.click);
      const [tab] = plugin.tabs;
      tab.display();
      const button = tab.containerEl.querySelector('button');
      if (button.textContent !== '金庫を開く') throw new Error('設定の先頭に無い');
      await check('設定', () => button.click());
      if (app.setting.closed !== 2) throw new Error('設定の画面を閉じていない');
      const touched = [];
      const menu = new Menu();
      app.workspace.trigger('file-menu', menu, new Proxy({}, { get: (_, k) => touched.push(k) }));
      if (menu.items.map((i) => i.title).join() !== '金庫を開く') throw new Error('長押しの表に無い');
      await check('長押し', menu.items[0].click);
      if (touched.length) throw new Error('選んだファイルを見ている');
    }));
  await step('Worker で Argon2id 64 MiB を計算して作成する', async () => {
    const r = await page.evaluate(async () => {
      const made = [];
      const W = Worker;
      globalThis.Worker = class extends W {
        constructor(...a) {
          super(...a);
          made.push(this);
        }
      };
      const t = performance.now();
      await plugin.service.create('correct horse battery staple');
      const ms = Math.round(performance.now() - t);
      globalThis.Worker = W;
      return { ms, workers: made.length, onPage: !!globalThis.kinkoKdf };
    });
    assert.deepEqual([r.workers, r.onPage], [1, false]);
    return `${r.ms} ms`;
  });
  await step('保存・ロック・解除・読み直し', () =>
    page.evaluate(async () => {
      const s = plugin.service;
      globalThis.dir = await s.createFolder(null, 'PLAINNAME');
      globalThis.id = await s.createFile(dir, 'PLAINNOTE.md', null, new TextEncoder().encode('PLAINBODY'));
      globalThis.big = await s.createFile(null, 'big.bin', null, new Uint8Array(9_000_000).fill(5));
      if (!(await plugin.lock())) throw new Error('ロックできない');
      await s.unlock('correct horse battery staple');
      if ((await s.readText(id)) !== 'PLAINBODY') throw new Error('内容が違う');
      const b = await s.read(big);
      if (b.length !== 9_000_000 || b.some((x) => x !== 5)) throw new Error('大きなファイルが違う');
      if (![...app.adapter.files.keys()].every((k) => k.startsWith('Kinko/'))) throw new Error('金庫の外に書いた');
      const everything = [...app.adapter.files].map(([k, v]) => k + new TextDecoder('latin1').decode(v)).join() + [...app.store].join() + JSON.stringify(plugin.data);
      if (everything.includes('PLAIN')) throw new Error('平文が残った');
    }));
  await step('Worker を作れない環境でも、同じ鍵になる', () =>
    page.evaluate(async () => {
      await plugin.lock();
      const W = Worker;
      globalThis.Worker = class {
        constructor() {
          throw new Error('CSP');
        }
      };
      try {
        await plugin.service.unlock('correct horse battery staple');
      } finally {
        globalThis.Worker = W;
      }
      if (!globalThis.kinkoKdf) throw new Error('代わりの経路を通っていない');
    }));
  await step('画面を離れると覆い、設定時間を過ぎて戻るとロックする', () =>
    page.evaluate(async () => {
      let hidden = false;
      Object.defineProperty(document, 'hidden', { get: () => hidden, configurable: true });
      const fire = (h) => ((hidden = h), document.dispatchEvent(new Event('visibilitychange')));
      const calls = [];
      const ui = app.leaves[0].view.ui;
      const cover = ui.cover.bind(ui);
      ui.cover = (on) => (calls.push([on, plugin.service.phase()].join()), cover(on));
      fire(true);
      fire(false);
      await new Promise((r) => setTimeout(r, 50));
      if (plugin.service.phase() !== 'unlocked') throw new Error('すぐ戻ったのにロックした');
      const now = Date.now;
      fire(true);
      Date.now = () => now() + 61_000;
      fire(false);
      await new Promise((r) => setTimeout(r, 100));
      Date.now = now;
      const want = 'true,unlocked|false,unlocked|true,unlocked|false,locked';
      if (calls.join('|') !== want) throw new Error(calls.join('|'));
      if (/PLAIN/.test(document.documentElement.outerHTML)) throw new Error('DOM に平文が残った');
    }));
  await step('手でロックする時に保存できなければ、中止して知らせる。自動の時は、退避して必ずロックする', () =>
    page.evaluate(async () => {
      await plugin.service.unlock('correct horse battery staple');
      const ui = app.leaves[0].view.ui;
      const flush = ui.flush;
      ui.flush = async () => {
        throw new Error('ENOSPC');
      };
      const ok = await plugin.lock();
      ui.flush = flush;
      if (ok || plugin.service.phase() !== 'unlocked' || !notices.at(-1)?.includes('ロックしていません')) throw new Error('中止していない');

      // 書きかけのまま、金庫のフォルダーへ書けなくなった
      const until = async (f) => {
        for (let i = 0; i < 300 && !f(); i++) await new Promise((r) => setTimeout(r, 30));
        if (!f()) throw new Error('待っても変わらない: ' + f);
      };
      ui.open(id);
      await until(() => document.querySelector('.kinko-prose'));
      ui.commands()['toggle-mode']();
      await until(() => document.querySelector('.cm-content'));
      document.querySelector('.cm-content').focus();
      document.execCommand('insertText', false, 'PLAIN 書きかけ ');
      await until(() => document.querySelector('.kinko-save').dataset.status === 'dirty');
      app.adapter.failWrites = true;
      if (!(await plugin.lock(true)) || plugin.service.phase() !== 'locked') throw new Error('自動ロックが止まった');
      app.adapter.failWrites = false;
      if (/PLAIN/.test([...app.store].join() + document.documentElement.outerHTML)) throw new Error('退避に平文が残った');
      if (!JSON.stringify([...app.store]).includes('drafts')) throw new Error('退避していない');
      await plugin.service.unlock('correct horse battery staple');
      await until(() => notices.some((n) => n.includes('前回保存できなかった書きかけを 1 件')));
      if ((await plugin.service.readText(id)) !== 'PLAIN 書きかけ PLAINBODY') throw new Error(await plugin.service.readText(id));
      await plugin.service.write(id, plugin.service.item(id).revId, new TextEncoder().encode('PLAINBODY'));
    }));
  await step('同期で届いたファイルを、操作なしで一覧に出す', () =>
    page.evaluate(async () => {
      const other = new FakeApp();
      other.adapter.files = new Map(app.adapter.files);
      other.adapter.dirs = new Set(app.adapter.dirs);
      const p = new KinkoPlugin(other);
      await p.onload();
      await p.service.unlock('correct horse battery staple');
      await p.service.createFile(null, 'から届いた.md', null, new Uint8Array([65]));
      for (const d of other.adapter.dirs) app.adapter.dirs.add(d);
      for (const [k, v] of other.adapter.files)
        if (!app.adapter.files.has(k)) {
          app.adapter.files.set(k, v);
          app.vault.trigger('create', { path: k });
        }
      p.onunload();
      await new Promise((r) => setTimeout(r, 2000));
      if (!plugin.service.items().some((i) => i.name === 'から届いた.md')) throw new Error('出てこない');
      if (plugin.service.warnings().length) throw new Error(JSON.stringify(plugin.service.warnings()));
    }));
  await step('画面で編集して保存し、同期の新しい版は自動で読み直し、分岐では自分の文を保つ', async () => {
    const editor = page.locator('.cm-content');
    const shown = (text) => page.waitForFunction((t) => document.querySelector('.cm-content')?.textContent.includes(t), text, { timeout: 5000 });
    await page.evaluate(() => app.leaves[0].view.ui.open(id));
    await page.waitForSelector('.kinko-prose');
    await page.evaluate(() => app.leaves[0].view.scope.keys.get('Mod+e')());
    await shown('PLAINBODY');
    await editor.click();
    await page.keyboard.press('Control+End');
    await page.keyboard.insertText(' 編集1');
    await page.keyboard.press('Control+s');
    await page.waitForFunction(() => document.querySelector('.kinko-save')?.dataset.status === 'saved');
    const put = (from, text) =>
      page.evaluate(async ([f, t]) => {
        globalThis.older = plugin.service.item(id).revId;
        await plugin.service.write(id, f ?? older, new TextEncoder().encode(t));
      }, [from, text]);
    const before = await page.evaluate(() => plugin.service.item(id).revId);
    await put(null, 'PLAIN 別端末の新しい版');
    await shown('別端末の新しい版');
    await put(before, 'PLAIN 枝分かれした版');
    await page.waitForTimeout(300);
    const text = await editor.textContent();
    assert.ok(text.includes('別端末の新しい版') && !text.includes('枝分かれ'), text);
    assert.equal(await page.evaluate(() => plugin.service.item(id).conflict), true);
    await editor.click();
    await page.keyboard.press('Control+End');
    await page.keyboard.insertText(' 編集2');
    await page.click('.kinko-list-top [aria-label="ロック"]');
    await page.waitForFunction(() => plugin.service.phase() === 'locked');
    assert.ok(!/PLAIN/.test(await page.content()), 'DOM に平文が残った');
    await page.fill('.kinko-pw-input', 'correct horse battery staple');
    await page.click('button[type=submit]');
    await page.waitForFunction(() => plugin.service.phase() === 'unlocked');
    const heads = await page.evaluate(() => Promise.all(plugin.service.revisions(id).filter((r) => r.head).map((r) => plugin.service.readText(id, r.revId))));
    assert.deepEqual(heads.sort(), ['PLAIN 別端末の新しい版 編集2', 'PLAIN 枝分かれした版'].sort());
    assert.ok(await page.evaluate(() => !notices.some((n) => n.includes('PLAIN'))), '通知に名前が出た');
  });
  await step('検索欄で探し、索引はどこにも書かず、ロックで画面とメモリから消す', async () => {
    const plain = () =>
      page.evaluate(() => {
        const disk = [...app.adapter.files].map(([k, v]) => k + new TextDecoder('latin1').decode(v)).join();
        const kept = [...app.store].join() + JSON.stringify(plugin.data) + JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage });
        return /PLAIN|plain|KENSAKU|kensaku/.test(disk + kept);
      });
    await page.evaluate(async () => {
      await plugin.service.createFile(dir, 'メモ.md', null, new TextEncoder().encode('一行目\nKENSAKU の本文'));
    });
    const before = await page.evaluate(() => app.adapter.files.size);
    const rows = async (q) => {
      await page.fill('.kinko-search-input', q);
      await page.waitForTimeout(500);
      return page.locator('.kinko-hit').evaluateAll((all) => all.map((r) => ['.kinko-name', '.kinko-hit-meta', '.kinko-hit-text'].map((c) => r.querySelector(c)?.textContent.split(' ・ ')[0]).join('|')));
    };
    assert.deepEqual(await rows('ｋｅｎｓａｋｕ　plainname'), ['メモ|PLAINNAME|KENSAKU の本文']);
    assert.deepEqual(await rows('kensauk'), ['メモ|PLAINNAME|KENSAKU の本文']);
    assert.match(await page.textContent('.kinko-status'), /そのままの一致なし・近い候補 1 件/);
    assert.deepEqual(await rows('zzqqxxjj'), []);
    assert.deepEqual(await rows('kensaku'), ['メモ|PLAINNAME|KENSAKU の本文']);
    assert.equal(await page.evaluate(() => app.adapter.files.size), before, '検索でファイルが増えた');
    assert.equal(await plain(), false, '平文がディスクか保存領域に残った');
    const index = await page.evaluateHandle(() => plugin.service.s.index);
    assert.ok(await index.evaluate((x) => x.docs.size > 0));
    // 操作のメニューを開いたまま、ヘッダーのボタンでロックする。項目名の出る物は、どれも残らない
    await page.click('.kinko-hit .kinko-row-more');
    assert.deepEqual(await page.evaluate(() => [menus.length, menus[0].native]), [1, false]);
    await page.evaluate(() => {
      document.body.classList.add('show-view-header');
      app.leaves[0].view.mount();
    });
    assert.equal(await page.isVisible('.kinko-list-top [aria-label="ロック"]'), false, 'ロックのボタンが 2 つある');
    await page.click('.view-action[aria-label="金庫をロック"]');
    await page.waitForFunction(() => plugin.service.phase() === 'locked');
    assert.deepEqual(await page.evaluate(() => [menus.length, document.querySelectorAll('.view-action').length]), [0, 0], 'メニューかボタンが残った');
    assert.equal(await index.evaluate((x) => x.docs.size), 0, 'ロックしても索引が残った');
    const left = /.{0,60}(PLAIN|[Kk][Ee][Nn][Ss][Aa][Uu]?[Kk][Uu]).{0,60}/.exec(await page.content());
    assert.equal(left?.[0], undefined, 'DOM に平文が残った');
    assert.equal(await plain(), false);
    await page.evaluate(() => plugin.service.unlock('correct horse battery staple'));
  });
  await step('終了すると、鍵と画面を捨てる', () =>
    page.evaluate(async () => {
      plugin.onunload();
      await new Promise((r) => setTimeout(r, 200));
      if (plugin.service.phase() !== 'locked') throw new Error('開いたまま');
      if (/PLAIN/.test(document.documentElement.outerHTML)) throw new Error('DOM に平文が残った');
    }));
  await step('エラーの記録と、外への通信が無い', () => {
    assert.deepEqual(problems, []);
    assert.deepEqual(outside, []);
  });
  await browser.close();
}
await Promise.all((process.argv[2] ? [process.argv[2]] : ['chromium', 'webkit']).map(run));
server.close();
console.log(failed ? `失敗 ${failed}` : '全部合格');
process.exit(failed ? 1 : 0);
