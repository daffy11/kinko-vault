import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { KinkoError, encodeText, openKeyFile, parseContainer, type Kdf, type KdfParams } from '../src/core/crypto.ts';
import { sodiumKdf } from '../src/core/kdf.ts';
import { headsOf, merge3, supersedes, type Revision } from '../src/core/revisions.ts';
import { SearchIndex, parseQuery } from '../src/core/search.ts';
import { createKinkoService, type KinkoCore } from '../src/core/service.ts';
import { suggestPassword, weakness } from '../src/core/password.ts';
import { MemoryLocalState, MemoryStorage } from '../src/core/storage.ts';
import type { ItemInfo, SearchHit } from '../src/core/api.ts';

const PW = 'correct horse battery staple';
const PW2 = 'もっと長い 新しい パスワード 2026';
const LIGHT: KdfParams = { v: 19, m_kib: 19456, t: 1, p: 1 };
const DAY = 86_400_000;
let clock = 1_800_000_000_000;

interface Device {
  storage: MemoryStorage;
  local: MemoryLocalState;
  svc: KinkoCore;
}
async function device(files?: Map<string, Uint8Array>, kdf: Kdf = sodiumKdf): Promise<Device> {
  const storage = new MemoryStorage(new Map(files));
  const local = new MemoryLocalState();
  const svc = await createKinkoService({ storage, local, kdf, kdfParams: LIGHT, segmentSize: 1000, now: () => (clock += 1000) });
  return { storage, local, svc };
}
/** 上書きの無い同期: 足りないファイルだけを両方向に写す */
function syncFiles(a: Device, b: Device): void {
  for (const [k, v] of a.storage.files) if (!b.storage.files.has(k)) b.storage.files.set(k, v);
  for (const [k, v] of b.storage.files) if (!a.storage.files.has(k)) a.storage.files.set(k, v);
}
async function pair(): Promise<[Device, Device]> {
  const a = await device();
  await a.svc.create(PW);
  const b = await device(a.storage.files);
  await b.svc.unlock(PW);
  return [a, b];
}
async function sync(a: Device, b: Device): Promise<void> {
  syncFiles(a, b);
  await a.svc.refresh();
  await b.svc.refresh();
}
const heads = (d: Device, id: string): string[] => d.svc.revisions(id).filter((r) => r.head).map((r) => r.revId);
const code = (c: string) => (e: unknown) => e instanceof KinkoError && e.code === c;
const bytes = (n: number, seed = 1): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed * 7 + (i >> 8)) & 255);

test('libsodium と Node 標準の Argon2id が一致する', async () => {
  const { argon2Sync } = await import('node:crypto');
  for (const p of [LIGHT, { v: 19, m_kib: 65536, t: 3, p: 1 } as KdfParams]) {
    const salt = new Uint8Array(16).fill(7);
    const want = argon2Sync('argon2id', { message: PW, nonce: salt, parallelism: 1, tagLength: 32, memory: p.m_kib, passes: p.t });
    assert.equal(Buffer.from(await sodiumKdf(encodeText(PW), salt, p)).toString('hex'), want.toString('hex'));
  }
});

test('暗号の往復: 文字・空・断片の境目・複数断片・入れ子のフォルダー', async () => {
  const a = await device();
  assert.equal(a.svc.phase(), 'absent');
  await a.svc.create(PW);
  const dir = await a.svc.createFolder(null, '仕事');
  const sub = await a.svc.createFolder(dir, '鍵');
  const sizes = [0, 1, 999, 1000, 1001, 5432];
  const ids: string[] = [];
  for (const n of sizes) ids.push(await a.svc.createFile(sub, `f${n}.bin`, null, bytes(n)));
  const note = await a.svc.createFile(dir, 'メモ.md', null, encodeText('# 見出し\n本文'));
  a.svc.lock();
  assert.throws(() => a.svc.items(), code('locked'));

  const b = await device(a.storage.files);
  assert.equal(b.svc.phase(), 'locked');
  await assert.rejects(b.svc.unlock('wrong password 123'), code('wrong-password'));
  assert.equal(b.svc.phase(), 'locked');
  await b.svc.unlock(PW);
  for (const [i, n] of sizes.entries()) assert.deepEqual(Buffer.from(await b.svc.read(ids[i]!)), Buffer.from(bytes(n)));
  assert.equal(await b.svc.readText(note), '# 見出し\n本文');
  assert.equal(b.svc.item(note)!.mime, 'text/markdown');
  assert.equal(b.svc.item(sub)!.parentId, dir);
  assert.deepEqual(b.svc.warnings(), []);
});

test('平文・名前・階層が、どのファイルにも出ない', async () => {
  const a = await device();
  await a.svc.create(PW);
  const dir = await a.svc.createFolder(null, 'SECRETFOLDER');
  await a.svc.createFile(dir, 'SECRETNAME.md', null, encodeText('SECRETBODY'.repeat(300)));
  for (const [path, raw] of a.storage.files) {
    const all = path + Buffer.from(raw).toString('latin1');
    for (const w of ['SECRET', 'markdown', dir, PW]) assert.ok(!all.includes(w), `${path} に ${w}`);
  }
  assert.ok(!JSON.stringify(a.local.data).includes('SECRET'));
});

test('改ざん・切り詰め・入れ替えを、全ファイルで検知する', async () => {
  const a = await device();
  await a.svc.create(PW);
  const id = await a.svc.createFile(null, 'a.bin', null, bytes(2500));
  a.svc.lock();
  const openAndRead = (d: Device) => async () => {
    await d.svc.unlock(PW);
    await d.svc.read(id);
  };
  for (const [path, raw] of a.storage.files) {
    if (path.endsWith('-copy.enc')) continue;
    // 鍵ファイルは同じ物が 2 つあるので、両方を壊す
    const put = (d: Device, evil: Uint8Array): void => {
      for (const p of [path, path.replace('.enc', '-copy.enc')]) if (d.storage.files.has(p)) d.storage.files.set(p, evil);
    };
    for (const at of [0, 4, 6, 12, 60, raw.length >> 1, raw.length - 40, raw.length - 1]) {
      const evil = raw.slice();
      evil[at]! ^= 1;
      const d = await device(a.storage.files);
      put(d, evil);
      await assert.rejects(openAndRead(d), KinkoError, `${path} @${at}`);
    }
    const d = await device(a.storage.files);
    put(d, raw.slice(0, -1));
    await assert.rejects(openAndRead(d), KinkoError);
  }
  const data = [...a.storage.files.keys()].filter((k) => k.includes('/data/'));
  const d = await device(a.storage.files);
  d.storage.files.set(data[0]!, a.storage.files.get(data[1]!)!);
  d.storage.files.set(data[1]!, a.storage.files.get(data[0]!)!);
  await d.svc.unlock(PW);
  await assert.rejects(d.svc.read(id), code('corrupt'));
});

test('異常な KDF 設定と知らない形式は、計算を始める前に拒否する', async () => {
  const a = await device();
  await a.svc.create(PW);
  const [path, raw] = [...a.storage.files][0]!;
  const { header, body } = parseContainer(raw);
  for (const evil of [{ m_kib: 4_000_000 }, { m_kib: 300_000 }, { t: 11 }, { m_kib: 8 }, { t: 1000 }, { t: 0 }, { p: 4 }, { v: 16 }]) {
    const json = encodeText(JSON.stringify({ ...header, kdf_params: { ...LIGHT, ...evil } }));
    const len = new Uint8Array(4);
    new DataView(len.buffer).setUint32(0, json.length);
    const d = await device(new Map([[path, new Uint8Array(Buffer.concat([raw.slice(0, 5), len, json, body]))]]), async () => assert.fail('KDF が動いた'));
    await assert.rejects(d.svc.unlock(PW), code('unsupported'));
  }
  const newer = Buffer.from(Buffer.from(raw).toString('latin1').replace('"suite_id":1', '"suite_id":2'), 'latin1');
  await assert.rejects(openKeyFile(sodiumKdf, PW, newer), code('unsupported'));
  const outer = raw.slice();
  outer[4] = 2;
  await assert.rejects(openKeyFile(sodiumKdf, PW, outer), code('unsupported'));
});

test('同期の分岐: 両方の編集が残り、統合で 1 つになる', async () => {
  const [a, b] = await pair();
  const id = await a.svc.createFile(null, 'n.md', null, encodeText('一\n二\n三\n四\n五'));
  await sync(a, b);
  await a.svc.write(id, a.svc.item(id)!.revId, encodeText('一 A\n二\n三\n四\n五'));
  await b.svc.write(id, b.svc.item(id)!.revId, encodeText('一\n二\n三\n四\n五 B'));
  await sync(a, b);
  assert.equal(a.svc.item(id)!.conflict, true);
  assert.equal(a.svc.item(id)!.revId, b.svc.item(id)!.revId, '代表は両端末で同じ');
  const m = await a.svc.proposeMerge(id);
  assert.deepEqual([m.text, m.clean], ['一 A\n二\n三\n四\n五 B', true]);
  await a.svc.resolve(id, { text: m.text! }, m.heads.map((h) => h.revId));
  await sync(a, b);
  for (const d of [a, b]) {
    assert.equal(d.svc.item(id)!.conflict, false);
    assert.equal(await d.svc.readText(id), '一 A\n二\n三\n四\n五 B');
  }
});

test('行単位の 3 者比較', () => {
  assert.deepEqual(merge3('a\nb\nc', 'a\nX\nc', 'a\nY\nc', ['L', 'R']), { text: 'a\n<<<<<<< L\nX\n=======\nY\n>>>>>>> R\nc', clean: false });
  assert.deepEqual(merge3('a\nb', 'a\nb\nc', 'z\na\nb', ['', '']), { text: 'z\na\nb\nc', clean: true });
  assert.deepEqual(merge3('a\n\nb', 'a\nb', 'a\n\nb', ['', '']), { text: 'a\nb', clean: true });
  assert.deepEqual(merge3('a\nb\nc', 'c', 'a\nb\nc\nd', ['', '']), { text: 'c\nd', clean: true });
});

