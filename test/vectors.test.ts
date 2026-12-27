import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { sha256Hex } from '../src/core/crypto.ts';
import { sodiumKdf } from '../src/core/kdf.ts';
import { createKinkoService } from '../src/core/service.ts';
import { MemoryLocalState, MemoryStorage } from '../src/core/storage.ts';
import { loadDir } from './files.ts';

const root = join(import.meta.dirname, '..');
interface Expected {
  password: string;
  items: { item_id: string; kind: string; path: string[]; conflict: boolean; heads: { rev_id: string; sha256: string }[] }[];
}
const expected = JSON.parse(readFileSync(join(root, 'vectors/expected.json'), 'utf8')) as Expected;

test('保存済みのテストベクタを、今の実装が読める（形式を変えたら失敗する）', async () => {
  const svc = await createKinkoService({ storage: new MemoryStorage(loadDir(join(root, 'vectors/vault'))), local: new MemoryLocalState(), kdf: sodiumKdf });
  await svc.unlock(expected.password);
  assert.deepEqual(svc.items().map((i) => i.id).sort(), expected.items.map((i) => i.item_id).sort());
  for (const e of expected.items) {
    const item = svc.item(e.item_id)!;
    assert.equal(item.name, e.path.at(-1));
    assert.equal(item.conflict, e.conflict);
    for (const h of e.heads) assert.equal(await sha256Hex(await svc.read(e.item_id, h.rev_id)), h.sha256);
  }
});

test('独立した復旧 CLI が、テストベクタの全内容を復旧する', () => {
  const out = mkdtempSync(join(tmpdir(), 'kinko-'));
  try {
    const run = spawnSync(process.execPath, [join(root, 'tools/kinko-recover.mjs'), join(root, 'vectors/vault'), '--out', join(out, 'r'), '--password-stdin'], {
      input: expected.password + '\n',
      encoding: 'utf8',
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const got = [...loadDir(join(out, 'r')).values()].map((b) => createHash('sha256').update(b).digest('hex')).sort();
    assert.deepEqual(got, expected.items.flatMap((i) => i.heads.map((h) => h.sha256)).sort());
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('仕様書だけから別に作られた金庫を、プラグインの実装が読める', { skip: !existsSync(join(root, 'tools/recover-fixture')) }, async () => {
  const dir = join(root, 'tools/recover-fixture');
  const fixture = JSON.parse(readFileSync(join(dir, 'expected.json'), 'utf8')) as Record<string, unknown>;
  assert.ok(typeof fixture.password === 'string');
  const files = new Map([...loadDir(dir)].flatMap(([k, v]) => { const m = /(?:^|\/)((?:keys|[0-9a-f]{32})\/.*\.enc)$/.exec(k); return m ? [[m[1]!, v] as const] : []; }));
  const svc = await createKinkoService({ storage: new MemoryStorage(files), local: new MemoryLocalState(), kdf: sodiumKdf });
  await svc.unlock(fixture.password);
  assert.deepEqual(svc.warnings().filter((w) => w.kind === 'unreadable' || w.kind === 'incomplete-epoch'), []);
  const want = new Set(JSON.stringify(fixture).match(/\b[0-9a-f]{64}\b/g) ?? []);
  assert.ok(want.size > 0);
  const got = new Set<string>();
  for (const i of svc.items()) if (i.kind === 'file') for (const r of svc.revisions(i.id)) if (r.head && !r.deleted) got.add(await sha256Hex(await svc.read(i.id, r.revId)));
  for (const h of got) assert.ok(want.has(h), 'expected.json に無い内容');
  assert.ok(got.size >= 4);
});
