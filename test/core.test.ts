import assert from 'node:assert/strict';
import { test } from 'node:test';
import { KinkoError, encodeText, openKeyFile, parseContainer, type Kdf, type KdfParams } from '../src/core/crypto.ts';
import { sodiumKdf } from '../src/core/kdf.ts';
import { merge3 } from '../src/core/revisions.ts';
import type { SearchIndex } from '../src/core/search.ts';
import { createKinkoService, type KinkoCore } from '../src/core/service.ts';
import { MemoryLocalState, MemoryStorage } from '../src/core/storage.ts';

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
    for (const at of [0, 4, 6, 12, 60, raw.length >> 1, raw.length - 40, raw.length - 1]) {
      const evil = raw.slice();
      evil[at]! ^= 1;
      const d = await device(a.storage.files);
      d.storage.files.set(path, evil);
      await assert.rejects(openAndRead(d), KinkoError, `${path} @${at}`);
    }
    const d = await device(a.storage.files);
    d.storage.files.set(path, raw.slice(0, -1));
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
  for (const evil of [{ m_kib: 4_000_000 }, { m_kib: 8 }, { t: 1000 }, { t: 0 }, { p: 4 }, { v: 16 }]) {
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
  await a.svc.resolve(id, { text: m.text! });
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
  await a.svc.resolve(gone, { keep: a.svc.item(gone)!.revId });
  await a.svc.resolve(id, { both: true });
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
  assert.equal(Object.values(a.local.data!.seen[id]!)[0], 3, '戻された状態で書いても、番号を使い回さない');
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
  assert.equal(keys(a), 1);
  b.svc.lock();
  syncFiles(a, b); // 古い鍵ファイルが b に残り、a にも戻ってくる
  await assert.rejects(b.svc.unlock(PW), (e: unknown) => code('wrong-password')(e) && /変更済み/.test((e as Error).message));
  await b.svc.unlock(PW2);
  assert.equal(await b.svc.readText(id), '中身');
  assert.equal(keys(b), 1, '置き換え済みの鍵を片付ける');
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
  assert.equal(await a.svc.importOldEpoch(), 1);
  assert.equal(await a.svc.readText(id), 'b の変更');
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
  await a.svc.removeOldEpochs();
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

  assert.deepEqual(await a.svc.search('github'), [{ itemId: git, path: '', excerpt: null, fuzzy: false }]);
  assert.deepEqual(await a.svc.search('abc'), [{ itemId: git, path: '', excerpt: 'トークン ＡＢＣ123', fuzzy: false }]);
  assert.deepEqual(await a.svc.search('ＧＩＴ'), [{ itemId: git, path: '', excerpt: null, fuzzy: false }]);
  assert.deepEqual(await a.svc.search('パスポート'), [{ itemId: rent, path: '証明書・資料/契約', excerpt: '更新料は ﾊﾟｽﾎﾟｰﾄ と同じ封筒', fuzzy: false }]);
  assert.deepEqual(await find('ぱすぽーと'), [rent], 'ひらがなでも、カタカナに当たる');
  assert.deepEqual(await find('契約'), [sub, rent], 'フォルダーの名前と、その中の物');
  assert.deepEqual(await find('更新　封筒'), [rent], '全角の空白でも区切る。名前と本文に分かれていてもよい');
  assert.deepEqual(await find('契約 賃貸 管理会社'), [rent]);
  assert.deepEqual(await find('賃貸 GitHub'), [], '1 つでも無ければ出さない');
  assert.deepEqual(await find('無い'), []);
  assert.deepEqual(await find('  　 '), []);

  assert.deepEqual(await a.svc.search('銀座'), [{ itemId: bank, path: '証明書・資料', excerpt: null, fuzzy: true }], '飛び飛びの一致');
  for (const typo of ['githb', 'gitthub', 'gothub', 'gihtub']) assert.deepEqual(await find(typo), [git], typo);
  assert.deepEqual(await find('支店めい'), []);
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
  assert.deepEqual((await a.svc.search('ほけんしょう')).map((h) => h.itemId), [], '読みがなは補わない');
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