test('両方残す・片方を採用・削除と編集の衝突', async () => {
  const [a, b] = await pair();
  const id = await a.svc.createFile(null, 'x.txt', null, encodeText('0'));
  const gone = await a.svc.createFile(null, 'y.txt', null, encodeText('0'));
  await sync(a, b);
  for (const [d, t] of [[a, 'A'], [b, 'B']] as const) await d.svc.write(id, d.svc.item(id)!.revId, encodeText(t));
  await a.svc.remove(gone);
  await b.svc.write(gone, b.svc.item(gone)!.revId, encodeText('編集'));
  await sync(a, b);
  assert.equal(await a.svc.readText(gone), '編集', '削除より編集が残る');
  assert.equal(a.svc.item(gone)!.conflict, true);
  await a.svc.resolve(gone, { keep: a.svc.item(gone)!.revId }, heads(a, gone));
  await a.svc.resolve(id, { both: true }, heads(a, id));
  await sync(a, b);
  const names = b.svc.items().map((i) => i.name);
  assert.equal(names.length, 3);
  assert.ok(names.some((n) => /^x \(分岐 .+\)\.txt$/.test(n)), names.join());
  assert.ok(b.svc.items().every((i) => !i.conflict));
  const texts = await Promise.all(b.svc.items().map((i) => b.svc.readText(i.id)));
  assert.deepEqual(texts.sort(), ['A', 'B', '編集'].sort());
});

test('同じ端末の古い版からの保存も、上書きせず分岐になる', async () => {
  const a = await device();
  await a.svc.create(PW);
  const id = await a.svc.createFile(null, 'n.md', null, encodeText('0'));
  const base = a.svc.item(id)!.revId;
  await a.svc.write(id, base, encodeText('窓1'));
  await a.svc.write(id, base, encodeText('窓2'));
  assert.equal(a.svc.item(id)!.conflict, true);
  const m = await a.svc.proposeMerge(id);
  assert.ok(m.text!.includes('窓1') && m.text!.includes('窓2') && !m.clean);
});

test('書いている間に、名前や場所だけが変わっても分岐にせず、両方の変更を残す。本文も変わっていれば分岐にする', async () => {
  const [a, b] = await pair();
  const id = await a.svc.createFile(null, 'メモ.md', null, encodeText('はじめ'));
  const base = a.svc.item(id)!.revId;
  // 自分で名前を変えた
  await a.svc.rename(id, '新しい題.md');
  assert.equal(a.svc.sameContent(id, base, a.svc.item(id)!.revId), true);
  const next = await a.svc.write(id, base, encodeText('はじめと続き'));
  assert.deepEqual([a.svc.item(id)!.name, a.svc.item(id)!.conflict, await a.svc.readText(id)], ['新しい題.md', false, 'はじめと続き']);
  // 別の端末がフォルダーへ移した
  await sync(a, b);
  const folder = await b.svc.createFolder(null, '箱');
  await b.svc.move(id, folder);
  await sync(a, b);
  await a.svc.write(id, next, encodeText('移された後の続き'));
  assert.deepEqual([a.svc.item(id)!.parentId, a.svc.item(id)!.conflict, await a.svc.readText(id)], [folder, false, '移された後の続き']);
  // 本文も変わっていれば、今までどおり分岐にして両方を残す
  await a.svc.write(id, next, encodeText('古い版からの別の文'));
  assert.equal(a.svc.item(id)!.conflict, true);
  assert.deepEqual(await textsOf(a, id), ['古い版からの別の文', '移された後の続き'].sort());
});

test('乱数の編集と途切れる同期で、版が 1 つも失われず、両端末が一致する', async () => {
  let seed = 7;
  const rnd = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const [a, b] = await pair();
  const written = new Set<string>();
  for (let i = 0; i < 150; i++) {
    const d = rnd() < 0.5 ? a : b;
    const items = d.svc.items().filter((x) => x.kind === 'file');
    const r = rnd();
    if (r < 0.25 || !items.length) written.add(d.svc.item(await d.svc.createFile(null, `f${i}`, null, encodeText(`v${i}`)))!.revId);
    else if (r < 0.7) {
      const it = items[Math.floor(rnd() * items.length)]!;
      written.add(await d.svc.write(it.id, it.revId, encodeText(`v${i}`)));
    } else {
      const [from, to] = rnd() < 0.5 ? [a, b] : [b, a];
      for (const [k, v] of from.storage.files) if (!to.storage.files.has(k) && rnd() < 0.7) to.storage.files.set(k, v);
      await to.svc.refresh();
    }
  }
  await sync(a, b);
  const view = (d: Device): string[] => d.svc.items().map((i) => [i.id, i.revId, i.conflict].join()).sort();
  assert.deepEqual(view(a), view(b));
  const all = new Set(a.svc.items().flatMap((i) => a.svc.revisions(i.id).map((r) => r.revId)));
  for (const r of written) assert.ok(all.has(r));
  assert.deepEqual(a.svc.warnings(), []);
  assert.ok(a.svc.items().some((i) => i.conflict), '分岐が起きる条件になっている');
});

test('同期の途中: 内容が後から届く・読めないファイル・名前を変えられたファイル', async () => {
  const a = await device();
  await a.svc.create(PW);
  const id = await a.svc.createFile(null, 'p.png', null, bytes(3000));
  const data = [...a.storage.files].filter(([k]) => k.includes('/data/'));
  const b = await device(new Map([...a.storage.files].filter(([k]) => !k.includes('/data/'))));
  await b.svc.unlock(PW);
  assert.equal(b.svc.revisions(id)[0]!.available, false);
  await assert.rejects(b.svc.read(id), code('not-arrived'));
  const meta = [...a.storage.files.keys()].find((k) => k.includes('/meta/'))!;
  b.storage.files.set(meta.replace('.enc', ' (1).enc'), b.storage.files.get(meta)!);
  b.storage.files.delete(meta);
  for (const [k, v] of data) b.storage.files.set(k, v);
  await b.svc.refresh();
  assert.deepEqual(Buffer.from(await b.svc.read(id)), Buffer.from(bytes(3000)));
  assert.deepEqual(b.svc.warnings(), []);
  b.storage.files.set(meta, new Uint8Array(50));
  await b.svc.refresh();
  assert.deepEqual(b.svc.warnings().map((w) => w.kind), ['unreadable']);
});

test('巻き戻しと消失を検知し、承知すれば消える', async () => {
  const a = await device();
  await a.svc.create(PW);
  const id = await a.svc.createFile(null, 'n.md', null, encodeText('古い'));
  const old = new Map(a.storage.files);
  await a.svc.write(id, a.svc.item(id)!.revId, encodeText('新しい'));
  a.svc.lock();
  a.storage.files = old;
  await a.svc.unlock(PW);
  assert.deepEqual(a.svc.warnings().map((w) => [w.kind, w.count]), [['rollback', 1]]);
  await a.svc.write(id, a.svc.item(id)!.revId, encodeText('続き'));
  const { deviceId, seen } = a.local.data!;
  assert.equal(seen[id]![deviceId], 2);
  assert.deepEqual(Object.keys(seen[id]!).length, 2, '戻された状態で書いた版は、番号を使い回さず別の枝にする');
  a.svc.dismissRollback();
  assert.deepEqual(a.svc.warnings(), []);
});

test('名前変更・移動・削除・復元・循環・迷子', async () => {
  const [a, b] = await pair();
  const p = await a.svc.createFolder(null, 'P');
  const q = await a.svc.createFolder(null, 'Q');
  const f = await a.svc.createFile(p, 'f.txt', null, encodeText('f'));
  await a.svc.rename(f, ' g.txt ');
  assert.equal(a.svc.item(f)!.name, 'g.txt');
  for (const bad of ['', '  ', 'a/b', 'a\\b', 'x\u0000y']) await assert.rejects(a.svc.rename(f, bad), code('invalid'));
  await sync(a, b);
  await a.svc.move(p, q);
  await assert.rejects(a.svc.move(q, p), code('invalid'));
  await b.svc.move(q, p);
  await sync(a, b);
  assert.ok(a.svc.item(p)!.orphan && a.svc.item(q)!.orphan, '循環は迷子として見える');
  assert.equal(a.svc.item(f)!.parentId, p);
  await a.svc.move(p, null);
  await a.svc.move(q, null);
  await a.svc.remove(p);
  assert.equal(a.svc.item(f), null);
  assert.deepEqual(a.svc.trash().map((t) => t.id).sort(), [p, f].sort());
  await a.svc.restore(p);
  assert.equal(await a.svc.readText(f), 'f');
  assert.equal(a.svc.item(f)!.parentId, p);
  assert.deepEqual(a.svc.trash(), []);
});

test('過去の版の復元と、名前だけの変更で内容を書き直さないこと', async () => {
  const a = await device();
  await a.svc.create(PW);
  const id = await a.svc.createFile(null, 'n.md', null, encodeText('一'));
  const first = a.svc.item(id)!.revId;
  await a.svc.write(id, first, encodeText('二'));
  const count = (): number => [...a.storage.files.keys()].filter((k) => k.includes('/data/')).length;
  const before = count();
  await a.svc.rename(id, 'm.md');
  assert.equal(count(), before);
  const same = a.svc.item(id)!.revId;
  assert.equal(await a.svc.write(id, same, encodeText('二')), same, '同じ内容なら版を増やさない');
  await a.svc.restore(id, first);
  assert.equal(await a.svc.readText(id), '一');
  assert.equal(a.svc.revisions(id).length, 4);
});

test('パスワード変更: 古い方で開けず、消し残った古い鍵でも拒否する', async () => {
  const [a, b] = await pair();
  const id = await a.svc.createFile(null, 'n.md', null, encodeText('中身'));
  await assert.rejects(a.svc.changePassword('間違ったパスワードです!!', PW2), code('wrong-password'));
  await assert.rejects(a.svc.changePassword(PW, 'short'), code('weak-password'));
  await a.svc.changePassword(PW, PW2);
  const keys = (d: Device): number => [...d.storage.files.keys()].filter((k) => k.startsWith('keys/')).length;
  assert.equal(keys(a), 2, '同じ物を 2 つ置く');
  b.svc.lock();
  syncFiles(a, b); // 古い鍵ファイルが b に残り、a にも戻ってくる
  await assert.rejects(b.svc.unlock(PW), (e: unknown) => code('wrong-password')(e) && /変更済み/.test((e as Error).message));
  await b.svc.unlock(PW2);
  assert.equal(await b.svc.readText(id), '中身');
  assert.equal(keys(b), 2, '置き換え済みの鍵を片付ける');
  assert.deepEqual(b.svc.warnings(), []);
});

