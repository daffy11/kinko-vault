// 形式仕様のテストベクタを作る: npm run vectors
// vectors/vault（金庫そのもの）と vectors/expected.json（正解）を作り直す。
import { argon2Sync, createDecipheriv, hkdfSync } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { encodeText, parseAs, sha256Hex } from '../src/core/crypto.ts';
import { sodiumKdf } from '../src/core/kdf.ts';
import { createKinkoService } from '../src/core/service.ts';
import { MemoryLocalState, MemoryStorage } from '../src/core/storage.ts';

const root = join(import.meta.dirname, '..', 'vectors');
const OLD = 'old password before leak';
const PASSWORD = '試験用 ﾊﾟｽﾜｰﾄﾞ correct horse 2026'; // 半角カナ: NFKC を忘れると開けない
let now = Date.UTC(2026, 11, 27);
const make = (files?: Map<string, Uint8Array>) => {
  const storage = new MemoryStorage(new Map(files));
  return createKinkoService({ storage, local: new MemoryLocalState(), kdf: sodiumKdf, segmentSize: 1000, now: () => (now += 1000) }).then((svc) => ({ storage, svc }));
};

const a = await make();
await a.svc.create(OLD);
const dir = await a.svc.createFolder(null, '仕事');
const sub = await a.svc.createFolder(dir, '画像と資料');
const note = await a.svc.createFile(dir, 'メモ.md', null, encodeText('# 見出し\n\n本文です。\n'));
const twin = await a.svc.createFile(dir, '分岐.md', null, encodeText('元の文\n'));
await a.svc.createFile(sub, '点.png', null, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
await a.svc.createFile(sub, 'pattern.bin', null, Uint8Array.from({ length: 2500 }, (_, i) => (i * 7) & 255));
await a.svc.createFile(null, '空.txt', null, new Uint8Array(0));
await a.svc.createFile(null, '../外へ出る名前'.replaceAll('/', '⁄'), null, encodeText('x'));
const gone = await a.svc.createFile(null, '消した.txt', null, encodeText('消した内容'));
await a.svc.write(note, a.svc.item(note)!.revId, encodeText('# 見出し\n\n直した本文です。\n'));
await a.svc.remove(gone);

const b = await make(a.storage.files);
await b.svc.unlock(OLD);
await a.svc.write(twin, a.svc.item(twin)!.revId, encodeText('端末 A の文\n'));
await b.svc.write(twin, b.svc.item(twin)!.revId, encodeText('端末 B の文\n'));
for (const [k, v] of b.storage.files) if (!a.storage.files.has(k)) a.storage.files.set(k, v);
await a.svc.refresh();
await a.svc.reencryptAll(OLD, PASSWORD);

// 鍵の途中の値は、src/core を使わず Node の標準機能だけで求める
const hex = (x: ArrayBuffer | Uint8Array): string => Buffer.from(x as Uint8Array).toString('hex');
const keys = [...a.storage.files].filter(([p]) => p.startsWith('keys/')).map(([path, raw]) => ({ path, ...parseAs(raw, 'key') }));
const steps = keys.map(({ path, header: h, aad, body }) => {
  const password = h.epoch_no === 1 ? OLD : PASSWORD;
  const ikm = argon2Sync('argon2id', { message: password.normalize('NFKC'), nonce: Buffer.from(h.salt, 'hex'), parallelism: 1, tagLength: 32, memory: h.kdf_params.m_kib, passes: h.kdf_params.t });
  const derive = (k: Uint8Array, salt: string, info: string): Buffer => Buffer.from(hkdfSync('sha256', k, Buffer.from(salt, 'hex'), info, 32));
  const kek = derive(ikm, h.vault_id, 'kinko/v1/kek');
  const d = createDecipheriv('aes-256-gcm', kek, body.subarray(0, 12)).setAAD(aad).setAuthTag(body.subarray(44, 60));
  const vmk = Buffer.concat([d.update(body.subarray(12, 44)), d.final()]);
  return { file: path, epoch_no: h.epoch_no, password, ikm: hex(ikm), kek: hex(kek), vmk: hex(vmk), wk: hex(derive(vmk, h.epoch_id, 'kinko/v1/dek-wrap')), mk: hex(derive(vmk, h.epoch_id, 'kinko/v1/key-mac')) };
});

const items = [];
for (const i of a.svc.items()) {
  const path = [i.name];
  for (let p = i.parentId; p; p = a.svc.item(p)!.parentId) path.unshift(a.svc.item(p)!.name);
  const heads = a.svc.revisions(i.id).filter((r) => r.head);
  items.push({
    item_id: i.id,
    kind: i.kind,
    path,
    conflict: i.conflict,
    heads: i.kind === 'file' ? await Promise.all(heads.map(async (r) => ({ rev_id: r.revId, size: r.size, sha256: await sha256Hex(await a.svc.read(i.id, r.revId)) }))) : [],
  });
}
items.sort((x, y) => (x.path.join('/') < y.path.join('/') ? -1 : 1));

rmSync(join(root, 'vault'), { recursive: true, force: true });
for (const [p, raw] of a.storage.files) {
  mkdirSync(dirname(join(root, 'vault', p)), { recursive: true });
  writeFileSync(join(root, 'vault', p), raw);
}
writeFileSync(
  join(root, 'expected.json'),
  JSON.stringify({ note: '試験専用の値。実際の金庫では使わないこと。', password: PASSWORD, current_epoch_no: 2, keys: steps.sort((x, y) => x.epoch_no - y.epoch_no), items }, null, 2) + '\n',
);
console.log(`vectors: ${a.storage.files.size} ファイル / ${items.length} 項目 / ${readdirSync(join(root, 'vault')).length} フォルダー`);
