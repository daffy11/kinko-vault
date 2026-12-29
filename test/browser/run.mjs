// プラグイン全体（main.ts・画面・Worker での 64 MiB の鍵導出）を、隔離したブラウザーで通しで試す。
// 使い方: PLAYWRIGHT_BROWSERS_PATH=... node test/browser/run.mjs [webkit|chromium|all] [この語を含む試験だけ。前の続きでない物に使う]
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
    if (process.argv[3] && !label.includes(process.argv[3])) return;
    try {
      const extra = await fn();
      console.log(`ok   ${name}: ${label}${extra ? ` — ${extra}` : ''}`);
    } catch (e) {
      failed++;
      const line = /run\.mjs:(\d+)/.exec(String(e.stack).split(String(e.message)).at(-1))?.[1];
      console.log(`FAIL ${name}: ${label}（${line} 行目）\n     ${String(e.message).split('\n').slice(0, 12).join('\n     ')}`);
    }
  };
  page.setDefaultTimeout(8000);
  await page.goto(url);
  // 途中の試験が、窓を開く関数を差し替える
  await page.evaluate(() => void (globalThis.realOpen = window.open.bind(window)));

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
      const close = () => app.leaves.splice(0).forEach((l) => (void l.view.onClose(), l.view.containerEl.remove()));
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
  await step('いつもの画面への差し込み（スマホ）: 一覧・検索・🔍・入口から使え、写しにも保存先にも平文が無く、終了で元に戻る', async () => {
    await page.evaluate(async () => {
      Platform.isMobile = Platform.isPhone = true;
      const old = app;
      document.body.replaceChildren();
      globalThis.app = new FakeApp();
      app.adapter.files = new Map(old.adapter.files);
      app.adapter.dirs = new Set(old.adapter.dirs);
      app.notes.set('普段のノート.md', '');
      app.notes.set('plain memo.md', '');
      await app.addBuiltIns();
      const proto = app.switcher.QuickSwitcherModal.prototype;
      globalThis.shape = () => {
        const [explorer, search] = app.leaves.map((l) => l.view);
        const own = (o) => Reflect.ownKeys(o).map((k) => [k, Object.getOwnPropertyDescriptor(o, k).value]);
        return [proto, search, search.dom, app.workspace.pageSnapshots].flatMap(own).concat([['sort', Object.hasOwn(explorer, 'setSortOrder')], ['一覧', explorer.navFileContainerEl.outerHTML], ['検索', search.contentEl.innerHTML]]);
      };
      globalThis.before = shape();
      globalThis.plugin = new KinkoPlugin(app);
      await plugin.onload();
      // 画面に出ている物と、端末に残る物
      globalThis.kept = () => [...app.store].join() + [...app.notes].join() + [...app.workspace.pageSnapshots.disk.values()].join() + JSON.stringify(app.leaves.map((l) => l.getViewState())) + JSON.stringify(plugin.data) + JSON.stringify({ ...localStorage });
    });
    const secret = /PLAIN|plainnote|kensaku/i;
    const clean = async (label) => assert.ok(!secret.test((await page.evaluate(() => kept())).replaceAll('plain memo.md', '')), `${label}: 端末に平文が残った`);
    const tree = () => page.locator('.kinko-tree').innerText();
    const editor = page.locator('.cm-content');

    // 1 タップで解除の窓が出て、解除すると、その場に中身が並ぶ
    assert.match(await tree(), /金庫[\s\S]*ロック中/);
    assert.equal(await page.isVisible('.nav-item >> text=Kinko'), false, '暗号ファイルのフォルダーが見えている');
    // 窓の入れ物は、どの web view でもキーボードの上までで、キーボードの分を二重に引かない（iPhone のサイドバーで潰れた）
    const sheetFits = async () =>
      assert.deepEqual(
        await page.evaluate(() => {
          const s = document.documentElement.style;
          const sheet = document.querySelector('.kinko-sheet');
          const box = sheet.parentElement;
          box.style.position = 'absolute'; // 本体の app.css の代わり
          const full = sheet.offsetHeight;
          s.setProperty('--keyboard-height', '300px');
          const got = [getComputedStyle(box).bottom, sheet.offsetHeight === full];
          s.removeProperty('--keyboard-height');
          return got;
        }),
        ['300px', true],
      );
    await page.click('.kinko-tree .tree-item-self');
    await sheetFits();
    await page.fill('.modal .kinko-pw-input', 'correct horse battery staple');
    await page.click('.modal button[type=submit]');
    await page.waitForFunction(() => document.querySelector('.kinko-tree').innerText.includes('PLAINNAME'));
    assert.equal(await page.locator('.modal').count(), 0);

    // 普段のタブで開き、そのまま書ける。題は画面にだけ出す
    await page.click('.kinko-tree >> text=PLAINNAME');
    await page.click('.kinko-tree >> text=PLAINNOTE');
    await page.waitForFunction(() => document.querySelector('.cm-content')?.textContent.includes('PLAIN'));
    assert.deepEqual(await page.evaluate(() => [app.active.view.getViewType(), app.active.view.titleEl.textContent, app.active.view.getDisplayText(), Object.keys(app.active.getViewState().state)]), ['kinko-item', 'PLAINNOTE', '金庫', ['id']]);
    await editor.click();
    await page.keyboard.press('Control+End');
    await page.keyboard.insertText(' KENSAKU 差し込みから');
    // 別のタブへ移ると、待たずに保存し、写しは残さない
    await page.evaluate(() => {
      globalThis.itemLeaf = app.active;
      app.workspace.setActiveLeaf(app.leaves[1]);
    });
    await page.waitForFunction(() => plugin.service.readText(id).then((t) => t.endsWith('KENSAKU 差し込みから')));
    assert.deepEqual(await page.evaluate(() => [app.workspace.pageSnapshots.disk.has(itemLeaf), app.workspace.pageSnapshots.take(itemLeaf), app.workspace.pageSnapshots.disk.size]), [false, null, 0]);
    await clean('書いた後');
    // 0.2.0 までの版が残した写しは、起動の時に消す。普段のノートの写しには触れない
    assert.deepEqual(await page.evaluate(() => {
      const { disk } = app.workspace.pageSnapshots;
      const note = {};
      disk.set(itemLeaf, 'PLAIN の古い写し').set(note, '普段のノートの写し');
      plugin.snapshots.forget();
      const left = [disk.has(itemLeaf), disk.has(note)];
      disk.clear();
      return left;
    }), [false, true]);

    // 標準の検索
    await page.evaluate(() => app.leaves[1].view.type('kensaku'));
    await page.waitForFunction(() => document.querySelector('.kinko-search-section').innerText.includes('PLAINNOTE'));
    assert.equal(await page.evaluate(() => app.leaves[1].view.getState().query), '');
    await clean('検索の後');
    // 下の 🔍。普段のノートと混ざり、選ぶと開く
    const rows = (q) =>
      page.evaluate(async (q) => {
        const { QuickSwitcherModal } = app.switcher;
        const m = new QuickSwitcherModal(app);
        m.open();
        const rows = await m.rows(q);
        globalThis.lastModal = m;
        return rows.map((r) => r.title);
      }, q);
    // 「メモ」は、フォルダーの名前（PLAINNAME）で当たる
    assert.deepEqual((await rows('plain')).sort(), ['PLAINNOTE', 'plain memo.md', 'メモ']);
    assert.ok((await rows('kensaku')).includes('PLAINNOTE'), '本文で当たらない');
    await page.evaluate(async () => {
      const row = (await lastModal.getSuggestions('plainnote'))[0];
      lastModal.close();
      app.workspace.setActiveLeaf(app.leaves[0]);
      lastModal.onChooseSuggestion(row);
    });
    await page.waitForFunction(() => app.active === itemLeaf);

    // iPhone の本体は、サイドバーを別の web 画面（別の document）へ移す。そこでも、開く・メニュー・ファイル選びが効く
    await page.evaluate(() => {
      const frame = document.createElement('iframe');
      frame.id = 'side';
      frame.style.cssText = 'width:320px;height:600px';
      document.body.prepend(frame);
      frame.contentDocument.body.append(app.leaves[0].view.containerEl);
      globalThis.activeDocument = frame.contentDocument;
    });
    const side = page.frameLocator('#side');
    await side.locator('.kinko-tree >> text=メモ').click();
    await page.waitForFunction(() => app.active.view.titleEl.textContent === 'メモ');
    await side.locator('.kinko-tree >> text=PLAINNOTE').click({ button: 'right' });
    assert.ok(await page.evaluate(() => menus[0].items.some((i) => i.title.startsWith('名前を変更'))), '項目のメニューが出ない');
    await page.evaluate(() => menus[0].hide());
    await side.locator('.kinko-tree [aria-label="金庫に追加"]').click();
    await page.evaluate(() => {
      const from = activeDocument;
      from.addEventListener('click', (e) => e.target.type === 'file' && (e.preventDefault(), (globalThis.picked = e.target.ownerDocument === from)), true);
      menus[0].pick('写真');
    });
    await page.waitForFunction(() => globalThis.picked === true);
    await page.evaluate(() => {
      globalThis.activeDocument = document;
      document.body.append(app.leaves[0].view.containerEl);
      document.getElementById('side').remove();
    });
    await page.locator('.kinko-tree >> text=PLAINNOTE').click();

    // 入口のファイル。中身は番号だけ
    await page.locator('.kinko-tree >> text=PLAINNOTE').click({ button: 'right' });
    await page.evaluate(() => menus[0].pick('ファイル一覧に入口を置く'));
    await sheetFits();
    await page.fill('.modal .kinko-input', '入口');
    await page.click('.modal button:has-text("入口を置く")');
    await page.waitForFunction(() => app.notes.has('入口.kinko'));
    const itemId = await page.evaluate(() => id);
    assert.deepEqual(await page.evaluate(() => [app.notes.get('入口.kinko'), plugin.extensions]), [`{"kinko":1,"item":"${itemId}"}\n`, ['kinko']]);
    await page.evaluate(async () => {
      await app.active.setViewState({ type: 'kinko-entry', state: { file: '入口.kinko' } });
    });
    await page.waitForFunction(() => app.active.view.contentEl.querySelector('.kinko-title')?.textContent === 'PLAINNOTE');

    // ロックすると、差し込んだ所からも消える
    await page.evaluate(() => app.leaves[1].view.type('kensaku'));
    await page.waitForFunction(() => document.querySelector('.kinko-search-section').innerText.includes('PLAINNOTE'));
    await page.evaluate(() => plugin.lock());
    const text = await page.evaluate(() => document.documentElement.outerHTML);
    assert.equal(/.{0,60}(PLAIN|KENSAKU).{0,60}/.exec(text)?.[0], undefined, 'ロックの後の画面に残った');
    assert.match(await tree(), /ロック中/);
    assert.deepEqual(await rows('普段'), ['普段のノート.md', '金庫の中も探す…']);
    await page.evaluate(() => lastModal.close());
    await clean('ロックの後');
    await page.evaluate(() => app.leaves[1].view.type('kensak'));
    await clean('ロックの後に、打ってあった語を 1 文字消した');
    assert.equal(await page.evaluate(() => app.leaves[1].view.getState().query), '');
    // スマホの本体は、しまってあるサイドバーを、画面から外しておく
    await page.evaluate(() => {
      const { containerEl } = app.leaves[1].view;
      containerEl.remove();
      plugin.reattach();
      document.body.append(containerEl);
    });
    assert.equal(await page.evaluate(() => app.leaves[1].view.getState().query), '', '差し込みを付け直すと、語が配置へ残る');
    await clean('差し込みを付け直した');
    await page.evaluate(() => (app.leaves[1].view.type(''), app.leaves[1].view.type('ふつうの語')));
    assert.match(await page.evaluate(() => kept()), /ふつうの語/, 'ロック中に打った、普段の語は残る');

    // 無効にすると、本体の部品は、差し込む前と同じ物に戻る
    const changed = await page.evaluate(async () => {
      plugin.onunload();
      await new Promise((r) => setTimeout(r, 100));
      app.leaves[1].view.input.value = '';
      const now = shape();
      return before.map(([k, v], i) => (now[i]?.[0] === k && now[i][1] === v ? null : `${String(k)}: ${String(v).slice(0, 200)} → ${String(now[i]?.[1]).slice(0, 200)}`)).filter(Boolean).concat(now.length === before.length ? [] : [`数 ${before.length} → ${now.length}`]);
    });
    assert.deepEqual(changed, []);
  });
  await step('書きかけを失わない: 触れただけの題・題の途中のロック・ごみ箱・2 か所・無効化', async () => {
    await page.evaluate(async () => {
      document.body.replaceChildren();
      const old = app;
      globalThis.app = new FakeApp();
      app.adapter.files = new Map(old.adapter.files);
      app.adapter.dirs = new Set(old.adapter.dirs);
      app.store = new Map(old.store);
      globalThis.plugin = new KinkoPlugin(app);
      await plugin.onload();
      globalThis.open = (pw = 'correct horse battery staple') => plugin.service.unlock(pw);
      await open();
      globalThis.note = async (name, text) => plugin.service.createFile(null, name, null, new TextEncoder().encode(text));
      globalThis.names = () => plugin.service.items().map((i) => i.name);
    });
    const show = async (id) => {
      await page.evaluate((id) => plugin.openItem(id), id);
      await page.waitForSelector('.kinko-tab .cm-content');
    };
    const type = async (text) => {
      await page.click('.kinko-tab .cm-content');
      await page.keyboard.press('Control+End');
      await page.keyboard.insertText(text);
    };
    const read = (id) => page.evaluate((id) => plugin.service.readText(id), id);

    // 名前に使えない字のある題に触れても、名前を変えない
    const odd = await page.evaluate(() => note('A: B  [1].md', '一'));
    await show(odd);
    await page.click('.kinko-title');
    await page.click('.kinko-tab .cm-content');
    await page.waitForTimeout(150);
    assert.ok(await page.evaluate(() => names().includes('A: B  [1].md')), '触れただけで名前が変わった');
    // 題に触れている間に届いた改名を、元へ戻さない
    await page.click('.kinko-title');
    await page.evaluate((id) => plugin.service.rename(id, '別の端末で変えた名前.md'), odd);
    await page.click('.kinko-tab .cm-content');
    await page.waitForTimeout(150);
    assert.ok(await page.evaluate(() => names().includes('別の端末で変えた名前.md')), '届いた改名を戻した');
    assert.equal(await page.textContent('.kinko-title'), '別の端末で変えた名前');
    // 題を打っている途中でロックしても、打った分を残す
    await page.click('.kinko-title');
    await page.keyboard.press('End');
    await page.keyboard.insertText('その2');
    assert.equal(await page.evaluate(() => plugin.lock(true)), true);
    await page.evaluate(() => open());
    assert.ok(await page.evaluate(() => names().includes('別の端末で変えた名前その2.md')), '打った題を失った');

    // 書きかけのままごみ箱へ移しても、分岐として戻らず、戻した時に最後の分まである
    const gone = await page.evaluate(() => note('消す.md', '初め'));
    await show(gone);
    await type(' 最後の分');
    await page.evaluate((id) => {
      const menu = new Menu();
      plugin.fillMenu(menu, plugin.hereEntries(plugin.service.item(id), null));
      menu.pick('ごみ箱へ移動');
    }, gone);
    await page.click('.modal button:has-text("ごみ箱へ移動")');
    await page.waitForFunction((id) => !plugin.service.item(id), gone);
    await page.waitForTimeout(200);
    assert.equal(await page.evaluate((id) => plugin.service.item(id), gone), null, '消した物が戻ってきた');
    await page.evaluate((id) => plugin.service.restore(id), gone);
    assert.deepEqual([await read(gone), await page.evaluate((id) => plugin.service.item(id).conflict, gone)], ['初め 最後の分', false]);

    // 開いている物が別の所で消えたら、書きかけが無い時は案内に変え、戻ってきたら開き直す
    await show(gone);
    await page.evaluate((id) => plugin.service.remove(id), gone);
    await page.waitForSelector('.kinko-tab-message >> text=この項目は見つかりません');
    await page.evaluate((id) => plugin.service.restore(id), gone);
    await page.waitForFunction(() => document.querySelector('.kinko-tab .cm-content')?.textContent.includes('最後の分'));

    // 読み直している間に書いた分を、届いた版で消さない
    await page.evaluate((id) => {
      const s = plugin.service;
      const { readText } = s;
      globalThis.release = null;
      s.readText = async function (...a) {
        const text = await readText.apply(this, a);
        await new Promise((r) => (globalThis.release = r));
        s.readText = readText;
        return text;
      };
      void s.write(id, s.item(id).revId, new TextEncoder().encode('届いた版'));
    }, gone);
    await page.waitForFunction(() => !!globalThis.release);
    await type(' 待つ間に書いた分');
    await page.evaluate(() => release());
    await page.waitForSelector('.kinko-notice:has-text("新しい版が届きました"):visible');
    assert.match(await page.textContent('.kinko-tab .cm-content'), /待つ間に書いた分/);
    await page.evaluate(() => plugin.lock());
    await page.evaluate(() => open());

    // 同じノートの退避が 2 つあっても、両方を戻す
    const two = await page.evaluate(() => note('二か所.md', '元'));
    await page.evaluate(async (id) => {
      const s = plugin.service;
      const base = s.item(id).revId;
      for (const t of ['片方', 'もう片方']) await s.stash({ id, baseRevId: base }, new TextEncoder().encode(t));
      s.lock();
      await open();
    }, two);
    await page.waitForFunction((id) => plugin.service.revisions(id).filter((r) => r.head).length === 2, two);
    const heads = await page.evaluate((id) => Promise.all(plugin.service.revisions(id).filter((r) => r.head).map((r) => plugin.service.readText(id, r.revId))), two);
    assert.deepEqual(heads.sort(), ['もう片方', '片方'].sort());

    // 設定で無効にすると、本体が先にタブを閉じる。書いた直後でも、新しいノートでも失わない
    const last = await page.evaluate(() => note('直前.md', '書き始め'));
    await show(last);
    await type(' 無効にする直前');
    await page.evaluate(async () => {
      app.active = null;
      await plugin.newNote(null, '新しい題');
      app.disable(plugin);
    });
    await page.waitForFunction(() => plugin.service.phase() === 'locked');
    await page.evaluate(async () => {
      globalThis.plugin = new KinkoPlugin(app);
      await plugin.onload();
      await open();
    });
    assert.equal(await read(last), '書き始め 無効にする直前');
    assert.ok(await page.evaluate(() => names().includes('新しい題.md')), '新しいノートを失った');
    assert.equal(await page.evaluate(() => plugin.screens.size), 0);
    await page.evaluate(() => plugin.onunload());
  });
  await step('続けて切り替えても取りこぼさず、「…」の項目はいつも同じ数で、裏の保存と他のタブの書きかけを失わない', async () => {
    const got = await page.evaluate(async () => {
      Object.assign(Platform, { isMobile: false, isPhone: false });
      document.body.replaceChildren();
      globalThis.app = new FakeApp();
      globalThis.plugin = new KinkoPlugin(app);
      await plugin.onload();
      const s = plugin.service;
      await s.create('correct horse battery staple');
      const enc = (t) => new TextEncoder().encode(t);
      const ids = [];
      for (let i = 0; i < 6; i++) ids.push(await s.createFile(null, `n${i}.md`, null, enc(`本文${i} [[n1]]`)));
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const until = async (f) => { for (let i = 0; i < 200 && !f(); i++) await wait(20); if (!f()) throw new Error('待っても変わらない: ' + f); };
      const pane = () => app.active.view.pane;
      const text = () => [...app.active.view.contentEl.querySelectorAll('.kinko-read, .kinko-edit')].find((e) => e.checkVisibility())?.textContent ?? '';
      const rows = () => { const menu = new Menu(); app.active.view.onPaneMenu(menu, 'more-options'); return menu.items.length; };
      const out = { rows: {} };
      const { readText, write } = s;

      // 読み込みの途中: 項目の数と、その間に押した切り替え
      s.readText = async (...a) => { await wait(150); return readText.apply(s, a); };
      let failed; plugin.openItem(ids[0]).catch((e) => (failed = e)); await until(() => failed || app.active?.view?.pane?.itemId()); if (failed) throw failed;
      out.rows.loading = rows();
      const first = pane().ui.mode();
      pane().ui.commands()['toggle-mode'](); pane().ui.commands()['toggle-mode'](); pane().ui.commands()['toggle-mode']();
      await until(() => text().includes('本文0'));
      out.whileLoading = pane().ui.mode() !== first;
      for (const m of ['read', 'edit']) { if (pane().ui.mode() !== m) pane().ui.commands()['toggle-mode'](); await wait(40); out.rows[m] = rows(); }

      // 書きかけのまま、遅い保存を待たずに次々と移る
      s.write = async (...a) => { await wait(300); return write.apply(s, a); };
      app.active.view.contentEl.querySelector('.cm-content').focus();
      document.execCommand('insertText', false, '書き足し ');
      const from = performance.now();
      for (const i of [1, 2, 3, 4, 5, 2]) { void plugin.openItem(ids[i]); await wait(15); }
      await until(() => text().includes('本文2'));
      out.quick = performance.now() - from < 700;
      await wait(500);
      out.last = [pane().itemId() === ids[2], text().includes('本文2')];
      out.saved = await readText.call(s, ids[0]);

      // 保存が済む前に戻ると、書いた所から続き、分岐しない
      const type = (t) => { app.active.view.contentEl.querySelector('.cm-content').focus(); document.execCommand('insertText', false, t); };
      if (pane().ui.mode() === 'read') pane().ui.commands()['toggle-mode']();
      type('甲 '); await plugin.openItem(ids[3]); await plugin.openItem(ids[2]);
      await until(() => text().includes('甲')); type('乙 ');
      await wait(1000); await pane().ui.flush();
      out.back = [await readText.call(s, ids[2]), s.item(ids[2]).conflict];

      // 新しいノート
      await plugin.newNote(null); await wait(60); out.rows.fresh = rows();

      // 秘密の値を見せたまま切り替えると、伏せて戻る。閲覧からも欄を足せる
      const sec = await s.createFile(null, 's.md', null, enc('文\n\n```secret\nID: PLAINVALUE\n```\n'));
      await plugin.openItem(sec); await until(() => text().includes('秘密の値'));
      const box = app.active.view.contentEl;
      if (pane().ui.mode() === 'edit') pane().ui.commands()['toggle-mode']();
      await until(() => box.querySelector('.kinko-read .kinko-secret-eye'));
      box.querySelector('.kinko-read .kinko-secret-eye').click();
      out.shown = box.textContent.includes('PLAINVALUE');
      pane().ui.commands()['toggle-mode'](); await wait(40); pane().ui.commands()['toggle-mode'](); await wait(40);
      out.hidden = !box.textContent.includes('PLAINVALUE');
      pane().ui.commands()['insert-secret'](); await wait(60);
      out.added = [pane().ui.mode(), (await (async () => { await pane().ui.flush(); return readText.call(s, sec); })()).match(/```secret/g).length];

      // 一覧の画面の錠でも、ほかのタブの書きかけを保存してからロックする
      await plugin.openItem(ids[4]); await until(() => text().includes('本文4'));
      if (pane().ui.mode() === 'read') pane().ui.commands()['toggle-mode']();
      type('錠の前 ');
      await plugin.openVault(); await wait(60);
      const vault = [...plugin.screens].find((u) => u.findTag);
      out.vault = !!vault;
      document.querySelector('[aria-label="金庫をロック"], .kinko-lock')?.click();
      await wait(100); if (s.phase() === 'unlocked') await until(() => s.phase() === 'locked').catch(() => { throw new Error('一覧の錠でロックしない: ' + JSON.stringify([notices.slice(-3), [...document.querySelectorAll('button')].map((b) => b.getAttribute('aria-label') ?? b.textContent).slice(-14)])); });
      s.write = write; s.readText = readText;
      await s.unlock('correct horse battery staple');
      out.lock = await s.readText(ids[4]);
      await plugin.lock(); plugin.onunload();
      return out;
    });
    assert.equal(new Set(Object.values(got.rows)).size, 1, '項目の数が変わる ' + JSON.stringify(got.rows));
    assert.deepEqual({ ...got, rows: 0 }, { rows: 0, whileLoading: true, quick: true, last: [true, true], saved: '書き足し 本文0 [[n1]]', back: [got.back[0], false], shown: true, hidden: true, added: ['edit', 2], vault: true, lock: '錠の前 本文4 [[n1]]' });
    assert.match(got.back[0], /甲/); assert.match(got.back[0], /乙/);
  });
  await step('右上は、ロック中も画像でも同じ並びで、解除した瞬間に変わり、ロック中に押した操作は解除の後に続く', async () => {
    const got = await page.evaluate(async () => {
      Object.assign(Platform, { isMobile: false, isPhone: false });
      document.body.replaceChildren();
      globalThis.app = new FakeApp();
      globalThis.plugin = new KinkoPlugin(app);
      await plugin.onload();
      const s = plugin.service, pw = 'correct horse battery staple';
      await s.create(pw);
      const enc = (t) => new TextEncoder().encode(t);
      const id = await s.createFile(null, 'a.md', null, enc('本文A'));
      const img = await s.createFile(null, 'b.png', 'image/png', enc('x'));
      const txt = await s.createFile(null, 'c.csv', 'text/csv', enc('x,y'));
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const until = async (f) => { for (let i = 0; i < 200 && !f(); i++) await wait(20); if (!f()) throw new Error('待っても変わらない: ' + f); };
      const open = () => { const menu = new Menu(); app.active.view.onPaneMenu(menu, 'more-options'); return menu; };
      // 並びは、見出しのわけ書きと、閲覧と編集の向き、錠の向きを除いて比べる
      const shape = (m) => m.items.map((i) => i.title.replace(/（[^）]*）$/, '').replace(/^(編集|閲覧)に切り替える/, '切り替え').replace(/^金庫(をロック|のロックを解除)$/, '錠')).join();
      const full = (m) => m.items.map((i) => i.title + (i.disabled ? '×' : '')).join();
      const pencil = () => { const b = [...document.querySelectorAll('.view-action')].filter((e) => /切り替える/.test(e.getAttribute('aria-label') ?? '') && e.style.display !== 'none'); return b.length === 1 ? b[0] : null; };
      const type = async () => { const i = document.querySelector('.kinko-unlock input'); i.value = pw; i.dispatchEvent(new Event('input', { bubbles: true })); i.closest('form').requestSubmit(); await until(() => s.phase() === 'unlocked'); };
      const out = { shapes: [] }; const see = () => out.shapes.push(shape(open()));
      await plugin.openItem(img); await wait(60); see();
      await plugin.openItem(txt); await wait(60); see();
      await plugin.openItem(id); await until(() => app.active.view.contentEl.textContent.includes('本文A')); see();

      // 開いたままのメニューが、ロックと解除に、その場で付いてくる
      const live = open();
      const before = full(live);
      s.lock(); out.locked = [full(live) !== before, full(live) === full(open()), live.items.some((i) => i.title === '金庫のロックを解除'), live.items.some((i) => i.disabled)]; see();
      out.pencilLocked = !!pencil();
      const again = open(); await s.unlock(pw); out.back = full(again) === before;
      await until(() => app.active.view.contentEl.textContent.includes('本文A'));

      // 解除の窓の動きが終わるのを待たずに、続ける
      const { close, open: show } = Modal.prototype;
      let last; Modal.prototype.open = function () { last = this; show.call(this); };
      Modal.prototype.close = function () { setTimeout(() => close.call(this), 600); };
      s.lock(); open().pick('ページ内を検索'); await type(); await wait(150);
      out.find = !!document.querySelector('.kinko-find')?.checkVisibility();
      await wait(700);
      s.lock(); const mode = app.active.view.pane.ui.mode(); pencil().click(); await type(); await wait(150);
      out.toggled = app.active.view.pane.ui.mode() !== mode;
      await wait(700); Modal.prototype.close = close;
      out.windows = document.querySelectorAll('.kinko-unlock').length;

      // やめた時は、何もしない。使えない操作は、わけを知らせる
      s.lock(); open().pick('名前を変更'); await wait(30); last.close(); await wait(30); await s.unlock(pw); await wait(60);
      out.cancelled = [...document.querySelectorAll('.modal-title')].map((e) => e.textContent);
      await s.remove(id); await wait(60); see();
      s.lock(); open().pick('ページ内を検索'); await type(); await wait(60);
      out.notice = notices.at(-1);
      Modal.prototype.open = show;
      await plugin.lock(); plugin.onunload();
      return out;
    });
    assert.equal(new Set(got.shapes).size, 1, '並びが変わる ' + JSON.stringify(got.shapes));
    assert.deepEqual({ ...got, shapes: 0 }, { shapes: 0, locked: [true, true, true, false], pencilLocked: true, back: true, find: true, toggled: true, windows: 0, cancelled: [], notice: 'この項目では使えません。' });
  });
  await step('秘密の値: まとめてコピーしても値が混ざらず、切り取りでは失わず、欄の中では自動修正に渡さない', async () => {
    const body = '前\n\n```secret\nID: PLAIN1\n\nPLAIN2\n```\n\n> ```secret\n> 鍵: PLAIN3\n> ```\n\n後';
    await page.evaluate(async (body) => {
      Object.assign(Platform, { isMobile: false, isPhone: false });
      document.body.replaceChildren();
      globalThis.app = new FakeApp();
      globalThis.plugin = new KinkoPlugin(app);
      await plugin.onload();
      await plugin.service.create('correct horse battery staple');
      await plugin.openItem(await plugin.service.createFile(null, 'a.md', null, new TextEncoder().encode(body)));
      globalThis.taken = [];
      for (const t of ['copy', 'cut']) document.addEventListener(t, (e) => taken.push(e.clipboardData.getData('text/plain')));
    }, body);
    await page.waitForFunction(() => document.querySelectorAll('.kinko-tab .kinko-secret-slot').length === 2);
    const attrs = () => page.evaluate(() => ['autocorrect', 'autocapitalize', 'spellcheck'].map((a) => document.querySelector('.kinko-tab .cm-content').getAttribute(a)).join());
    const last = () => page.evaluate(() => [taken.at(-1), notices.at(-1)]);
    await page.click('.kinko-tab .cm-line >> nth=0');
    const usual = await attrs();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('ControlOrMeta+c');
    let [text, told] = await last();
    assert.equal(text, body.replace('PLAIN1', '••••••').replace('PLAIN2', '••••••').replace('PLAIN3', '••••••'));
    assert.match(told, /伏せたまま/);
    // 続けてもう一度コピーすると、値も入る。その次は、また伏せる
    await page.keyboard.press('ControlOrMeta+c');
    await page.waitForFunction(() => /入れてコピーしました/.test(notices.at(-1)));
    assert.equal((await last())[0], body, '2 度目のコピーに、値が入らない');
    await page.keyboard.press('ControlOrMeta+c');
    assert.ok(!(await last())[0].includes('PLAIN1'), '3 度目は、また伏せる');
    // 鉛筆で開いて、その中を選んだ時は、選んだとおりに写す
    await page.click('.kinko-tab .kinko-secret-edit >> nth=0');
    assert.equal(await attrs(), 'off,off,false', '欄の中で、自動修正が効いている');
    await page.keyboard.press('Shift+Home');
    await page.keyboard.press('ControlOrMeta+c');
    assert.equal((await last())[0], 'ID: PLAIN1');
    await page.keyboard.press('ControlOrMeta+a');
    assert.equal(await attrs(), usual, '欄を出ても、自動修正が戻らない');
    await page.keyboard.press('ControlOrMeta+x');
    [text, told] = await last();
    assert.equal(text, body, '切り取った値を失った');
    assert.match(told, /切り取りました/);
    await page.evaluate(async () => { await plugin.lock(); plugin.onunload(); });
  });
  await step('入口: 金庫の中のノートを消すと消え、戻すと戻り、別の端末で消した分も片付き、関係の無い物には触れない', async () => {
    const got = await page.evaluate(async () => {
      Object.assign(Platform, { isMobile: false, isPhone: false });
      document.body.replaceChildren();
      globalThis.app = new FakeApp();
      globalThis.plugin = new KinkoPlugin(app);
      await plugin.onload();
      const s = plugin.service, pw = 'correct horse battery staple';
      await s.create(pw);
      const enc = (t) => new TextEncoder().encode(t);
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const until = async (f) => { for (let i = 0; i < 200 && !f(); i++) await wait(20); if (!f()) throw new Error('待っても変わらない: ' + f + ' ' + JSON.stringify([...app.notes.keys()])); };
      const doors = () => [...app.notes.keys()].filter((p) => p.endsWith('.kinko')).sort();
      const door = (id) => JSON.stringify({ kinko: 1, item: id }) + '\n';
      const folder = await s.createFolder(null, '箱');
      const a = await s.createFile(folder, 'a.md', null, enc('本文A'));
      const b = await s.createFile(null, 'b.md', null, enc('本文B'));
      const never = 'f'.repeat(32);
      // 日付の古い入口・同じノートへの 2 つ目・まだ届いていない番号・壊れた物・関係の無いノート
      for (const [path, text, at] of [['甲.kinko', door(a), 1], ['甲 2.kinko', door(a), Date.now()], ['乙.kinko', door(b), 1], ['まだ.kinko', door(never), 1], ['壊れた.kinko', '{', 1], ['普段.md', door(a), 1]]) { app.notes.set(path, text); app.stats.set(path, at); }
      const out = {};
      // 1 回読めなかった入口も、次には読む
      const read = app.vault.read; let failed = 0;
      app.vault.read = function (f) { return f.path === '乙.kinko' && !failed++ ? Promise.reject(new Error('読めない')) : read.call(this, f); };
      await plugin.openItem(b); await wait(300);
      out.start = doors(); out.failed = failed > 0;

      // フォルダーごと消す。確認の窓に、入口の数が出る
      const menu = new Menu();
      plugin.fillMenu(menu, plugin.actions.itemEntries(s.item(folder)));
      menu.pick('ごみ箱へ移動');
      await until(() => document.querySelector('.modal'));
      out.ask = document.querySelector('.modal').textContent.includes('入口 2 個も消えます');
      out.before = doors().length;
      [...document.querySelectorAll('.modal button')].find((x) => x.textContent === 'ごみ箱へ移動').click();
      await until(() => doors().length === 3);
      out.removed = [doors(), app.notes.has('普段.md')];
      // 場所の覚え書きは、暗号化して残す
      out.sealed = !JSON.stringify([...app.store.values()]).includes('甲');

      // 戻すと、同じ名前で戻る
      await s.restore(folder);
      await until(() => doors().length === 5);
      out.back = [doors(), JSON.parse(app.notes.get('甲.kinko')).item === a];
      await wait(300);

      // ロック中に、別の端末で消した分。消した後に置き直した入口は、残す
      await s.remove(b);
      await until(() => !doors().includes('乙.kinko'));
      app.notes.set('乙.kinko', door(b)); app.stats.set('乙.kinko', 1);
      app.notes.set('置き直し.kinko', door(b)); app.stats.set('置き直し.kinko', Date.now() + 60_000);
      await plugin.lock();
      await wait(300);
      out.locked = doors().includes('乙.kinko');
      await s.unlock(pw);
      await until(() => !doors().includes('乙.kinko'));
      await wait(300);
      out.end = doors();

      // 一覧の画面から消した時も同じ
      await plugin.openVault(); await wait(60);
      await plugin.lock(); plugin.onunload();
      return out;
    });
    const all = ['まだ.kinko', '壊れた.kinko', '甲 2.kinko', '甲.kinko'].sort();
    assert.deepEqual(got, { failed: true, start: [...all, '乙.kinko'].sort(), ask: true, before: 5, removed: [['まだ.kinko', '乙.kinko', '壊れた.kinko'].sort(), true], sealed: true, back: [[...all, '乙.kinko'].sort(), true], locked: true, end: [...all, '置き直し.kinko'].sort() });
  });
  await step('PC の画面の写し: 解除中と、パスワードを打ちかけている間は保存させず、前の版の写しを上書きし、終了で元に戻る', async () => {
    const got = await page.evaluate(async () => {
      Object.assign(Platform, { isMobile: false, isPhone: false });
      document.body.replaceChildren();
      globalThis.app = new FakeApp();
      const { sent, ipcRenderer } = window.electron;
      const send = ipcRenderer.send;
      sent.length = 0;
      globalThis.plugin = new KinkoPlugin(app);
      await plugin.onload();
      const out = { wiped: sent.splice(0).map(([channel, data]) => [channel, data.html, data.layout]) };
      // 本体がするのと同じように、見えている画面を送る
      const leave = (channel = 'startup-snapshot-save') => (ipcRenderer.send(channel, { html: document.body.outerHTML, layout: '{}' }, false), sent.splice(0).length);
      await plugin.service.create('correct horse battery staple');
      out.open = [leave(), leave('renamed-later')];
      ipcRenderer.send('frame', 'hidden');
      out.other = sent.splice(0).length;
      await plugin.lock();
      out.locked = leave();
      const typing = document.createElement('div');
      typing.className = 'kinko-root';
      typing.innerHTML = '<input type="text">';
      document.body.append(typing);
      out.empty = leave();
      typing.firstChild.value = '打ちかけ';
      out.typing = leave();
      typing.remove();
      plugin.onunload();
      out.restored = ipcRenderer.send === send;
      // 止められない版では、理由を出す
      delete window.electron.ipcRenderer;
      const old = new KinkoPlugin(app);
      await old.onload();
      out.told = /写しを止められません/.test(old.snapshotProblem());
      old.onunload();
      window.electron.ipcRenderer = ipcRenderer;
      return out;
    });
    assert.deepEqual(got, { wiped: [['startup-snapshot-save', '', '']], open: [0, 0], other: 1, locked: 1, empty: 1, typing: 0, restored: true, told: true });
  });
  await step('秘密の欄: 編集中に本文が差し替わっても、ロックすると番号の時計が止まる。読めない種と、行き先を見誤る URL は開けも写せもしない', async () => {
    const got = await page.evaluate(async () => {
      Object.assign(Platform, { isMobile: false, isPhone: false });
      document.body.replaceChildren();
      globalThis.app = new FakeApp();
      const clocks = new Set(), { setInterval: set, clearInterval: clear } = window;
      window.setInterval = (f, ms) => { const t = set.call(window, f, ms); if (ms === 1000) clocks.add(t); return t; };
      window.clearInterval = (t) => (clocks.delete(t), clear.call(window, t));
      globalThis.plugin = new KinkoPlugin(app);
      await plugin.onload();
      plugin.settings.openIn = 'edit';
      const s = plugin.service, enc = (t) => new TextEncoder().encode(t), wait = (ms) => new Promise((r) => setTimeout(r, ms));
      await s.create('correct horse battery staple');
      const before = clocks.size;
      const body = (t) => '前\n\n```secret\n2FA: GEZDGNBVGY3TQOJQ\n種: otpauth://hotp/a?secret=GEZDGNBVGY3TQOJQ&counter=1\nURL: https://bank.example@evil.example/\n```\n\n' + t;
      const id = await s.createFile(null, 'c.md', null, enc(body('後')));
      await plugin.openItem(id);
      const view = () => app.active.view.contentEl, pane = () => app.active.view.pane;
      const cards = () => [...view().querySelectorAll('.cm-content .kinko-secret-row')];
      for (let i = 0; i < 100 && !cards().length; i++) await wait(20);
      if (pane().ui.mode() !== 'edit') { pane().ui.commands()['toggle-mode'](); for (let i = 0; i < 100 && !cards().length; i++) await wait(20); }
      const out = { rows: cards().length, one: clocks.size - before };
      out.odd = [cards()[1].querySelector('.kinko-secret-val').textContent, [...cards()[1].querySelectorAll('button')].every((b) => b.disabled), !!cards()[2].querySelector('[aria-label$="を開く"]')];
      // 別の端末の版が届き、本文が丸ごと差し替わる
      const content = view().querySelector('.cm-content'), cm = (content.cmTile ?? content.cmView).root?.view ?? content.cmView.view;
      for (const t of ['別の端末の文', 'もう一度']) { cm.dispatch({ changes: { from: 0, to: cm.state.doc.length, insert: body(t) } }); await wait(60); }
      out.two = [cards().length, clocks.size - before, view().innerHTML.includes('GEZDGN')];
      await pane().ui.flush();
      await plugin.lock(); await wait(60);
      out.locked = clocks.size - before;
      plugin.onunload();
      Object.assign(window, { setInterval: set, clearInterval: clear });
      return out;
    });
    assert.deepEqual(got, { rows: 3, one: 1, odd: ['番号を作れない形です', true, false], two: [3, 1, false], locked: 0 });
  });
  await step('便利機能: ひな形・複製・パスワード作り・2 段階認証・点検が、値を外へ出さずに動く', async () => {
    const got = await page.evaluate(async () => {
      Object.assign(Platform, { isMobile: false, isPhone: false });
      document.body.replaceChildren();
      globalThis.app = new FakeApp();
      globalThis.plugin = new KinkoPlugin(app);
      await plugin.onload();
      const s = plugin.service;
      await s.create('correct horse battery staple');
      const enc = (t) => new TextEncoder().encode(t);
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const until = async (f) => { for (let i = 0; i < 200 && !f(); i++) await wait(20); if (!f()) throw new Error('待っても変わらない: ' + f); };
      const view = () => app.active.view.contentEl;
      const pane = () => app.active.view.pane;
      const text = () => view().textContent;
      const more = (title) => { const m = new Menu(); app.active.view.onPaneMenu(m, 'more-options'); m.pick(title); };
      const press = (label) => [...document.querySelectorAll('.modal button')].find((b) => b.textContent === label || b.getAttribute('aria-label') === label).click();
      const copied = [];
      plugin.clipboard.copy = async (t) => (copied.push(t), { seconds: 30, end: new Promise(() => undefined) });
      const opened = [];
      window.open = (u) => void opened.push(u);
      const out = {};

      // ひな形
      const menu = new Menu();
      plugin.fillMenu(menu, plugin.actions.addEntries(null));
      menu.pick('ひな形から作る');
      await until(() => pickers.length); pickers[0].choose('ログイン');
      await until(() => s.items().length === 1 && pane()?.itemId());
      const login = s.items()[0].id;
      out.template = [s.item(login).name, await s.readText(login)];
      await until(() => view().querySelectorAll('.kinko-secret-row').length === 5);
      const row = (n) => [...view().querySelectorAll('.kinko-secret-row')].filter((e) => e.checkVisibility())[n];
      out.empty = [row(2).querySelector('.kinko-secret-val').textContent, [...row(2).querySelectorAll('button')].every((b) => b.disabled)];

      // 作ったパスワードを、空の欄に入れる
      more('パスワードを作る');
      await until(() => document.querySelector('.kinko-maker'));
      const value = () => document.querySelector('.kinko-maker-value').textContent;
      const one = value(); press('作り直す'); const two = value();
      press('数字だけ'); const range = document.querySelector('.kinko-maker-range'); range.value = '64'; range.dispatchEvent(new Event('input'));
      out.digits = /^\d{64}$/.test(value());
      press('英数字と記号'); range.value = '24'; range.dispatchEvent(new Event('input'));
      const made = value();
      out.maker = [one !== two, one.length, made.length, document.querySelector('.kinko-maker-level').textContent];
      press('コピー'); await wait(30);
      out.copied = copied.at(-1) === made;
      press('欄に入れる');
      await until(() => !document.querySelector('.kinko-maker'));
      await pane().ui.flush();
      out.put = (await s.readText(login)) === out.template[1].replace('パスワード: ', 'パスワード: ' + made);
      out.hidden = !text().includes(made);

      // 閲覧のままでも入れられる。埋まっていれば、書き換えずに足す
      if (pane().ui.mode() === 'edit') pane().ui.commands()['toggle-mode']();
      await wait(60); more('パスワードを作る'); await until(() => document.querySelector('.kinko-maker')); const second = value(); press('欄に入れる');
      await wait(60); await pane().ui.flush();
      const now = await s.readText(login);
      out.kept = [pane().ui.mode(), now.includes(made), now.includes(second), text().includes(second)];

      // 2 段階認証と URL。種と値は、画面に出さない
      const otp = await s.createFile(null, 'o.md', null, enc('```secret\nURL: https://a.example/login?x=1\n2段階認証: GEZD GNBV GY3T QOJQ\nメモ: javascript:alert(1)\n```\n'));
      await plugin.openItem(otp); await until(() => row(2) && /\d{3} \d{3}/.test(row(1).textContent));
      out.otp = [/^2段階認証\d{3} \d{3}あと \d+ 秒/.test(row(1).textContent), row(1).querySelectorAll('.kinko-secret-eye').length, view().innerHTML.includes('GEZD')];
      row(1).querySelector('.kinko-secret-copy').click(); await wait(30);
      out.otpCopy = /^\d{6}$/.test(copied.at(-1));
      row(0).querySelector('[aria-label="URL を開く"]').click();
      out.open = [opened, view().innerHTML.includes('a.example'), !!row(2).querySelector('[aria-label$="を開く"]')];

      // 複製
      more('複製を作る'); await until(() => s.items().length === 3);
      const copy = s.items().find((i) => i.name === 'o のコピー.md');
      await until(() => pane().itemId() === copy.id);
      out.copy = (await s.readText(copy.id)) === (await s.readText(otp));

      // 点検
      for (const [n, p] of [['x', 'Kx7-vq2Rz9_mTb'], ['y', 'Kx7-vq2Rz9_mTb'], ['z', 'short']]) await s.createFile(null, n + '.md', null, enc('```secret\nパスワード: ' + p + '\n```'));
      await plugin.openVault('settings'); await until(() => document.querySelector('.kinko-audit'));
      [...document.querySelectorAll('.kinko-card button')].find((b) => b.textContent === '点検する').click();
      await until(() => document.querySelector('.kinko-audit-row'));
      const audit = document.querySelector('.kinko-audit');
      out.audit = [audit.textContent, /Kx7|short/.test(audit.innerHTML)];
      out.count = audit.previousElementSibling.textContent;

      // 作る窓は、ロックで閉じて、値も残らない
      await plugin.openItem(login); await until(() => pane()?.itemId() === login && text().includes('ログイン'));
      more('パスワードを作る'); await until(() => document.querySelector('.kinko-maker')); const last = value(); const el = document.querySelector('.kinko-maker-value');
      s.lock(); await wait(30);
      out.locked = [!!document.querySelector('.kinko-maker'), document.documentElement.innerHTML.includes(last), el.textContent];
      plugin.onunload();
      return out;
    });
    const made = 'URL: \nID・メール: \nパスワード: \n2段階認証: \n復旧コード: \n';
    assert.deepEqual(got, {
      template: ['ログイン.md', '```secret\n' + made + '```\n\n'],
      empty: ['未入力', true],
      digits: true,
      maker: [true, 20, 24, 'とても強い'],
      copied: true,
      put: true,
      hidden: true,
      kept: ['read', true, true, false],
      otp: [true, 0, false],
      otpCopy: true,
      open: [['https://a.example/login?x=1'], false, false],
      copy: true,
      audit: ['使い回し（2 個）xパスワードyパスワード弱い（1 個）zパスワード・12 文字未満', false],
      count: '5 個のうち、使い回し 2 個・弱い 1 個',
      locked: [false, false, ''],
    });
  });
  await step('ページ内を検索: 右上のメニューから開き、値を出さずに当て、閲覧と編集で続き、ロックで何も残さない', async () => {
    await page.evaluate(async () => {
      document.body.replaceChildren();
      globalThis.app = new FakeApp();
      globalThis.plugin = new KinkoPlugin(app);
      await plugin.onload();
      await plugin.service.create('correct horse battery staple');
      const body = ['# 控え', '', 'サーバの設定と、サーバーの設定', '', '合わせて **強く** 見せる', '', '```secret', '合言葉: HIMITSU-9921', '', 'サーバの鍵: 別の値', '```', '', ...Array.from({ length: 80 }, (_, i) => `${i} 行目`), '', '最後のKENSAKU と kensaku'];
      globalThis.id = await plugin.service.createFile(null, '控え.md', null, new TextEncoder().encode(body.join('\n')));
      await plugin.openItem(id);
      // 本体の app.css の代わりに、画面の高さを決める
      app.active.view.contentEl.style.cssText = 'height: 420px; overflow: hidden';
    });
    await page.waitForSelector('.kinko-tab .cm-content .kinko-secret');
    const bar = () => page.evaluate(() => [document.querySelector('.kinko-find-count').textContent, document.querySelector('.kinko-find-near').textContent]);
    const type = async (word, count, near = '') => {
      await page.fill('.kinko-find-input', word);
      await page.waitForFunction(([c, n]) => document.querySelector('.kinko-find-count').textContent === c && document.querySelector('.kinko-find-near').textContent === n, [count, near]).catch(async () => assert.deepEqual(await bar(), [count, near], word));
    };
    const now = () => page.locator('.kinko-is-now').evaluateAll((all) => all.map((e) => (e.matches('.kinko-secret-row') ? '行:' + e.firstElementChild.firstElementChild.textContent : e.textContent)));
    /** 帯の表示と、いまの当たり。カードの行の囲みは、次の描画で付く */
    const at = async (count, near, ...marks) => {
      let got;
      for (let i = 0; i < 20; i++) {
        got = [...(await bar()), ...(await now())];
        if (JSON.stringify(got) === JSON.stringify([count, near, ...marks])) return;
        await page.waitForTimeout(50);
      }
      assert.deepEqual(got, [count, near, ...marks]);
    };
    /** いまの当たりが、帯の下の、見える範囲に来る */
    const seen = async () => {
      let got;
      for (let i = 0; i < 20; i++) {
        got = await page.evaluate(() => {
          const box = (e) => ((r) => [Math.round(r.top), Math.round(r.bottom)])(e.getBoundingClientRect());
          const all = [...document.querySelectorAll('.kinko-tab :is(.cm-scroller, .kinko-read)')].filter((e) => e.checkVisibility());
          return [document.querySelector('.kinko-is-now'), document.querySelector('.kinko-find'), all[0]].map((e) => e && box(e));
        });
        const [hit, bar, area] = got;
        if (hit && hit[0] >= bar[1] - 1 && hit[1] <= area[1] + 1) return;
        await page.waitForTimeout(50);
      }
      assert.fail(`いまの当たりが見えない: 当たり・帯・本文 = ${JSON.stringify(got)}`);
    };

    // 右上の「…」から開く。閉じている間は、帯が場所を取らない
    assert.equal(await page.isVisible('.kinko-find'), false);
    await page.evaluate(() => {
      const menu = new Menu();
      app.active.view.onPaneMenu(menu, 'more-options');
      menu.pick('ページ内を検索');
    });
    assert.equal(await page.evaluate(() => document.activeElement.className), 'kinko-find-input', '開いても、欄に焦点が無い');
    assert.equal(await page.evaluate(() => plugin.commands.has("find")), true, "命令に無い");

    // そのままを先に、近い物を後ろに数え、前と次で回る
    await type('サーバー', '1 / 1', '近い 2');
    await at('1 / 1', '近い 2', 'サーバー');
    await page.keyboard.press('Enter');
    await at('近い 1 / 2', '', 'サーバ');
    await page.keyboard.press('Enter');
    await at('近い 2 / 2', '', '行:サーバの鍵');
    await page.keyboard.press('Enter');
    await at('1 / 1', '近い 2', 'サーバー');
    await page.keyboard.press('Shift+Enter');
    await at('近い 2 / 2', '', '行:サーバの鍵');
    await page.click('.kinko-find [aria-label="次の当たり"]');
    await at('1 / 1', '近い 2', 'サーバー');

    // 画面の外の当たりへ送る
    await type('ｋｅｎｓａｋｕ', '1 / 2');
    await seen();
    await type('ぴょこ', '0 件');
    await at('0 件', '');

    // 伏せた値は、打った時だけ、行を囲んで示す。値は画面のどこにも出さず、閉じてもカードを開かない
    const shown = () => page.evaluate(() => /HIMITSU/.test(document.documentElement.outerHTML));
    for (const mode of ['編集', '閲覧']) {
      await type('himitsu-9921', '1 / 1');
      await at('1 / 1', '', '行:合言葉');
      await seen();
      assert.equal(await shown(), false, `${mode}: 伏せた値が画面に出た`);
      await type('himitsu-9912', '0 件');
      await type('himitsu', '1 / 1');
      await page.keyboard.press('Escape');
      assert.equal(await page.isVisible('.kinko-find'), false);
      await page.waitForFunction(() => !document.querySelector('.kinko-found, .kinko-found-row, .kinko-is-now'));
      assert.equal(await shown(), false, `${mode}: 閉じた後に、値が出た`);
      // Ctrl+F・本体の検索の命令・プラグインの命令の、どれでも開き、前の語から続けられる
      await page.evaluate((m) => (m === '編集' ? app.active.view.showSearch() : app.active.view.scope.keys.get('Mod+f')()), mode);
      assert.equal(await page.inputValue('.kinko-find-input'), 'himitsu');
      // 閲覧と編集を切り替えても、開いたまま探し直す
      await type('kensaku', '1 / 2');
      await page.evaluate(() => app.active.view.scope.keys.get('Mod+e')());
      await page.waitForSelector(mode === '編集' ? '.kinko-tab .kinko-read .kinko-found' : '.kinko-tab .cm-content .kinko-found');
      assert.equal((await bar())[0].endsWith('/ 2'), true);
    }

    // 太字をまたぐ当たりは、つなぎ目の無い 1 つの枠にする。閉じると、元の文に戻る
    await page.evaluate(() => app.active.view.scope.keys.get('Mod+e')());
    await page.waitForSelector('.kinko-tab .kinko-read .kinko-secret');
    await type('合わせて 強く 見せる', '1 / 1');
    assert.deepEqual(await page.locator('.kinko-is-now').evaluateAll((all) => all.map((e) => [e.textContent, e.classList.contains('kinko-goes-back'), e.classList.contains('kinko-goes-on')])), [['合わせて ', false, true], ['強く', true, true], [' 見せる', true, false]]);
    await type('kensaku', '1 / 2');
    await page.evaluate(() => app.active.view.scope.keys.get('Mod+e')());
    await page.waitForSelector('.kinko-tab .cm-content .kinko-found');
    // 書き足すと、数え直す。検索の印は、本文に混ざらない
    await page.click('.kinko-tab .cm-content');
    await page.keyboard.press('Control+End');
    await page.keyboard.insertText(' KENSAKU');
    await page.waitForFunction(() => document.querySelector('.kinko-find-count').textContent.endsWith('/ 3'));
    await page.keyboard.press('Control+s');
    await page.waitForFunction(() => plugin.service.readText(id).then((t) => t.endsWith('最後のKENSAKU と kensaku KENSAKU') && !t.includes('kinko-')));

    // 置き換えの欄と、検索の帯は、どちらか 1 つだけが出る
    const panels = () => page.evaluate(() => [document.querySelector('.kinko-find').checkVisibility(), !!document.querySelector('.kinko-tab .cm-search')]);
    await page.click('.kinko-tab .cm-content');
    await page.keyboard.press('Control+h');
    assert.deepEqual(await panels(), [false, true]);
    await page.click('.kinko-tab .cm-content');
    await page.keyboard.press('Control+f');
    assert.deepEqual(await panels(), [true, false]);
    await type('kensaku', '1 / 3');

    // 打った語も中身も、どこにも書かない
    const kept = () => page.evaluate(() => [...app.adapter.files].map(([k, v]) => k + new TextDecoder('latin1').decode(v)).join() + [...app.store].join() + JSON.stringify([plugin.data, { ...localStorage }, { ...sessionStorage }, app.active.getViewState(), app.active.view.getEphemeralState?.()]));
    assert.doesNotMatch(await kept(), /kensaku|himitsu/i);
    await page.evaluate(() => {
      globalThis.held = [...document.querySelectorAll('.kinko-tab, .kinko-tab *')];
      plugin.lock();
    });
    await page.waitForFunction(() => plugin.service.phase() === 'locked');
    await page.waitForTimeout(200);
    assert.equal(await page.evaluate(() => /kensaku|himitsu/i.exec(document.documentElement.outerHTML + held.map((e) => `${e.value ?? ''} ${e.textContent}`).join())?.[0]), undefined, 'ロックの後に、語か中身が残った');
    assert.doesNotMatch(await kept(), /kensaku|himitsu/i);
    await page.evaluate(() => plugin.onunload());
  });
  /** 新しい金庫で始める。中の関数は、下の 2 つの試験で使う */
  const begin = (data = {}) =>
    page.evaluate(async (data) => {
      Object.assign(Platform, { isMobile: false, isPhone: false });
      document.body.replaceChildren();
      notices.length = 0;
      globalThis.app = new FakeApp();
      await app.addBuiltIns();
      globalThis.plugin = new KinkoPlugin(app);
      plugin.data = data;
      await plugin.onload();
      globalThis.PW = 'correct horse battery staple';
      await plugin.service.create(PW);
      globalThis.wait = (ms) => new Promise((r) => setTimeout(r, ms));
      globalThis.until = async (f, why = String(f)) => { for (let i = 0; i < 400; i++) { if (await f()) return; await wait(20); } throw new Error('待っても成り立たない: ' + why); };
      globalThis.make = (name, text) => plugin.service.createFile(null, name, null, new TextEncoder().encode(text));
      globalThis.view = () => app.active.view.contentEl;
      globalThis.ui = () => app.active.view.pane.ui;
      globalThis.doc = () => { const c = view().querySelector('.cm-content'); return (c.cmTile ?? c.cmView).root?.view ?? c.cmView.view; };
      globalThis.edit = async (id) => { await plugin.openItem(id, { edit: true }); await until(() => view().querySelector('.cm-content'), '編集欄が出る'); };
      globalThis.type = (text) => doc().dispatch({ changes: { from: doc().state.doc.length, insert: text }, userEvent: 'input' });
      // 別の端末で変えた時に、増えるファイル
      globalThis.elsewhere = async (change) => {
        const other = new FakeApp();
        other.adapter.files = new Map(app.adapter.files);
        other.adapter.dirs = new Set(app.adapter.dirs);
        const p = new KinkoPlugin(other);
        await p.onload();
        await p.service.unlock(PW);
        await change(p.service);
        for (const d of other.adapter.dirs) app.adapter.dirs.add(d);
        const made = [...other.adapter.files].filter(([k]) => !app.adapter.files.has(k));
        p.onunload();
        return { meta: made.filter(([k]) => k.includes('/meta/')), data: made.filter(([k]) => !k.includes('/meta/')) };
      };
      globalThis.arrive = async (files) => { for (const [k, v] of files) app.adapter.files.set(k, v); await plugin.service.refresh(); };
      globalThis.every = async (id) => Promise.all(plugin.service.revisions(id).filter((r) => r.head).map((r) => plugin.service.readText(id, r.revId)));
    }, data);
  await step('別の端末の版が、半端に届いた時・書いている途中に届いた時も、固まらず、書いた文も届いた文も失わない', async () => {
    await begin();
    const out = await page.evaluate(async () => {
      const out = {};
      const write = (id, text) => (s) => s.write(id, s.item(id).revId, new TextEncoder().encode(text));
      const label = () => view().querySelector('.kinko-save').textContent;
      const band = () => [...view().querySelectorAll('.kinko-notice:not([hidden]) button')].find((b) => b.textContent === '読み直す');
      // 記録だけが先に届く: いまの本文を見せ続け、内容が届いたら自分で読む
      const a = await make('A.md', '元の文');
      await edit(a);
      const first = await elsewhere(write(a, '届いた文'));
      await arrive(first.meta);
      await wait(50);
      out.half = [doc().state.doc.toString(), label(), view().querySelector('.kinko-empty:not([hidden])')?.textContent ?? ''];
      await arrive(first.data);
      await until(() => doc().state.doc.toString() === '届いた文');
      await until(() => label() === '保存済み');
      // 書きかけがある時に「読み直す」を押しても、まだ届いていなければ、書いた文が残る
      const b = await make('B.md', '元の文');
      await edit(b);
      const second = await elsewhere(write(b, '別の端末'));
      type(' 書きかけ');
      await arrive(second.meta);
      await until(band);
      band().click();
      await wait(100);
      out.kept = doc().state.doc.toString();
      await ui().flush();
      await arrive(second.data);
      out.both = (await every(b)).sort();
      // 開いた時に届いていなかったノートは、届いたら自分で開く
      const late = await elsewhere(async (s) => { out.id = await s.createFile(null, 'C.md', null, new TextEncoder().encode('遅れて届く')); });
      const c = out.id;
      delete out.id;
      await arrive(late.meta);
      await plugin.openItem(c);
      await until(() => /同期を待っています/.test(view().textContent));
      await arrive(late.data);
      await until(() => /遅れて届く/.test(view().textContent));
      // 別の端末の版が届いた後の「元に戻す」は、自分の変更だけを戻す
      const d = await make('D.md', '1 行目\n');
      await edit(d);
      type('自分の行\n');
      await ui().flush();
      await arrive(Object.values(await elsewhere(write(d, '1 行目\n自分の行\n別の端末の行\n'))).flat());
      await until(() => /別の端末の行/.test(doc().state.doc.toString()));
      doc().focus();
      out.typed = d;
      return out;
    });
    await page.keyboard.press('ControlOrMeta+z');
    out.undone = await page.evaluate(() => doc().state.doc.toString());
    // 閲覧で切り替えたチェックは、編集で元に戻せる
    await page.evaluate(async () => {
      const e = await make('E.md', '- [ ] 用事\n');
      await edit(e);
      ui().commands()['toggle-mode']();
      view().querySelector('.kinko-check').click();
      ui().commands()['toggle-mode']();
      await ui().flush();
      doc().focus();
    });
    const box = () => page.evaluate(() => doc().state.doc.toString());
    out.checked = await box();
    await page.keyboard.press('ControlOrMeta+z');
    out.unchecked = await box();
    delete out.typed;
    assert.deepEqual(out, {
      half: ['元の文', '新しい版の同期待ち', ''],
      kept: '元の文 書きかけ',
      both: ['元の文 書きかけ', '別の端末'],
      undone: '1 行目\n別の端末の行\n',
      checked: '- [x] 用事\n',
      unchecked: '- [ ] 用事\n',
    });
    // 名前の大文字と小文字だけの変更で、番号を付けない。全部の置き換えは、伏せた値を変えない
    const names = await page.evaluate(async () => {
      const id = await make('github.md', '2024 の予定\n\n```secret\nPW: x2024y\n```\n');
      await edit(id);
      const title = view().querySelector('.kinko-title');
      title.focus();
      title.textContent = 'GitHub';
      title.blur();
      await until(() => plugin.service.item(id).name !== 'github.md');
      doc().focus();
      doc().contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', code: 'KeyH', keyCode: 72, ctrlKey: true, bubbles: true, cancelable: true }));
      const bar = view().querySelector('.cm-search');
      if (!bar) return [plugin.service.item(id).name, null];
      for (const [n, v] of [['search', '2024'], ['replace', '2025']]) {
        bar.querySelector(`[name=${n}]`).value = v;
        bar.querySelector(`[name=${n}]`).dispatchEvent(new Event('change', { bubbles: true }));
      }
      bar.querySelector('[name=replaceAll]').click();
      return [plugin.service.item(id).name, doc().state.doc.toString(), /置き換えていません/.test(notices.at(-1))];
    });
    assert.equal(names[0], 'GitHub.md');
    if (names[1] !== null) assert.deepEqual(names.slice(1), ['2025 の予定\n\n```secret\nPW: x2024y\n```\n', true]);
    await page.evaluate(async () => { await plugin.lock(true); plugin.onunload(); });
  });
  await step('細かな所: 検索の語の写し・時計の止まった端末・途中でやめた解除・外した後の窓・フォルダーの引っ越し・別の窓', async () => {
    await begin({ idleMinutes: 5, hideSeconds: 3600, folder: '私用/Kinko' });
    const out = await page.evaluate(async () => {
      const out = {};
      const { sent, ipcRenderer } = window.electron;
      const shot = () => { sent.length = 0; ipcRenderer.send('startup-snapshot-save', { html: 'x' }, false); return sent.length; };
      const search = app.leaves.map((l) => l.view).find((v) => v.getViewType() === 'search');
      search.type('PLAINQUERY');
      await wait(100);
      await plugin.lock();
      out.query = [search.input.value, shot()];
      search.type('');
      await wait(100);
      out.empty = shot();
      const submit = () => { const i = document.querySelector('.modal input'); i.value = PW; document.querySelector('.modal form').requestSubmit(); };
      // 計算の途中で閉じたら、後から開かない
      const close = Modal.prototype.open;
      let modal;
      Modal.prototype.open = function () { modal = this; return close.call(this); };
      const asked = plugin.unlock();
      Modal.prototype.open = close;
      const phases = [];
      const stop = plugin.service.on((ev) => ev.type === 'phase' && phases.push(ev.phase));
      submit();
      await wait(10);
      modal.close();
      out.answer = await asked;
      await until(() => phases.length === 2, '開いて、すぐ閉じる');
      stop();
      out.phase = plugin.service.phase();
      const again = plugin.unlock();
      submit();
      out.again = await again;
      // 見張りの時計が止まっていた間に、操作しない時間を過ぎたら、触れた時にロックする
      const { now } = Date;
      Date.now = () => now() + 8 * 3600_000;
      document.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      await until(() => plugin.service.phase() === 'locked');
      Date.now = now;
      const back = plugin.unlock();
      submit();
      await back;
      // 親フォルダーの名前を変えたら、設定が付いていき、開いたまま同じ金庫に書ける
      const id = await make('A.md', 'PLAIN 引っ越しの前');
      const a = app.adapter;
      const moved = (s) => (s === '私用' || s.startsWith('私用/') ? '個人' + s.slice(2) : s);
      a.files = new Map([...a.files].map(([k, v]) => [moved(k), v]));
      a.dirs = new Set([...a.dirs].map(moved));
      app.vault.trigger('rename', { path: '個人', children: [] }, '私用');
      await plugin.service.write(id, plugin.service.item(id).revId, new TextEncoder().encode('PLAIN 引っ越しの後'));
      await plugin.service.refresh();
      out.moved = [plugin.settings.folder, plugin.data?.folder ?? null, plugin.service.items().length, plugin.service.warnings().length, [...a.files.keys()].some((k) => k.startsWith('私用')), [...app.store.keys()].filter((k) => k.includes('kinko-vault:') && app.store.get(k) !== 'null').map((k) => k.slice(k.indexOf('kinko-vault:')))];
      // 金庫が丸ごと消えたら、同じ場所に作り直さず、知らせる。戻れば続けられる
      const kept = [new Map(a.files), new Set(a.dirs)];
      a.files.clear();
      for (const d of [...a.dirs]) if (d.startsWith('個人')) a.dirs.delete(d);
      const save = () => make('B.md', 'x').then(() => 'ok', () => 'だめ');
      out.gone = [await save(), a.files.size];
      await plugin.service.refresh();
      out.gone.push(await save(), a.files.size, plugin.service.warnings().map((w) => w.kind).join());
      [a.files, a.dirs] = kept;
      await plugin.service.refresh();
      out.gone.push(await save(), plugin.service.warnings().length);
      // Obsidian の外で移され、設定を直した時も、保存できずに残した書きかけと「前に見た版」を引き継ぐ
      await plugin.service.stash({ id, baseRevId: plugin.service.item(id).revId }, new TextEncoder().encode('PLAIN 残した書きかけ'));
      plugin.service.lock();
      const later = (s) => (s === '個人' || s.startsWith('個人/') ? '別の所' + s.slice(2) : s);
      a.files = new Map([...a.files].map(([k, v]) => [later(k), v]));
      a.dirs = new Set([...a.dirs].map(later));
      out.changed = await plugin.changeFolder('別の所/Kinko');
      const third = plugin.unlock();
      submit();
      await third;
      await until(() => plugin.service.localData.drafts?.length === 0, '書きかけを保存する');
      out.draft = await plugin.service.readText(id);
      await plugin.service.write(id, plugin.service.item(id).revId, new TextEncoder().encode('PLAIN 引っ越しの後'));
      return out;
    });
    assert.deepEqual(out, {
      query: ['PLAINQUERY', 0],
      empty: 1,
      answer: false,
      phase: 'locked',
      again: true,
      moved: ['個人/Kinko', '個人/Kinko', 1, 0, false, ['kinko-vault:個人/Kinko']],
      gone: ['だめ', 0, 'だめ', 0, 'vault-missing', 'ok', 0],
      changed: true,
      draft: 'PLAIN 残した書きかけ',
    });
    const more = await page.evaluate(async () => {
      const out = {};
      const leaf = (type) => app.leaves.find((l) => l.view.getViewType() === type);
      notices.length = 0;
      // 読めない物が混ざっても、残りを入れて、飛ばした名前を知らせる
      const folder = new File([], '書類');
      folder.arrayBuffer = async () => { throw new DOMException('could not be found', 'NotFoundError'); };
      await plugin.actions.takeFiles(null, [new File(['1'], '1.txt'), folder, new File(['3'], '3.txt')]);
      out.take = [plugin.service.items().filter((i) => /^[13]\.txt$/.test(i.name)).length, /書類/.test(notices.at(-1))];
      // 共有の画面でやめた時は、書き出したと言わない
      notices.length = 0;
      Object.assign(Platform, { isMobile: true });
      Object.assign(navigator, {});
      Object.defineProperty(navigator, 'canShare', { configurable: true, value: () => true });
      Object.defineProperty(navigator, 'share', { configurable: true, value: async () => { throw new DOMException('cancel', 'AbortError'); } });
      const a = plugin.service.items().find((i) => i.name === 'A.md').id;
      plugin.exportItem(a);
      await until(() => document.querySelector('.modal'));
      [...document.querySelectorAll('.modal button')].find((b) => b.textContent === '平文のまま書き出す').click();
      await wait(200);
      Object.assign(Platform, { isMobile: false });
      out.share = [...notices];
      // 項目のタブで新しいノートを作っても、「戻る」で元の項目に戻れる
      await plugin.openItem(a, { newTab: true });
      const item = leaf('kinko-item');
      app.active = item;
      const steps = [];
      const { setState } = item.view;
      item.view.setState = async function (s, r) { await setState.call(this, s, r); steps.push(!!r.history); };
      await plugin.newNote(null);
      out.history = steps;
      // 一覧の画面で開いているノートを、サイドバーから捨てたら、画面も閉じる
      await plugin.openVault();
      const vault = leaf('kinko-vault').view;
      vault.ui.open(a);
      await until(() => /引っ越しの後/.test(vault.contentEl.textContent));
      await plugin.service.remove(a);
      await until(() => !/引っ越しの後/.test(vault.contentEl.textContent));
      // ほかのプラグインが後から重ねた差し替えを、外す時に消さない
      const proto = app.switcher.QuickSwitcherModal.prototype;
      const find = leaf('search').view;
      let n = 0;
      const { getSuggestions } = proto;
      const { getState } = find;
      proto.getSuggestions = function (q) { n++; return getSuggestions.call(this, q); };
      find.getState = function () { n++; return getState.call(this); };
      plugin.reattach();
      proto.getSuggestions.call({ app, limit: 5 }, 'x');
      find.getState();
      out.others = n;
      return out;
    });
    assert.deepEqual(more, { take: [2, true], share: [], history: [true], others: 2 });
    // 別の窓に出したタブでは、題への貼り付けも、検索の候補も、その窓に効く
    await page.evaluate(async () => {
      const id = await make('窓.md', 'x');
      app.active = null;
      await plugin.openItem(id, { newTab: true, edit: true });
      const plain = document.createElement('div');
      plain.contentEditable = 'true';
      plain.id = 'plain';
      plain.textContent = '普段のノート';
      document.body.prepend(plain);
      plain.focus();
      getSelection().selectAllChildren(plain);
      getSelection().collapseToEnd();
    });
    const [pop] = await Promise.all([
      page.waitForEvent('popup'),
      page.evaluate(() => {
        globalThis.pop = realOpen('about:blank', '_blank', 'width=800,height=600');
        pop.document.body.append(app.active.view.containerEl);
      }),
    ]);
    await pop.bringToFront();
    await pop.click('.kinko-title');
    const pasted = await page.evaluate(() => {
      const title = pop.document.querySelector('.kinko-title');
      const data = new DataTransfer();
      data.setData('text/plain', 'PLAINTITLE');
      const e = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
      if (!e.clipboardData?.getData('text/plain')) Object.defineProperty(e, 'clipboardData', { value: data });
      title.dispatchEvent(e);
      return [title.textContent.includes('PLAINTITLE'), document.querySelector('#plain').textContent];
    });
    assert.deepEqual(pasted, [true, '普段のノート']);
    await pop.close();
    // 解除の窓を出したまま外しても、窓も鍵も残らない
    const left = await page.evaluate(async () => {
      await plugin.lock(true);
      void plugin.unlock();
      document.querySelector('.modal input').value = PW;
      document.querySelector('.modal form').requestSubmit();
      await wait(10);
      const seen = [];
      plugin.service.on((ev) => ev.type === 'phase' && seen.push(ev.phase));
      app.disable(plugin);
      const shown = !!document.querySelector('.modal');
      await until(() => seen.length === 2 || seen.at(-1) === 'locked', '開いても、すぐ閉じる');
      return [shown, plugin.service.phase()];
    });
    assert.deepEqual(left, [false, 'locked']);
  });
  await step('エラーの記録と、外への通信が無い', () => {
    assert.deepEqual(problems, []);
    assert.deepEqual(outside, []);
  });
  await browser.close();
}
await Promise.all((process.argv[2] && process.argv[2] !== 'all' ? [process.argv[2]] : ['chromium', 'webkit']).map(run));
server.close();
console.log(failed ? `失敗 ${failed}` : '全部合格');
process.exit(failed ? 1 : 0);