test('全再暗号化: 別の主鍵になり、後から届いた変更は確認してから取り込む', async () => {
  const [a, b] = await pair();
  const dir = await a.svc.createFolder(null, 'D');
  const id = await a.svc.createFile(dir, 'n.md', null, encodeText('0'));
  const big = await a.svc.createFile(dir, 'b.bin', null, bytes(3500));
  await sync(a, b);
  await b.svc.write(id, b.svc.item(id)!.revId, encodeText('b の変更'));
  await assert.rejects(a.svc.reencryptAll(PW, PW), code('invalid'));
  await a.svc.reencryptAll(PW, PW2);
  assert.equal(await a.svc.readText(id), '0');
  assert.deepEqual(Buffer.from(await a.svc.read(big)), Buffer.from(bytes(3500)));
  assert.deepEqual(a.svc.warnings().map((w) => w.kind), ['old-epoch-present']);

  syncFiles(a, b);
  await a.svc.refresh();
  assert.deepEqual(a.svc.warnings().map((w) => [w.kind, w.count]), [['old-epoch-changes', 1], ['old-epoch-present', 1]]);
  assert.equal(await a.svc.readText(id), '0', '勝手に取り込まない');
  b.svc.lock();
  await b.svc.unlock(PW);
  assert.ok(b.svc.warnings().some((w) => w.kind === 'newer-epoch'));
  await assert.rejects(b.svc.rename(id, 'x'), code('invalid'));
  assert.deepEqual((await a.svc.oldChanges()).map((c) => [c.name, c.exists, c.deleted]), [['n.md', true, false]]);
  assert.equal(await a.svc.importOldEpoch(), 1);
  assert.deepEqual(await a.svc.oldChanges(), []);
  assert.deepEqual(a.svc.warnings().map((w) => w.kind), ['old-epoch-present']);
  // 前の鍵が漏れていれば偽物かもしれないので、今ある内容を置き換えず、分岐として見せる
  assert.equal(a.svc.item(id)!.conflict, true);
  assert.deepEqual(new Set(await Promise.all(heads(a, id).map((h) => a.svc.readText(id, h)))), new Set(['0', 'b の変更']));
  await a.svc.removeOldEpochs();
  assert.deepEqual(a.svc.warnings(), []);
  a.svc.lock();
  await assert.rejects(a.svc.unlock(PW), code('wrong-password'));
  await a.svc.unlock(PW2);
  assert.deepEqual(Buffer.from(await a.svc.read(big)), Buffer.from(bytes(3500)));
  assert.equal(new Set([...a.storage.files.keys()].map((k) => k.split('/')[0])).size, 2);
});

test('全再暗号化が別の端末で先に行われた時・2 台で同時に行われた時に、黙って分かれない', async () => {
  const [a, b] = await pair();
  const id = await a.svc.createFile(null, 'n.md', null, encodeText('0'));
  await sync(a, b);
  const c = await device(a.storage.files);
  await c.svc.unlock(PW);
  await a.svc.reencryptAll(PW, PW2);
  await sync(a, b);
  assert.deepEqual(b.svc.warnings().map((w) => w.kind), ['newer-epoch']);
  await assert.rejects(b.svc.reencryptAll(PW, PW2), code('invalid'));

  await c.svc.reencryptAll(PW, 'third password third');
  await sync(a, c);
  for (const d of [a, c]) assert.match(d.svc.warnings().map((w) => w.message).join(), /同時に暗号化し直した/);
  await assert.rejects(a.svc.removeOldEpochs(), code('invalid'));
  await a.svc.reencryptAll(PW2, 'fourth password fourth');
  await sync(a, c);
  assert.deepEqual(c.svc.warnings().map((w) => w.kind), ['newer-epoch']);
  // C の世代は鍵が違うので、取り込んでいない変更があるかを確かめられない。黙っては消さない
  assert.ok(a.svc.warnings().some((w) => w.kind === 'old-epoch-blind'));
  await assert.rejects(a.svc.removeOldEpochs(), code('invalid'));
  await a.svc.removeOldEpochs({ discard: true });
  assert.deepEqual(a.svc.warnings(), []);
  assert.equal(await a.svc.readText(id), '0');
});

test('全再暗号化の途中で失敗しても、元の金庫がそのまま使える', async () => {
  const a = await device();
  await a.svc.create(PW);
  const id = await a.svc.createFile(null, 'b.bin', null, bytes(5000));
  const before = [...a.storage.files.keys()].sort();
  const write = a.storage.write.bind(a.storage);
  for (const failAt of [1, 4, 6, 7, 8]) {
    let n = 0;
    a.storage.write = async (p, d) => {
      if (++n === failAt) throw new Error('disk full');
      return write(p, d);
    };
    await assert.rejects(a.svc.reencryptAll(PW, PW2), code('io'), `失敗位置 ${failAt}`);
    assert.deepEqual([...a.storage.files.keys()].sort(), before);
  }
  a.storage.write = write;
  a.svc.lock();
  await a.svc.unlock(PW);
  assert.deepEqual(Buffer.from(await a.svc.read(id)), Buffer.from(bytes(5000)));
});

test('届いていない項目がある間は、全再暗号化と前の世代の削除を始めない', async () => {
  const [a, b] = await pair();
  await a.svc.createFile(null, 'x.bin', null, bytes(2000));
  for (const [k, v] of a.storage.files) if (!k.includes('/data/')) b.storage.files.set(k, v);
  await b.svc.refresh();
  await assert.rejects(b.svc.reencryptAll(PW, PW2), code('not-arrived'));
  await a.svc.reencryptAll(PW, PW2);
  const c = await device(new Map([...a.storage.files].filter(([k]) => !k.includes('/meta/'))));
  await c.svc.unlock(PW2);
  assert.ok(c.svc.warnings().some((w) => w.kind === 'incomplete-epoch' && w.count === 1));
  await assert.rejects(c.svc.removeOldEpochs(), code('not-arrived'));
});

test('ロック: 途中の処理が結果を返さず、Blob URL が読めなくなる', async () => {
  const a = await device();
  await a.svc.create(PW);
  const id = await a.svc.createFile(null, 'p.png', null, bytes(3000));
  const blob = await a.svc.blobUrl(id);
  assert.equal((await (await fetch(blob.url)).arrayBuffer()).byteLength, 3000);
  const order: string[] = [];
  a.svc.on((e) => {
    if (e.type === 'phase') order.push(e.phase);
  });
  const reading = assert.rejects(a.svc.read(id), code('locked'));
  const writing = assert.rejects(a.svc.createFile(null, 'q', null, bytes(9000)), code('locked'));
  a.svc.lock();
  order.push('lock から戻った');
  assert.deepEqual(order, ['locked', 'lock から戻った']);
  await reading;
  await writing;
  await assert.rejects(fetch(blob.url));
  await a.svc.unlock(PW);
  assert.equal(a.svc.items().length, 1);
});

test('整理: 最新・分岐・期間内の版と、共有された内容を消さない', async () => {
  const [a, b] = await pair();
  const id = await a.svc.createFile(null, 'n.md', null, encodeText('一'));
  clock += DAY;
  await a.svc.write(id, a.svc.item(id)!.revId, encodeText('二'));
  await a.svc.rename(id, 'm.md');
  await sync(a, b);
  await b.svc.write(id, b.svc.item(id)!.revId, encodeText('B'));
  await a.svc.write(id, a.svc.item(id)!.revId, encodeText('A'));
  await sync(a, b);
  assert.equal(await a.svc.prune({ retentionDays: 30 }), 0);
  clock += 40 * DAY;
  assert.equal(await a.svc.prune({ retentionDays: 0 }), 0);
  assert.equal(await a.svc.prune({ retentionDays: 30 }), 3);
  assert.equal(a.svc.revisions(id).length, 2);
  for (const r of a.svc.revisions(id)) await a.svc.readText(id, r.revId);
  b.storage.files = new Map(a.storage.files);
  await b.svc.refresh();
  assert.deepEqual(b.svc.warnings(), [], '他の端末の整理を、巻き戻しと間違えない');
  assert.equal((await b.svc.proposeMerge(id)).clean, false);
});

/** 当たった所を [ ] で囲んで、文字で比べられるようにする */
const marked = (h: SearchHit, text: string): string => h.marks(text).reduceRight((s, [a, b]) => `${s.slice(0, a)}[${s.slice(a, b)}]${s.slice(b)}`, text);
const plain = (hits: SearchHit[]): Omit<SearchHit, 'marks'>[] => hits.map(({ marks: _, ...h }) => h);

test('探す: 名前・フォルダー・本文を、表記の揺れを無くして、空白区切りの全部の語で', async () => {
  const a = await device();
  await a.svc.create(PW);
  const work = await a.svc.createFolder(null, '証明書・資料');
  const sub = await a.svc.createFolder(work, '契約');
  const add = (parent: string | null, name: string, body: string): Promise<string> => a.svc.createFile(parent, name, null, encodeText(body));
  const git = await add(null, 'GitHub.md', '一行目\nトークン ＡＢＣ123');
  const rent = await add(sub, '賃貸の更新.md', '管理会社へ連絡\n更新料は ﾊﾟｽﾎﾟｰﾄ と同じ封筒');
  const bank = await add(work, '銀行口座.md', '支店名とカード');
  const find = async (q: string): Promise<string[]> => (await a.svc.search(q)).map((h) => h.itemId);

  assert.deepEqual(plain(await a.svc.search('github')), [{ itemId: git, path: '', excerpt: null, fuzzy: false }]);
  assert.deepEqual(plain(await a.svc.search('abc')), [{ itemId: git, path: '', excerpt: 'トークン ＡＢＣ123', fuzzy: false }]);
  assert.deepEqual(plain(await a.svc.search('ＧＩＴ')), [{ itemId: git, path: '', excerpt: null, fuzzy: false }]);
  assert.deepEqual(plain(await a.svc.search('パスポート')), [{ itemId: rent, path: '証明書・資料/契約', excerpt: '更新料は ﾊﾟｽﾎﾟｰﾄ と同じ封筒', fuzzy: false }]);
  assert.deepEqual(await find('ぱすぽーと'), [rent], 'ひらがなでも、カタカナに当たる');
  assert.deepEqual(await find('契約'), [sub, rent], 'フォルダーの名前と、その中の物');
  assert.deepEqual(await find('更新　封筒'), [rent], '全角の空白でも区切る。名前と本文に分かれていてもよい');
  assert.deepEqual(await find('契約 賃貸 管理会社'), [rent]);
  assert.deepEqual((await a.svc.search('賃貸 GitHub')).map((h) => h.fuzzy), [true, true], '全部は無い時は、近い候補としてだけ出す');
  assert.deepEqual(await find('無い'), []);
  assert.deepEqual(await find('  　 '), []);

  assert.deepEqual(plain(await a.svc.search('銀座')), [{ itemId: bank, path: '証明書・資料', excerpt: null, fuzzy: true }], '飛び飛びの一致');
  for (const typo of ['githb', 'gitthub', 'gothub', 'gihtub']) assert.deepEqual(await find(typo), [git], typo);
  assert.deepEqual(await find('支店めい'), [bank], '変換の途中でも、分かる所で当てる');
  assert.deepEqual(await find('124'), [], '数字は 1 文字違えば別の物');
});

