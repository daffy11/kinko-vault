// 入口のファイルの片付け。本物の金庫と、偽の Vault で。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { App } from 'obsidian';
import { sodiumKdf } from '../src/core/kdf.ts';
import { createKinkoService } from '../src/core/service.ts';
import { MemoryLocalState, MemoryStorage } from '../src/core/storage.ts';
import { Entries, entryText } from '../src/entries.ts';

Object.assign(globalThis, { window: globalThis });
const PW = 'correct horse battery staple';
let clock = Date.now() - 100_000_000;
const now = (): number => (clock += 1000);
interface Fake {
  path: string;
  extension: string;
  stat: { mtime: number };
  text: string;
}
async function device(files?: Map<string, Uint8Array>) {
  const storage = new MemoryStorage(new Map(files));
  const local = new MemoryLocalState();
  const service = await createKinkoService({ storage, local, kdf: sodiumKdf, kdfParams: { v: 19, m_kib: 19456, t: 1, p: 1 }, segmentSize: 1000, now });
  const doors = new Map<string, Fake>();
  const state = { full: false, tabs: [] as string[] };
  const door = (path: string, id: string, mtime = now()): void => void doors.set(path, { path, extension: 'kinko', stat: { mtime }, text: entryText(id) });
  const vault = {
    getFiles: () => [...doors.values()],
    read: async (f: Fake) => f.text,
    getAbstractFileByPath: (p: string) => doors.get(p) ?? (p === '仕事' ? {} : null),
    create: async (p: string, text: string) => {
      if (state.full || doors.has(p)) throw new Error('置けない');
      doors.set(p, { path: p, extension: 'kinko', stat: { mtime: now() }, text });
    },
  };
  const workspace = { getLeavesOfType: () => state.tabs.map((file) => ({ getViewState: () => ({ state: { file } }) })) };
  const app = { vault, workspace, fileManager: { trashFile: async (f: Fake) => void doors.delete(f.path) } } as unknown as App;
  const entries = new Entries(app, () => service, () => undefined);
  service.on((ev) => {
    if (ev.type === 'items' || (ev.type === 'phase' && ev.phase === 'unlocked')) entries.soon();
    if (ev.type === 'phase' && ev.phase !== 'unlocked') entries.stop();
  });
  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 320));
  return {
    service, storage, local, doors, state, door, settle,
    paths: () => [...doors.keys()].sort(),
    kept: async () => JSON.parse((await service.kept()) ?? '[]') as { id: string; path: string }[],
    async trash(id: string) {
      await service.remove(id);
      entries.soon([id]);
      await settle();
    },
    async back(id: string) {
      await service.restore(id);
      await settle();
    },
  };
}
const make = async () => {
  const d = await device();
  await d.service.create(PW);
  const note = (name: string): Promise<string> => d.service.createFile(null, name, 'text/markdown', new TextEncoder().encode(name));
  const x = await note('銀行.md');
  d.door('仕事/銀行.kinko', x);
  await d.settle();
  return { d, x, note };
};
/** 同期。無くなった物は消さない */
const sync = (from: MemoryStorage, to: MemoryStorage, skip = /^$/): void => {
  for (const [k, v] of from.files) if (!skip.test(k)) to.files.set(k, v);
};

test('入口: 金庫のフォルダーや断片が一時的に見えなくても、戻す場所を忘れない', async () => {
  for (const gone of [/./, /\/data\//]) {
    const { d, x } = await make();
    await d.trash(x);
    assert.deepEqual([d.paths(), await d.kept()], [[], [{ id: x, path: '仕事/銀行.kinko' }]]);
    const lost = [...d.storage.files].filter(([k]) => gone.test(k));
    for (const [k] of lost) d.storage.files.delete(k);
    await d.service.refresh();
    await d.settle();
    for (const [k, v] of lost) d.storage.files.set(k, v);
    await d.service.refresh();
    await d.back(x);
    assert.deepEqual([d.paths(), await d.kept()], [['仕事/銀行.kinko'], []]);
  }
});

test('入口: ごみ箱へ移した記録だけが先に届いて消えても、全部が届けば戻る', async () => {
  const { d, x } = await make();
  await d.service.remove(x);
  const b = await device();
  sync(d.storage, b.storage, /\/data\//);
  b.door('仕事/銀行.kinko', x, 1);
  await b.service.unlock(PW);
  await b.settle();
  assert.deepEqual([b.service.trash().length, b.paths()], [0, []]);
  await d.service.restore(x);
  sync(d.storage, b.storage);
  await b.service.refresh();
  await b.settle();
  assert.deepEqual([b.service.item(x)?.name, b.paths()], ['銀行.md', ['仕事/銀行.kinko']]);
});

test('入口: 同じ場所を別のノートが使っても、両方の場所を覚えている', async () => {
  const { d, x, note } = await make();
  await d.trash(x);
  const y = await note('銀行 新.md');
  d.door('仕事/銀行.kinko', y);
  await d.trash(y);
  assert.equal((await d.kept()).length, 2);
  await d.back(x);
  assert.equal(d.doors.get('仕事/銀行.kinko')?.text, entryText(x));
});

test('入口: 置けなければ、次にまた試す。場所を覚えられなければ、消さない', async () => {
  const { d, x } = await make();
  await d.trash(x);
  d.state.full = true;
  await d.back(x);
  assert.deepEqual([d.paths(), (await d.kept()).length], [[], 1]);
  d.state.full = false;
  d.service.lock();
  await d.service.unlock(PW);
  await d.settle();
  assert.deepEqual([d.paths(), await d.kept()], [['仕事/銀行.kinko'], []]);
  const { save } = d.local;
  d.local.save = () => {
    throw new Error('いっぱい');
  };
  await d.trash(x);
  assert.deepEqual([d.paths(), await d.kept()], [['仕事/銀行.kinko'], []]);
  d.local.save = save;
  d.service.lock();
  await d.service.unlock(PW);
  await d.settle();
  assert.deepEqual([d.paths(), (await d.kept()).length], [[], 1]);
});

test('入口: 別の端末が戻して移した物を、元の場所にもう 1 つ作らない。開いているタブの入口は、閉じるまで残す', async () => {
  const { d, x } = await make();
  const b = await device(d.storage.files);
  b.door('仕事/銀行.kinko', x, 1);
  b.state.tabs = ['仕事/銀行.kinko'];
  await b.service.unlock(PW);
  await d.trash(x);
  sync(d.storage, b.storage);
  await b.service.refresh();
  await b.settle();
  assert.deepEqual(b.paths(), ['仕事/銀行.kinko']);
  b.state.tabs = [];
  b.service.lock();
  await b.service.unlock(PW);
  await b.settle();
  assert.deepEqual([b.paths(), (await b.kept()).length], [[], 1]);
  b.service.lock();
  await d.service.restore(x);
  sync(d.storage, b.storage);
  b.door('個人/口座.kinko', x);
  await b.service.unlock(PW);
  await b.settle();
  assert.deepEqual([b.paths(), await b.kept()], [['個人/口座.kinko'], []]);
});