test('探す: 近い順に並べる', async () => {
  const a = await device();
  await a.svc.create(PW);
  const dir = await a.svc.createFolder(null, '保険証 控え');
  const add = (parent: string | null, name: string, body = ''): Promise<string> => a.svc.createFile(parent, name, null, encodeText(body));
  const loose = await add(null, '保管した危険物の証書.md');
  const body = await add(null, 'メモ.md', '引き出しに保険証がある');
  const inPath = await add(dir, '写し.md');
  const middle = await add(null, '健康保険証.md');
  const word = await add(null, '父 保険証.md');
  const head = await add(null, '保険証の番号.md');
  const same = await add(null, '保険証.md');
  assert.deepEqual((await a.svc.search('保険証')).map((h) => h.itemId), [same, dir, head, word, middle, inPath, body, loose]);
  assert.deepEqual((await a.svc.search('保険証')).filter((h) => h.fuzzy).map((h) => h.itemId), [loose], '補った一致は、必ず後ろ');
  assert.deepEqual(new Set((await a.svc.search('ほけんしょう')).filter((h) => !h.fuzzy).map((h) => h.itemId)), new Set([same, dir, head, word, middle, inPath, body]), '読みがなでも、同じ物に当たる');
});

test('探す: 書き方の揺れ・読みがな・変換ミス・長い語・話し言葉でも当たり、当たった所を示す', async () => {
  const a = await device();
  await a.svc.create(PW);
  const add = (name: string, body = ''): Promise<string> => a.svc.createFile(null, name, null, encodeText(body));
  const lease = await add('賃貸契約.md', '更新料は家賃の 1 か月分\n申し込みは 2 か月前まで\n管理会社 0120-000-556');
  const gym = await add('ジム.md', '会費は月 8,000 円\n解約は前の月の 10 日までに店で手続き');
  const card = await add('名刺_髙橋さん.jpg');
  const server = await add('サーバー.md', '部屋の隅');
  for (let i = 0; i < 12; i++) await add(`雑記${i}.md`, '今日は良い天気だった');
  for (const [q, want, text, shown] of [
    ['ちんたいけいやく', lease, '賃貸契約.md', '[賃貸契約].md'],
    ['申込', lease, '申し込みは 2 か月前まで', '[申し込]みは 2 か月前まで'],
    ['0120000556', lease, '管理会社 0120-000-556', '管理会社 [0120-000-556]'],
    ['更新量', lease, '更新料は家賃の 1 か月分', '[更新料]は家賃の 1 か月分'],
    ['賃貸更新料', lease, '更新料は家賃の 1 か月分', '[更新料]は家賃の 1 か月分'],
    ['ジムの解約っていつまで', gym, '解約は前の月の 10 日までに店で手続き', '[解約]は前の月の 10 日までに店で手続き'],
    ['高橋', card, '名刺_髙橋さん.jpg', '名刺_[髙橋]さん.jpg'],
    ['サーバ', server, 'サーバー.md', '[サーバー].md'],
    ['シム 会費', gym, 'ジム.md', '[ジム].md'],
  ] as const) {
    const hits = await a.svc.search(q);
    assert.equal(hits[0]?.itemId, want, q);
    assert.equal(marked(hits[0]!, text), shown, q);
  }
  assert.deepEqual(await a.svc.search('水族館の年間パス'), [], '無い物を探した時に、関係ない物を並べない');
});

test('探す: 質問集 120 問で、当たる数が減っていない', async () => {
  const { docs, queries } = JSON.parse(await readFile(new URL('./search-eval.json', import.meta.url), 'utf8')) as {
    docs: { id: string; folder: string; name: string; body: string }[];
    queries: { q: string; want: string[] }[];
  };
  const base = { revId: 'r', mime: null, size: 0, createdAt: 0, conflict: false, orphan: false };
  const items = new Map<string, ItemInfo>();
  const folder = (path: string): string => {
    const parts = path.split('/');
    if (!items.has(path)) items.set(path, { ...base, id: path, kind: 'folder', name: parts.pop()!, parentId: parts.length ? folder(parts.join('/')) : null, modifiedAt: 0 });
    return path;
  };
  docs.forEach((d, i) => items.set(d.id, { ...base, id: d.id, kind: 'file', name: d.name, parentId: d.folder ? folder(d.folder) : null, modifiedAt: i }));
  const index = new SearchIndex();
  index.sync(items);
  for (const d of docs) if (d.body) index.setBody(d.id, 'r', d.body);
  let good = 0;
  for (const { q, want } of queries) {
    const files = index.find(parseQuery(q)).filter((h) => items.get(h.itemId)!.kind === 'file');
    if (want.length) good += Number(files.slice(0, 5).some((h) => want.includes(h.itemId)));
    else assert.ok(files.length <= 5 && files.every((h) => h.fuzzy), `無い物「${q}」に ${files.length} 件`);
  }
  assert.ok(good >= 102, `108 問のうち、5 位以内に出たのは ${good} 問`);
});

test('探す: #タグ を集める。囲みの中・見出し・番号だけの物は数えない', async () => {
  const a = await device();
  await a.svc.create(PW);
  const x = await a.svc.createFile(null, 'x.md', null, encodeText('---\ntags: [仕事, 契約]\n---\n# 見出し\n#銀行 と #仕事/経費、#123\n```secret\n#ひみつ\n```\n`#コード`'));
  const y = await a.svc.createFile(null, 'y.md', null, encodeText('（#銀行）'));
  assert.deepEqual((await a.svc.tags()).map((t) => [t.name, t.ids.length]), [['銀行', 2], ['契約', 1], ['仕事', 1], ['仕事/経費', 1]]);
  assert.deepEqual(new Set((await a.svc.tags())[0]!.ids), new Set([x, y]));
});

test('探す: 変更・名前の変更・移動・削除・同期が、次の検索にそのまま出る', async () => {
  const [a, b] = await pair();
  const dir = await a.svc.createFolder(null, '旅行');
  const id = await a.svc.createFile(null, 'メモ.md', null, encodeText('りんご'));
  const find = async (q: string): Promise<string[]> => (await a.svc.search(q)).map((h) => h.itemId);
  assert.deepEqual(await find('りんご'), [id]);
  await a.svc.write(id, a.svc.item(id)!.revId, encodeText('みかん'));
  assert.deepEqual([await find('りんご'), await find('みかん')], [[], [id]]);
  await a.svc.rename(id, '果物.md');
  await a.svc.move(id, dir);
  assert.deepEqual([await find('メモ'), await find('旅行 果物 みかん')], [[], [id]]);
  await a.svc.rename(dir, '出張');
  assert.deepEqual([await find('旅行'), await find('出張 果物')], [[], [id]], '親の名前の変更');
  await sync(a, b);
  await b.svc.write(id, b.svc.item(id)!.revId, encodeText('ぶどう'));
  await sync(a, b);
  assert.deepEqual([await find('みかん'), await find('ぶどう')], [[], [id]], '同期で届いた版');
  await a.svc.remove(id);
  assert.deepEqual(await find('ぶどう'), []);
});

test('探す: 秘密欄の値を、抜粋に出さない', async () => {
  const a = await device();
  await a.svc.create(PW);
  await a.svc.createFile(null, 'x.md', null, encodeText('```js\nlet a = 1;\n```\n```secret\n銀行 PIN: hunter2-value\nhunter2-only\n```\n外の hunter3'));
  const line = async (q: string): Promise<string | null | undefined> => (await a.svc.search(q))[0]?.excerpt;
  assert.equal(await line('銀行'), '銀行 PIN: ••••••');
  assert.equal(await line('hunter2-value'), '銀行 PIN: ••••••');
  assert.equal(await line('hunter2-only'), '（秘密欄の中）');
  assert.equal(await line('hunter3'), '外の hunter3');
  assert.equal(await line('let'), 'let a = 1;');
  await a.svc.createFile(null, 'y.md', null, encodeText('- 一覧の中\n  ```secret\n  合言葉: nested-value\n  ```\n> ```secret\n> 鍵の番号: quoted-value\n> ```'));
  assert.equal(await line('合言葉'), '合言葉: ••••••');
  assert.equal(await line('quoted-value'), '鍵の番号: ••••••');
});

test('探す: 途中の結果を先に返し、中止でき、本文は 1 度しか読まない', async () => {
  const a = await device();
  await a.svc.create(PW);
  const named = await a.svc.createFile(null, 'りんご.md', null, encodeText('x'));
  const ids = [];
  for (let i = 0; i < 20; i++) ids.push(await a.svc.createFile(null, `n${i}.md`, null, encodeText(`本文にりんご ${i}`)));
  let reads = 0;
  const read = a.storage.read.bind(a.storage);
  a.storage.read = (p) => (reads++, read(p));
  const stop = new AbortController();
  const first = a.svc.search('りんご', stop.signal, (hits, left) => {
    assert.deepEqual([hits.map((h) => h.itemId), left], [[named], 21]);
    stop.abort();
  });
  assert.deepEqual(await first, []);
  assert.ok(reads <= 8, `中止した後も読み続けた: ${reads}`);
  assert.equal((await a.svc.search('りんご')).length, 21);
  assert.equal(reads, 21);
  let partial = 0;
  assert.equal((await a.svc.search('りんご', undefined, () => partial++)).length, 21);
  assert.deepEqual([reads, partial], [21, 0]);
});

test('探す: 索引はディスクに書かれず、ロックで同時に捨てる', async () => {
  const a = await device();
  await a.svc.create(PW);
  await a.svc.createFile(null, 'SECRETNAME.md', null, encodeText('SECRETBODY'));
  const files = [...a.storage.files.keys()].join();
  const local = JSON.stringify(a.local.load());
  assert.equal((await a.svc.search('secretbody')).length, 1);
  assert.equal([...a.storage.files.keys()].join(), files, '検索でファイルが増えた');
  assert.equal(JSON.stringify(a.local.load()), local, '検索で端末の記録が変わった');
  const { index } = (a.svc as unknown as { s: { index: SearchIndex } }).s;
  assert.ok(JSON.stringify([...(index as unknown as { docs: Map<string, unknown> }).docs]).includes('secretbody'));

  // 本文を読んでいる途中でロックしても、後から入らない
  await a.svc.createFile(null, 'late.md', null, encodeText('LATEBODY'));
  const running = a.svc.search('latebody');
  a.svc.lock();
  assert.equal((index as unknown as { docs: Map<string, unknown> }).docs.size, 0, 'ロックした時点で空になっていない');
  await assert.rejects(running, code('locked'));
  assert.equal((index as unknown as { docs: Map<string, unknown> }).docs.size, 0);
  assert.deepEqual(index.find(['late']), []);
  await assert.rejects(a.svc.search('secretbody'), code('locked'));
  await a.svc.unlock(PW);
  assert.equal((await a.svc.search('latebody')).length, 1);
});

test('別の金庫がある所には作らない', async () => {
  const a = await device();
  await a.svc.create(PW);
  const b = await device(a.storage.files);
  await assert.rejects(b.svc.create(PW2), code('invalid'));
});

// ---- 黙って失わないこと（0.1.1 では全部落ちる） ----

const textsOf = async (d: Device, id: string): Promise<string[]> => (await Promise.all(heads(d, id).map((r) => d.svc.readText(id, r)))).sort();

test('統合: 画面に見せていない版（途中で届いた版・3 つ目の分岐）は、置き換えずに分岐のまま残す', async () => {
  const [a, b] = await pair();
  const id = await a.svc.createFile(null, 'm.md', null, encodeText('0'));
  await sync(a, b);
  await a.svc.write(id, a.svc.item(id)!.revId, encodeText('A1'));
  await b.svc.write(id, b.svc.item(id)!.revId, encodeText('B1'));
  await sync(a, b);
  const m = await a.svc.proposeMerge(id);
  await b.svc.write(id, b.svc.revisions(id).find((r) => r.head && r.revId !== a.svc.revisions(id).find((x) => x.head)!.revId)!.revId, encodeText('B2'));
  await sync(a, b);
  await a.svc.resolve(id, { text: 'A1+B1' }, m.heads.map((h) => h.revId));
  await sync(a, b);
  for (const d of [a, b]) {
    assert.ok((await textsOf(d, id)).includes('B2'), '途中で届いた版が消えた');
    assert.ok((await textsOf(d, id)).includes('A1+B1'));
    assert.equal(d.svc.item(id)!.conflict, true);
  }

  const three = await a.svc.createFile(null, 't.md', null, encodeText('0'));
  const c = await device(a.storage.files);
  await c.svc.unlock(PW);
  await sync(a, b);
  for (const [d, t] of [[a, 'Aだけ'], [b, 'Bだけ'], [c, 'Cだけ']] as const) await d.svc.write(three, d.svc.item(three)!.revId, encodeText(t));
  await sync(a, b);
  await sync(a, c);
  const p = await a.svc.proposeMerge(three);
  const shown = p.heads.map((h) => h.revId);
  const hidden = heads(a, three).find((r) => !shown.includes(r))!;
  await a.svc.resolve(three, { text: '2つを統合' }, shown);
  assert.deepEqual(heads(a, three).includes(hidden), true, '3 つ目が消えた');
  assert.equal(heads(a, three).length, 2);
});

test('巻き戻し: 見えない新しい版がある間の保存は分岐にし、警告も消さない', async () => {
  const [a, b] = await pair();
  const id = await a.svc.createFile(null, 'r.md', null, encodeText('v1'));
  await sync(a, b);
  const before = new Set(a.storage.files.keys());
  await a.svc.write(id, a.svc.item(id)!.revId, encodeText('v2'));
  const lost = new Map([...a.storage.files].filter(([k]) => !before.has(k)));
  for (const k of lost.keys()) a.storage.files.delete(k);
  a.svc.lock();
  await a.svc.unlock(PW);
  assert.deepEqual(a.svc.warnings().map((w) => w.kind), ['rollback']);
  await a.svc.write(id, a.svc.item(id)!.revId, encodeText('v1 から書いた'));
  await a.svc.refresh();
  assert.deepEqual(a.svc.warnings().map((w) => w.kind), ['rollback'], '承知していないのに警告が消えた');
  for (const [k, v] of lost) a.storage.files.set(k, v);
  await sync(a, b);
  for (const d of [a, b]) assert.deepEqual(await textsOf(d, id), ['v1 から書いた', 'v2']);
  assert.deepEqual(a.svc.warnings(), []);
});

test('復元した版の内容は、別の端末の整理とすれ違っても消えない', async () => {
  const [a, b] = await pair();
  const id = await a.svc.createFile(null, 'p.md', null, encodeText('良い版'));
  const good = a.svc.item(id)!.revId;
  await a.svc.write(id, good, encodeText('悪い版'));
  await sync(a, b);
  const shared = new Set(a.storage.files.keys());
  clock += 40 * DAY;
  await b.svc.restore(id, good);
  await a.svc.prune({ retentionDays: 30 });
  // 消したことも、同期で相手へ伝わる
  const kept = new Set(a.storage.files.keys());
  for (const k of [...shared]) if (!kept.has(k)) b.storage.files.delete(k);
  await sync(a, b);
  for (const d of [a, b]) assert.equal(await d.svc.readText(id), '良い版');
});

test('前の世代の削除: 確かめられた前の世代だけを消し、鍵が未着の新しい世代や別の金庫は残す', async () => {
  const [a, b] = await pair();
  const id = await a.svc.createFile(null, 'x.md', null, encodeText('本文'));
  await sync(a, b);
  const oldFiles = new Set(a.storage.files.keys());
  await a.svc.reencryptAll(PW, PW2);
  const fresh = [...a.storage.files].filter(([k]) => !oldFiles.has(k));
  // b には、新しい世代の中身だけが先に届いた（鍵は未着）
  for (const [k, v] of fresh) if (!k.startsWith('keys/')) b.storage.files.set(k, v);
  await b.svc.refresh();
  assert.deepEqual(b.svc.warnings().map((w) => w.kind), ['unknown-epoch']);
  await assert.rejects(b.svc.removeOldEpochs(), code('invalid'));
  for (const [k] of fresh) if (!k.startsWith('keys/')) assert.ok(b.storage.files.has(k), '新しい世代が消えた');

  // link.enc が未着の間は、何が足りないか分からないので消さない
  const c = await device(new Map([...a.storage.files].filter(([k]) => !k.endsWith('/link.enc'))));
  await c.svc.unlock(PW2);
  assert.ok(c.svc.warnings().some((w) => w.kind === 'incomplete-epoch'));
  await assert.rejects(c.svc.removeOldEpochs(), code('not-arrived'));

  // 取り込んでいない変更がある間は、捨てると言わない限り消さない
  const late = await device(new Map([...a.storage.files].filter(([k]) => oldFiles.has(k))));
  await late.svc.unlock(PW);
  await late.svc.write(id, late.svc.item(id)!.revId, encodeText('後から届いた'));
  syncFiles(a, late);
  await a.svc.refresh();
  await assert.rejects(a.svc.removeOldEpochs(), code('invalid'));
  await a.svc.removeOldEpochs({ discard: true });
  assert.deepEqual(a.svc.warnings(), []);
  assert.equal(await a.svc.readText(id), '本文');
  assert.equal(new Set([...a.storage.files.keys()].map((k) => k.split('/')[0])).size, 2);
});

test('世代ごとの巻き戻しを検知し、承知するまで書き込まない', async () => {
  const a = await device();
  await a.svc.create(PW);
  const id = await a.svc.createFile(null, 'x.md', null, encodeText('本文'));
  const old = new Map(a.storage.files);
  await a.svc.reencryptAll(PW, PW2);
  a.svc.lock();
  a.storage.files = old;
  await a.svc.unlock(PW);
  assert.ok(a.svc.warnings().some((w) => w.kind === 'rollback'));
  await assert.rejects(a.svc.write(id, a.svc.item(id)!.revId, encodeText('漏れた世代へ')), code('invalid'));
  a.svc.dismissRollback();
  await a.svc.write(id, a.svc.item(id)!.revId, encodeText('承知した後'));
});

const keyPaths = (d: Device): string[] => [...d.storage.files.keys()].filter((k) => k.startsWith('keys/'));

test('鍵ファイル: 片方が壊れても開け、作り直す。両方が壊れたら、パスワード違いと言わない', async () => {
  const a = await device();
  await a.svc.create(PW);
  a.svc.lock();
  const [main, copy] = keyPaths(a) as [string, string];
  const good = a.storage.files.get(main)!;
  const spoil = (raw: Uint8Array, at: number): Uint8Array => raw.map((v, i) => (i === at ? v ^ 1 : v));
  // ヘッダーの中・包んだ鍵の中・途中で切れた物
  for (const evil of [spoil(good, 20), spoil(good, good.length - 40), good.slice(0, 50)]) {
    for (const path of [main, copy]) {
      const b = await device(new Map(a.storage.files).set(path, evil));
      await b.svc.unlock(PW);
      assert.deepEqual(b.svc.warnings().map((w) => w.kind), ['damaged-key']);
      assert.deepEqual(keyPaths(b).map((k) => Buffer.compare(b.storage.files.get(k)!, good)), [0, 0]);
      b.svc.lock();
      await b.svc.unlock(PW);
      assert.deepEqual(b.svc.warnings(), []);
    }
  }
  // 0.1 で作った金庫は鍵ファイルが 1 つ。開いた時に控えを足す
  a.storage.files.delete(copy);
  await a.svc.unlock(PW);
  assert.equal(keyPaths(a).length, 2);
  a.svc.lock();
  for (const k of keyPaths(a)) a.storage.files.set(k, spoil(good, good.length - 40));
  await assert.rejects(a.svc.unlock(PW), /変わっています/);
  await assert.rejects(a.svc.unlock('まったく違うパスワード 99'), /変わっています/);
});

test('偽の鍵ファイル: 前に開けた鍵を先に試し、無視すれば書ける。本物だったら、新しいパスワードで開ける', async () => {
  const [a, b] = await pair();
  const id = await a.svc.createFile(null, 'x.md', null, encodeText('本文'));
  await sync(a, b);
  // 新しい世代の鍵だけが届いた（偽物とも、同期の途中とも見分けられない）
  const before = new Set(a.storage.files.keys());
  await a.svc.reencryptAll(PW, PW2);
  const fresh = [...a.storage.files].filter(([k]) => !before.has(k));
  for (const [k, v] of fresh) if (k.startsWith('keys/')) b.storage.files.set(k, v);
  let runs = 0;
  const c = await device(b.storage.files, (...args) => (runs++, sodiumKdf(...args)));
  c.local.data = structuredClone(b.local.data);
  // 重い計算をさせる偽物も置く
  const { header, body } = parseContainer(fresh.find(([k]) => k.startsWith('keys/'))![1]);
  const json = encodeText(JSON.stringify({ ...header, key_id: 'f'.repeat(32), epoch_no: 99, kdf_params: { v: 19, m_kib: 262144, t: 10, p: 1 } }));
  const len = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0, json.length);
  c.storage.files.set(`keys/${'f'.repeat(32)}.enc`, new Uint8Array(Buffer.concat([[...b.storage.files.values()][0]!.slice(0, 5), len, json, body])));
  await c.svc.refresh();
  await c.svc.unlock(PW);
  assert.equal(runs, 2, '前に開けた鍵と、同じ重さの新しい鍵だけを試す');
  assert.ok(c.svc.warnings().some((w) => w.kind === 'newer-epoch'));
  await assert.rejects(c.svc.rename(id, 'y.md'), code('invalid'));
  await c.svc.ignoreNewer();
  await c.svc.rename(id, 'y.md');
  c.svc.lock();
  await c.svc.unlock(PW);
  assert.ok(!c.svc.warnings().some((w) => w.kind === 'newer-epoch'));
  await c.svc.rename(id, 'z.md');
  c.svc.lock();
  c.storage.files.delete(`keys/${'f'.repeat(32)}.enc`);
  for (const [k, v] of fresh) c.storage.files.set(k, v);
  await c.svc.unlock(PW2);
  assert.equal(await c.svc.readText(id), '本文');
});

test('同じパスワードに戻された新しい世代も、前の世代でなく新しい方を開く', async () => {
  const [a, b] = await pair();
  await a.svc.reencryptAll(PW, PW2);
  await a.svc.changePassword(PW2, PW);
  await a.svc.createFile(null, '新しい.md', null, encodeText('1'));
  b.svc.lock();
  syncFiles(a, b);
  await b.svc.unlock(PW);
  assert.deepEqual(b.svc.items().map((i) => i.name), ['新しい.md']);
});

test('同期ソフトにフォルダーやファイルの名前を変えられても、全部読める', async () => {
  const a = await device();
  await a.svc.create(PW);
  const id = await a.svc.createFile(null, 'x.bin', null, bytes(2500));
  await a.svc.reencryptAll(PW, PW2);
  await a.svc.removeOldEpochs();
  const epoch = [...a.storage.files.keys()].find((k) => k.endsWith('/link.enc'))!.split('/')[0]!;
  const moved = (f: (k: string) => string): Promise<Device> => device(new Map([...a.storage.files].map(([k, v]) => [f(k), v])));
  for (const f of [
    (k: string) => k.replace(epoch, `${epoch} (1)`),
    (k: string) => k.replace('keys/', 'keys (1)/'),
    (k: string) => k.replace('/data/', '/data 2/').replace('/meta/', '/meta 2/').replace('link.enc', 'link (1).enc'),
    (k: string) => k.replace('.enc', ' (1).enc'),
  ]) {
    const d = await moved(f);
    assert.equal(d.svc.phase(), 'locked');
    await d.svc.unlock(PW2);
    assert.deepEqual(d.svc.warnings(), []);
    assert.deepEqual(Buffer.from(await d.svc.read(id)), Buffer.from(bytes(2500)));
  }
  // 断片の片方の複製が壊れていれば、無事な方を使う
  const d = await device(a.storage.files);
  for (const [k, v] of a.storage.files) if (k.includes('/data/')) d.storage.files.set(k, v.slice(0, 40)).set(k.replace('.enc', ' (1).enc'), v);
  await d.svc.unlock(PW2);
  assert.deepEqual(Buffer.from(await d.svc.read(id)), Buffer.from(bytes(2500)));
});

test('端末の記録ごと複製した 2 台が、同じ番号で書いても、どちらの版も失わない', async () => {
  for (const extra of [0, 1, 2]) {
    const a = await device();
    await a.svc.create(PW);
    const id = await a.svc.createFile(null, 'x.md', null, encodeText('初め'));
    const b = await device(a.storage.files);
    b.local.data = structuredClone(a.local.data);
    await b.svc.unlock(PW);
    await a.svc.write(id, a.svc.item(id)!.revId, encodeText('a の版'));
    await b.svc.write(id, b.svc.item(id)!.revId, encodeText('b の版'));
    // b がさらに書くと、番号の上では a の版を置き換えてしまう
    for (let i = 0; i < extra; i++) await b.svc.write(id, b.svc.item(id)!.revId, encodeText(`b の版 ${i}`));
    await sync(a, b);
    await sync(a, b);
    await sync(a, b);
    assert.notEqual(a.local.data!.deviceId, b.local.data!.deviceId);
    const want = new Set(['a の版', extra ? `b の版 ${extra - 1}` : 'b の版']);
    for (const d of [a, b]) {
      const texts = new Set(await Promise.all(heads(d, id).map((h) => d.svc.readText(id, h))));
      assert.deepEqual(texts, want, `続けて書いた回数 ${extra}`);
      assert.equal(d.svc.item(id)!.conflict, true);
    }
    // 1 つにまとめれば、そのまま落ち着く
    const p = await a.svc.proposeMerge(id);
    await a.svc.resolve(id, { text: 'まとめた' }, p.heads.map((h) => h.revId));
    await sync(a, b);
    await sync(a, b);
    for (const d of [a, b]) {
      assert.equal(d.svc.item(id)!.conflict, false);
      assert.equal(await d.svc.readText(id), 'まとめた');
    }
  }
});

test('保存できない書きかけ: 暗号化して端末に退避し、次に解除した時に保存する', async () => {
  const [a, b] = await pair();
  const id = await a.svc.createFile(null, 'x.md', null, encodeText('初め'));
  const base = a.svc.item(id)!.revId;
  await sync(a, b);
  const events: unknown[] = [];
  a.svc.on((ev) => ev.type === 'drafts' && events.push(ev));
  await a.svc.stash({ id, baseRevId: base }, encodeText('途中 2 ひみつ'));
  await a.svc.stash({ name: '新しいノート.md', parentId: null }, encodeText('まだ無いノート'));
  a.svc.lock();
  assert.equal(a.local.data!.drafts!.length, 2);
  assert.doesNotMatch(JSON.stringify(a.local.data), /途中|ひみつ|まだ無い|新しいノート/);
  await a.svc.unlock(PW);
  assert.equal(await a.svc.readText(id), '途中 2 ひみつ');
  assert.equal(await a.svc.readText(a.svc.items().find((i) => i.name === '新しいノート.md')!.id), 'まだ無いノート');
  assert.deepEqual(events, [{ type: 'drafts', saved: 2, left: 0 }]);
  assert.deepEqual(a.local.data!.drafts, []);

  // 退避している間に、別の端末が書き換え、全部を暗号化し直した
  await sync(a, b);
  await a.svc.stash({ id, baseRevId: a.svc.item(id)!.revId }, encodeText('a の書きかけ'));
  a.svc.lock();
  await b.svc.write(id, b.svc.item(id)!.revId, encodeText('b の版'));
  await b.svc.reencryptAll(PW, PW2);
  syncFiles(a, b);
  await a.svc.unlock(PW2);
  const texts = await Promise.all(a.svc.items().filter((i) => i.kind === 'file').map((i) => a.svc.readText(i.id)));
  assert.ok(texts.includes('a の書きかけ') && texts.includes('b の版'), texts.join());

  // 書き込めない間は、消さずに残す
  await a.svc.stash({ id, baseRevId: a.svc.item(id)!.revId }, encodeText('まだ書けない'));
  a.svc.lock();
  const write = a.storage.write.bind(a.storage);
  a.storage.write = async () => {
    throw new Error('disk full');
  };
  await a.svc.unlock(PW2);
  assert.equal(a.local.data!.drafts!.length, 1);
  a.svc.lock();
  a.storage.write = write;
  await a.svc.unlock(PW2);
  assert.equal(await a.svc.readText(id), 'まだ書けない');
});

test('同じノートを 2 か所で書きかけていた時は、両方を退避し、分岐として両方を戻す', async () => {
  const [a] = await pair();
  const id = await a.svc.createFile(null, 'x.md', null, encodeText('初め'));
  const baseRevId = a.svc.item(id)!.revId;
  for (const text of ['片方', 'もう片方']) await a.svc.stash({ id, baseRevId }, encodeText(text));
  a.svc.lock();
  await a.svc.unlock(PW);
  const heads = a.svc.revisions(id).filter((r) => r.head);
  assert.deepEqual((await Promise.all(heads.map((r) => a.svc.readText(id, r.revId)))).sort(), ['もう片方', '片方'].sort());
  assert.equal(a.svc.item(id)!.conflict, true);
  assert.deepEqual(a.local.data!.drafts, []);
});

test('2 台で別々にパスワードを変えたら知らせ、もう一度変えると 1 つになる', async () => {
  const [a, b] = await pair();
  await a.svc.changePassword(PW, PW2);
  await b.svc.changePassword(PW, 'third password third');
  a.svc.lock();
  syncFiles(a, b);
  await a.svc.unlock(PW2);
  assert.deepEqual(a.svc.warnings().map((w) => [w.kind, w.count]), [['two-passwords', 2]]);
  await a.svc.changePassword(PW2, 'fourth password fourth');
  assert.deepEqual(a.svc.warnings(), []);
  assert.equal(keyPaths(a).length, 2);
  a.svc.lock();
  await assert.rejects(a.svc.unlock('third password third'), code('wrong-password'));
});

test('前に開いた金庫が見当たらない時は、新しく作る前に分かる', async () => {
  const a = await device();
  assert.equal(a.svc.missing(), false);
  await a.svc.create(PW);
  a.svc.lock();
  assert.equal(a.svc.missing(), false);
  a.storage.files.clear();
  await a.svc.refresh();
  assert.equal(a.svc.phase(), 'absent');
  assert.equal(a.svc.missing(), true);
});

test('弱いパスワードを断り、おすすめは毎回違って断られない', () => {
  for (const p of ['short', 'aaaaaaaaaaaaaaaa', '1234567890123456', 'password123456', 'Passw0rdPassword', 'abcabcabcabcabc', 'qwertyqwerty1234', 'ああああああああああああ', 'aabbccddeeffgg'])
    assert.ok(weakness(p), p);
  for (const p of [PW, PW2, 'third password third', 'さくら色の自転車で海まで行った日']) assert.equal(weakness(p), null, p);
  const made = Array.from({ length: 200 }, suggestPassword);
  assert.equal(new Set(made).size, 200);
  for (const p of made) {
    assert.match(p, /^([a-z]{6}-){3}[a-z]{6}$/);
    assert.equal(weakness(p), null, p);
  }
});

test('整理: 最新の内容が途中で切れている間は、無事な前の版を消さずに知らせる', async () => {
  const a = await device();
  await a.svc.create(PW);
  const id = await a.svc.createFile(null, 'x.md', null, encodeText('無事な版'));
  const good = a.svc.item(id)!.revId;
  const before = new Set(a.storage.files.keys());
  await a.svc.write(id, good, encodeText('新しい版'));
  const cut = [...a.storage.files.keys()].find((p) => !before.has(p) && p.includes('/data/'))!;
  const whole = a.storage.files.get(cut)!;
  a.storage.files.set(cut, whole.slice(0, 40));
  clock += 40 * DAY;
  assert.equal(await a.svc.prune({ retentionDays: 30 }), 0);
  assert.equal(await a.svc.readText(id, good), '無事な版');
  assert.ok(a.svc.warnings().some((w) => w.kind === 'unreadable' && w.count === 1));
  // 届き終われば、いつもどおり片付ける
  a.storage.files.set(cut, whole);
  assert.equal(await a.svc.prune({ retentionDays: 30 }), 1);
  assert.deepEqual(a.svc.warnings(), []);
});

test('書きかけを戻している間に退避した物を、消さない', async () => {
  const a = await device();
  await a.svc.create(PW);
  const [x, y] = [await a.svc.createFile(null, 'x.md', null, encodeText('x')), await a.svc.createFile(null, 'y.md', null, encodeText('y'))];
  await a.svc.stash({ id: x, baseRevId: a.svc.item(x)!.revId }, encodeText('x の書きかけ'));
  a.svc.lock();
  const write = a.storage.write.bind(a.storage);
  let slow: () => void = () => undefined;
  a.storage.write = async (p, d) => {
    await new Promise<void>((go) => (slow = go));
    return write(p, d);
  };
  const opening = a.svc.unlock(PW);
  while (a.svc.phase() !== 'unlocked') await new Promise((r) => setTimeout(r, 5));
  await a.svc.stash({ id: y, baseRevId: a.svc.item(y)!.revId }, encodeText('y の書きかけ'));
  a.storage.write = write;
  slow();
  await opening;
  assert.equal(await a.svc.readText(x), 'x の書きかけ');
  a.svc.lock();
  await a.svc.unlock(PW);
  assert.equal(await a.svc.readText(y), 'y の書きかけ');
});

test('端末の記録を残せなくても、解除と保存はでき、分岐を増やさず、知らせる', async () => {
  const a = await device();
  await a.svc.create(PW);
  const id = await a.svc.createFile(null, 'x.md', null, encodeText('0'));
  a.svc.lock();
  const save = a.local.save.bind(a.local);
  a.local.save = () => {
    throw new Error('QuotaExceededError');
  };
  await a.svc.unlock(PW);
  let rev = a.svc.item(id)!.revId;
  for (const t of ['1', '2', '3']) rev = await a.svc.write(id, rev, encodeText(t));
  assert.equal(heads(a, id).length, 1);
  await a.svc.refresh();
  assert.ok(a.svc.warnings().some((w) => w.kind === 'not-remembered'));
  // 退避は、残せなければ失敗と分かる。入り切らない物を抱えて、後の記録まで止めない
  await assert.rejects(a.svc.stash({ id, baseRevId: rev }, encodeText('書きかけ')));
  a.local.save = save;
  await a.svc.write(id, rev, encodeText('4'));
  assert.ok(!a.local.data!.drafts?.length);
});

test('解除の途中で書き込みに失敗しても、もう一度開ける。違うパスワードでは開かない', async () => {
  const a = await device();
  await a.svc.create(PW);
  const id = await a.svc.createFile(null, 'x.md', null, encodeText('0'));
  const old = structuredClone(a.local.data!);
  await a.svc.write(id, a.svc.item(id)!.revId, encodeText('1'));
  a.svc.lock();
  a.local.data = old; // 複製した端末と同じ形。解除の途中で、番号の枝を分ける書き込みが走る
  const write = a.storage.write.bind(a.storage);
  a.storage.write = async () => {
    throw new Error('disk full');
  };
  await a.svc.unlock(PW).catch(() => undefined);
  a.storage.write = write;
  if (a.svc.phase() !== 'unlocked') {
    await assert.rejects(a.svc.unlock('wrong password 123'), code('wrong-password'));
    await a.svc.unlock(PW);
  }
  assert.equal(await a.svc.readText(id), '1');
});

test('名前を変えられたフォルダーで、書きかけだったファイルも、届き終われば読む', async () => {
  const [a, b] = await pair();
  const known = new Set(a.storage.files.keys());
  const id = await a.svc.createFile(null, 'x.md', null, encodeText('届いた'));
  const moved = [...a.storage.files].filter(([p]) => !known.has(p)).map(([p, d]) => [p.replace(/^([0-9a-f]{32})\//, '$1 (1)/'), d] as const);
  for (const [p] of moved) b.storage.files.set(p, new Uint8Array(0));
  await b.svc.refresh();
  assert.equal(b.svc.item(id), null);
  assert.ok(b.svc.warnings().some((w) => w.kind === 'unreadable' && w.count === moved.length));
  for (const [p, d] of moved) b.storage.files.set(p, d);
  await b.svc.refresh();
  assert.equal(await b.svc.readText(id), '届いた');
  assert.deepEqual(b.svc.warnings(), []);
});

test('過去の版へ戻しても、今の名前と場所は変えない', async () => {
  const a = await device();
  await a.svc.create(PW);
  const dir = await a.svc.createFolder(null, '今の場所');
  const id = await a.svc.createFile(null, '昔の名前.md', null, encodeText('昔'));
  const old = a.svc.item(id)!.revId;
  await a.svc.write(id, old, encodeText('今'));
  await a.svc.rename(id, '今の名前.md');
  await a.svc.move(id, dir);
  await a.svc.restore(id, old);
  const now = a.svc.item(id)!;
  assert.deepEqual([now.name, now.parentId, await a.svc.readText(id)], ['今の名前.md', dir, '昔']);
});

test('分岐: 文字として読めない物でも、どちらを残すかを選べる', async () => {
  const [a, b] = await pair();
  const sjis = (n: number): Uint8Array => Uint8Array.from([0x82, 0xa0, n]);
  const id = await a.svc.createFile(null, 'x.csv', null, sjis(0x31));
  await sync(a, b);
  for (const [d, n] of [[a, 0x32], [b, 0x33]] as const) await d.svc.write(id, d.svc.item(id)!.revId, sjis(n));
  await sync(a, b);
  const p = await a.svc.proposeMerge(id);
  assert.equal(p.text, null);
  await a.svc.resolve(id, { keep: p.heads[1].revId }, p.heads.map((h) => h.revId));
  assert.equal(heads(a, id).length, 1);
});

test('探す: 種類の記録が文字でなくても、文字として開けるファイルの本文を探す', async () => {
  const a = await device();
  await a.svc.create(PW);
  await a.svc.createFile(null, 'app.toml', null, encodeText('port = "ひまわり"'));
  await a.svc.createFile(null, 'b.yaml', 'application/yaml', encodeText('key: ひまわり'));
  assert.equal((await a.svc.search('ひまわり')).length, 2);
});

test('解除: フォルダーの一覧は 1 回だけ読む（スマホでは 1 回に 0.5 秒かかる）', async () => {
  const a = await device();
  await a.svc.create(PW);
  await a.svc.createFile(null, 'a.md', null, encodeText('あ'));
  // 暗号化し直して、前の世代が残っている時も同じ
  for (const old of [false, true]) {
    if (old) await a.svc.reencryptAll(PW, PW2);
    a.svc.lock();
    let lists = 0;
    const { listAll } = a.storage;
    a.storage.listAll = (dir) => (lists++, listAll.call(a.storage, dir));
    await a.svc.unlock(old ? PW2 : PW);
    a.storage.listAll = listAll;
    assert.equal(lists, 1);
    assert.equal(a.svc.items().length, 1);
    assert.deepEqual(a.svc.warnings().map((w) => w.kind), old ? ['old-epoch-present'] : []);
  }
});

test('フォルダーの復元: 一緒に捨てた物だけを戻し、前に別に捨てた物はごみ箱に残す', async () => {
  const a = await device();
  await a.svc.create(PW);
  const make = async (parent: string | null, name: string): Promise<string> => a.svc.createFile(parent, name, null, encodeText(name));
  const dir = await a.svc.createFolder(null, '箱');
  const sub = await a.svc.createFolder(dir, '中');
  const gone = await a.svc.createFolder(dir, '前に捨てたフォルダー');
  const inGone = await make(gone, 'その中');
  const [x, y, before] = [await make(dir, 'x.md'), await make(sub, 'y.md'), await make(sub, '前に捨てた.md')];
  await a.svc.remove(before);
  await a.svc.remove(gone);
  await a.svc.remove(dir);
  await a.svc.restore(dir);
  assert.deepEqual([x, y, sub].map((i) => !!a.svc.item(i)), [true, true, true]);
  assert.deepEqual(a.svc.trash().map((i) => i.id).sort(), [before, gone, inGone].sort());
  await a.svc.restore(gone);
  assert.ok(a.svc.item(inGone));
});

test('整理: 端末の時計が大きく飛んだら、3 日続くまで待つ', async () => {
  const [a] = await pair();
  assert.equal(a.svc.clockSteady(), false);
  clock += 4 * DAY;
  assert.equal(a.svc.clockSteady(), true);
  clock += 400 * DAY;
  assert.equal(a.svc.clockSteady(), false, '1 年以上飛んだ直後');
  clock -= 400 * DAY;
  assert.equal(a.svc.clockSteady(), false, '戻った直後');
  clock += 2 * DAY;
  assert.equal(a.svc.clockSteady(), false);
  clock += 2 * DAY;
  assert.equal(a.svc.clockSteady(), true);
});

test('前の世代から取り込んだ変更を、整理の後にもう一度知らせない', async () => {
  const [a, b] = await pair();
  const id = await a.svc.createFile(null, 'n.md', null, encodeText('1'));
  await sync(a, b);
  await a.svc.reencryptAll(PW, PW2);
  await b.svc.write(id, b.svc.item(id)!.revId, encodeText('2'));
  syncFiles(a, b);
  await a.svc.refresh();
  assert.equal((await a.svc.oldChanges()).length, 1);
  assert.equal(await a.svc.importOldEpoch(), 1);
  const { heads: shown } = await a.svc.proposeMerge(id);
  await a.svc.resolve(id, { keep: shown[0]!.revId }, shown.map((h) => h.revId));
  clock += 60 * DAY;
  await a.svc.write(id, a.svc.item(id)!.revId, encodeText('3'));
  clock += 60 * DAY;
  await a.svc.prune({ retentionDays: 30 });
  await a.svc.refresh();
  assert.equal((await a.svc.oldChanges()).length, 0);
  assert.ok(!a.svc.warnings().some((w) => w.kind === 'old-epoch-changes'));
});

test('統合: 改行の種類の違いを食い違いにせず、保存で元の種類に戻す', async () => {
  const [a, b] = await pair();
  const id = await a.svc.createFile(null, 'n.md', null, encodeText('一\r\n二\r\n三\r\n四\r\n'));
  await sync(a, b);
  const rev = a.svc.item(id)!.revId;
  await a.svc.write(id, rev, encodeText('一改\n二\n三\n四\n'));
  await b.svc.write(id, rev, encodeText('一\r\n二\r\n三\r\n四改\r\n'));
  await sync(a, b);
  const p = await a.svc.proposeMerge(id);
  assert.deepEqual([p.clean, p.text], [true, '一改\n二\n三\n四改\n']);
  await a.svc.resolve(id, { text: p.text! }, p.heads.map((h) => h.revId));
  assert.equal(await a.svc.readText(id), '一改\r\n二\r\n三\r\n四改\r\n');
});

const texts = async (d: Device, id: string): Promise<string[]> => (await Promise.all(heads(d, id).map((r) => d.svc.readText(id, r)))).sort();
const save = (d: Device, id: string, text: string): Promise<string> => d.svc.write(id, d.svc.item(id)!.revId, encodeText(text));

test('3 つに分かれた項目で 2 つを統合しても、見せていない 3 つ目を黙って置き換えない', async () => {
  const [b, a] = await pair();
  const id = await b.svc.createFile(null, 'n.md', null, encodeText('元'));
  await sync(a, b);
  const c = await device(b.storage.files);
  await c.svc.unlock(PW);
  const old = a.svc.item(id)!.revId; // A の画面 1 が開いた版
  await save(b, id, 'B の追記');
  await sync(b, a);
  await sync(b, c);
  await save(a, id, 'A の画面 2');
  await a.svc.write(id, old, encodeText('A の画面 1'));
  await save(c, id, 'C');
  await sync(c, a);
  assert.deepEqual(await texts(a, id), ['A の画面 1', 'A の画面 2', 'C']);
  const { heads: shown } = await a.svc.proposeMerge(id);
  const seen = await Promise.all(shown.map((h) => a.svc.readText(id, h.revId)));
  await a.svc.resolve(id, { keep: shown[0]!.revId }, shown.map((h) => h.revId));
  const hidden = ['A の画面 1', 'A の画面 2', 'C'].find((t) => !seen.includes(t))!;
  assert.deepEqual(await texts(a, id), [seen[0]!, hidden].sort());
});

test('端末の記録ごと複製した 2 台の変更が、2 回に分かれて届いても、どちらも残る', async () => {
  const a = await device();
  await a.svc.create(PW);
  const [x, y] = [await a.svc.createFile(null, 'X.md', null, encodeText('x')), await a.svc.createFile(null, 'Y.md', null, encodeText('y'))];
  const b = await device(a.storage.files);
  b.local.data = structuredClone(a.local.data);
  await b.svc.unlock(PW);
  for (const [d, id, text] of [[a, x, 'A 1'], [a, x, 'A 2'], [b, x, 'B']] as const) await save(d, id, text);
  const first: [Map<string, Uint8Array>, Map<string, Uint8Array>] = [new Map(a.storage.files), new Map(b.storage.files)];
  for (const [d, id, text] of [[a, y, 'A 1'], [a, y, 'A 2'], [b, y, 'B']] as const) await save(d, id, text);
  for (const [k, v] of first[0]) b.storage.files.set(k, v);
  for (const [k, v] of first[1]) a.storage.files.set(k, v);
  await a.svc.refresh();
  await b.svc.refresh();
  for (let i = 0; i < 3; i++) await sync(a, b);
  for (const d of [a, b]) for (const id of [x, y]) assert.deepEqual([...new Set(await texts(d, id))], ['A 2', 'B']);
  // 読み直すたびに、枝を増やさない
  const before = a.storage.files.size;
  for (let i = 0; i < 3; i++) await sync(a, b);
  assert.equal(a.storage.files.size, before);
});

test('古い控えへ戻った後に書き続けても、後から届いた元の新しい版が残る', async () => {
  const a = await device();
  await a.svc.create(PW);
  const id = await a.svc.createFile(null, 'n.md', null, encodeText('元'));
  const backup = new Map(a.storage.files);
  await save(a, id, '戻る前の本文');
  const b = await device(a.storage.files);
  await b.svc.unlock(PW);
  a.storage.files.clear();
  for (const [k, v] of backup) a.storage.files.set(k, v);
  await a.svc.refresh();
  a.svc.dismissRollback();
  await save(a, id, '戻った後 1');
  await save(a, id, '戻った後 2');
  // 版が先、内容が後の順で届く
  for (const [k, v] of b.storage.files) if (!k.includes('/data/') && !a.storage.files.has(k)) a.storage.files.set(k, v);
  await a.svc.refresh();
  await sync(a, b);
  for (const d of [a, b]) assert.deepEqual([...new Set(await texts(d, id))], ['戻った後 2', '戻る前の本文']);
});

test('全再暗号化を 2 回した後でも、2 つ前の世代へ遅れて届いた変更を数え、取り込める', async () => {
  const [a, b] = await pair();
  const id = await a.svc.createFile(null, 'n.md', null, encodeText('元'));
  await sync(a, b);
  await save(b, id, 'B の変更');
  await b.svc.createFile(null, 'B の新しい.md', null, encodeText('B だけ'));
  await a.svc.reencryptAll(PW, PW2);
  await a.svc.reencryptAll(PW2, 'third password third');
  syncFiles(a, b);
  await a.svc.refresh();
  assert.equal((await a.svc.oldChanges()).length, 2);
  await assert.rejects(a.svc.removeOldEpochs(), code('invalid'));
  assert.equal(await a.svc.importOldEpoch(), 2);
  assert.deepEqual(await texts(a, id), ['B の変更', '元']);
  assert.ok(a.svc.items().some((i) => i.name === 'B の新しい.md'));
  await a.svc.removeOldEpochs();
  assert.deepEqual(a.svc.warnings(), []);
});

test('前の世代が残っていても、変化の無い読み直しで、前の世代の版を読み直さない', async () => {
  const [a] = await pair();
  for (let i = 0; i < 30; i++) await a.svc.createFile(null, `${i}.md`, null, encodeText(String(i)));
  await a.svc.reencryptAll(PW, PW2);
  await a.svc.refresh();
  let reads = 0;
  const read = a.storage.read.bind(a.storage);
  a.storage.read = (p) => (reads++, read(p));
  await a.svc.refresh();
  assert.ok(reads < 10, `${reads} 個`);
});

test('先端の求め方: 版が多くても、全部を比べた時と同じ', () => {
  let seed = 7;
  const rnd = (n: number): number => ((seed = (Math.imul(seed, 48271) >>> 0) % 2147483647) >>> 8) % n;
  for (let round = 0; round < 300; round++) {
    const revs = Array.from({ length: 1 + rnd(9) }, (_, i) => ({ rev_id: String(i), vv: Object.fromEntries(['a', 'b', 'c'].flatMap((d) => (rnd(2) ? [[d, 1 + rnd(3)]] : []))) }) as unknown as Revision);
    assert.deepEqual(headsOf(revs), revs.filter((r) => !revs.some((o) => supersedes(o, r))));
  }
  const many = Array.from({ length: 20_000 }, (_, i) => ({ rev_id: String(i), vv: { a: i + 1 } }) as unknown as Revision);
  const start = performance.now();
  assert.equal(headsOf(many).length, 1);
  assert.ok(performance.now() - start < 1000);
});

test('「前より古い」の警告の間に書き続けても、版の記録が太り続けない', async () => {
  const a = await device();
  await a.svc.create(PW);
  const id = await a.svc.createFile(null, 'n.md', null, encodeText('0'));
  const old = new Map(a.storage.files);
  await save(a, id, '1');
  a.storage.files.clear();
  for (const [k, v] of old) a.storage.files.set(k, v);
  await a.svc.refresh();
  assert.ok(a.svc.warnings().some((w) => w.kind === 'rollback'));
  for (let i = 0; i < 60; i++) await save(a, id, `続き ${i}`);
  assert.equal(heads(a, id).length, 1);
  const sizes = [...a.storage.files].filter(([k]) => k.includes('/meta/')).map(([, v]) => v.length);
  assert.ok(Math.max(...sizes) < 2000, String(Math.max(...sizes)));
});

test('「両方残す」は、長い名前でも読める名前の写しを作る', async () => {
  const [a, b] = await pair();
  const id = await a.svc.createFile(null, `1. ${'あ'.repeat(240)}`, 'text/markdown', encodeText('元'));
  await sync(a, b);
  await save(a, id, 'A');
  await save(b, id, 'B');
  await sync(a, b);
  const { heads: shown } = await a.svc.proposeMerge(id);
  await a.svc.resolve(id, { both: true }, shown.map((h) => h.revId));
  a.svc.lock();
  await a.svc.unlock(PW);
  assert.equal(a.svc.items().length, 2);
  assert.ok(a.svc.items().every((i) => i.name.length <= 255));
  assert.deepEqual(a.svc.warnings(), []);
});

test('統合案を保存しても、片方だけが変えた名前と場所が残る', async () => {
  const [a, b] = await pair();
  const [id, dir] = [await a.svc.createFile(null, 'n.md', null, encodeText('一\n二\n')), await a.svc.createFolder(null, '箱')];
  await sync(a, b);
  await a.svc.rename(id, '新しい名前.md');
  await a.svc.move(id, dir);
  await save(b, id, '一\n二改\n');
  await sync(a, b);
  const p = await a.svc.proposeMerge(id);
  assert.deepEqual([p.clean, p.text], [true, '一\n二改\n']);
  await a.svc.resolve(id, { text: p.text! }, p.heads.map((h) => h.revId));
  const now = a.svc.item(id)!;
  assert.deepEqual([now.name, now.parentId, now.conflict, await a.svc.readText(id)], ['新しい名前.md', dir, false, '一\n二改\n']);
});
