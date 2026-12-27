// 金庫の本体。鍵と一覧を持ち、保管場所への読み書きを順番に行う。
import type {
  BlobHandle,
  Id,
  ItemInfo,
  KinkoService,
  MergeProposal,
  RevisionInfo,
  SearchHit,
  VaultEvent,
  VaultPhase,
  Warning,
} from './api.ts';
import {
  DEFAULT_KDF,
  KinkoError,
  decodeText,
  encodeText,
  fromHex,
  isId,
  newId,
  openFile,
  openKeyFile,
  deriveEpochKeys,
  padJson,
  parseAs,
  randomBytes,
  sealFile,
  sealKeyFile,
  sha256Hex,
  toHex,
  verifyKeyFile,
  type Bytes,
  type EpochKeys,
  type Kdf,
  type KdfParams,
  type KeyHeader,
} from './crypto.ts';
import { guessMime, isText } from './mime.ts';
import {
  checkName,
  covers,
  distinctHeads,
  headsOf,
  merge3,
  mergeVv,
  parseRevision,
  preferred,
  supersedes,
  type Content,
  type Revision,
  type VersionVector,
} from './revisions.ts';
import { SearchIndex, parseQuery } from './search.ts';
import { writeNew, type LocalData, type LocalState, type Storage } from './storage.ts';

export interface ServiceOptions {
  storage: Storage;
  local: LocalState;
  kdf: Kdf;
  /** 新しく書く鍵の設定。試験だけで軽くする。 */
  kdfParams?: KdfParams;
  segmentSize?: number;
  now?: () => number;
}
export interface PruneOptions {
  /** 置き換えられてからこの日数が過ぎた版を消す。0 は消さない。 */
  retentionDays: number;
}
export interface KinkoCore extends KinkoService {
  /** 古い版を片付ける。戻り値は消した版の数。 */
  prune(opts: PruneOptions): Promise<number>;
}

const DAY = 86_400_000;
const MIN_PASSWORD = 12;
const metaPath = (epoch: string, rev: string): string => `${epoch}/meta/${rev.slice(0, 2)}/${rev}.enc`;
const dataPath = (epoch: string, obj: string): string => `${epoch}/data/${obj.slice(0, 2)}/${obj}.enc`;
const keyPath = (id: string): string => `keys/${id}.enc`;

/** items を同時に limit 個まで処理する。1 つ失敗したら新しく始めず、動いている物が全部止まってから失敗を投げる。 */
async function pool<T>(items: T[], limit: number, fn: (item: T, i: number) => Promise<void>): Promise<void> {
  let next = 0;
  let failure: { error: unknown } | null = null;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length && !failure) {
        const i = next++;
        try {
          await fn(items[i]!, i);
        } catch (error) {
          failure ??= { error };
        }
      }
    }),
  );
  if (failure) throw (failure as { error: unknown }).error;
}

interface LinkPayload {
  epoch_no: number;
  prev_epoch_id: string;
  prev_vmk: string;
  items: Record<string, VersionVector>;
  created_at: number;
}
function parseLink(payload: Uint8Array, keys: EpochKeys): LinkPayload {
  const l = JSON.parse(decodeText(payload)) as LinkPayload;
  if (l.epoch_no !== keys.epochNo || !isId(l.prev_epoch_id) || l.prev_epoch_id === keys.epochId || !/^[0-9a-f]{64}$/.test(l.prev_vmk) || !l.items || typeof l.items !== 'object')
    throw new KinkoError('corrupt', '前の世代との関係の記録が、仕様に合っていません。');
  return l;
}

/** 1 つの世代の、読めた版の一覧 */
class Epoch {
  readonly keys: EpochKeys;
  readonly revs = new Map<string, Revision>();
  readonly byItem = new Map<string, Revision[]>();
  /** 読めた版ファイルのパス → rev_id */
  readonly metaFiles = new Map<string, string>();
  readonly unreadable = new Set<string>();
  /** object_id → パス */
  objects = new Map<string, string>();
  constructor(keys: EpochKeys) {
    this.keys = keys;
  }

  add(rev: Revision, path: string): void {
    this.metaFiles.set(path, rev.rev_id);
    if (this.revs.has(rev.rev_id)) return;
    this.revs.set(rev.rev_id, rev);
    const list = this.byItem.get(rev.item_id);
    if (list) list.push(rev);
    else this.byItem.set(rev.item_id, [rev]);
  }
  forget(path: string): void {
    const id = this.metaFiles.get(path);
    this.metaFiles.delete(path);
    if (!id || [...this.metaFiles.values()].includes(id)) return;
    const rev = this.revs.get(id)!;
    this.revs.delete(id);
    const rest = this.byItem.get(rev.item_id)!.filter((r) => r !== rev);
    if (rest.length) this.byItem.set(rev.item_id, rest);
    else this.byItem.delete(rev.item_id);
  }
  /** フォルダーの今の状態に合わせる。読み込み済みの版は読み直さない（版ファイルは変わらない）。 */
  async sync(storage: Storage, listing?: string[], progress?: (done: number, total: number) => void): Promise<void> {
    const files = (listing ?? (await storage.listAll(this.keys.epochId))).filter((p) => p.startsWith(this.keys.epochId + '/') && p.endsWith('.enc'));
    const metas = new Set(files.filter((p) => p.startsWith(`${this.keys.epochId}/meta/`)));
    const objects = new Map<string, string>();
    for (const p of files) {
      const m = /\/data\/.*?([0-9a-f]{32})([^/]*)\.enc$/.exec(p);
      if (m && (!m[2] || !objects.has(m[1]!))) objects.set(m[1]!, p);
    }
    this.objects = objects;
    for (const p of [...this.metaFiles.keys()]) if (!metas.has(p)) this.forget(p);
    this.unreadable.clear();
    const fresh = [...metas].filter((p) => !this.metaFiles.has(p));
    let done = 0;
    await pool(fresh, 16, async (path) => {
      try {
        const { header, payload } = await openFile(this.keys, await storage.read(path), 'meta');
        this.add(parseRevision(payload, header.rev_id), path);
      } catch {
        this.unreadable.add(path);
      }
      progress?.(++done, fresh.length);
    });
  }
  itemVv(id: string): VersionVector {
    return mergeVv((this.byItem.get(id) ?? []).map((r) => r.vv));
  }
  available(c: Content | null): boolean {
    return !c || c.segments.every((s) => this.objects.has(s.id));
  }
  async readContent(storage: Storage, c: Content): Promise<Bytes> {
    const out = new Uint8Array(c.size);
    let offset = 0;
    for (const s of c.segments) {
      const path = this.objects.get(s.id);
      if (!path) throw new KinkoError('not-arrived', 'このファイルの内容は、まだ全部届いていません。同期が終わるのを待ってください。');
      const raw = await storage.read(path).catch(() => {
        throw new KinkoError('io', '内容を読み込めませんでした。');
      });
      const { header, payload } = await openFile(this.keys, raw, 'data');
      if (header.object_id !== s.id || payload.length !== s.size) throw new KinkoError('corrupt', '内容の断片が、記録と一致しません。');
      out.set(payload, offset);
      offset += s.size;
    }
    if ((await sha256Hex(out)) !== c.sha256) throw new KinkoError('corrupt', '内容が、記録と一致しません。');
    return out;
  }
}

interface Session {
  alive: boolean;
  epoch: Epoch;
  link: LinkPayload | null;
  readOnly: boolean;
  urls: Set<string>;
  /** 平文の索引。メモリにだけ置き、ロックで捨てる */
  index: SearchIndex;
}

export async function createKinkoService(opts: ServiceOptions): Promise<KinkoCore> {
  const service = new Service(opts);
  await service.refresh();
  return service;
}

class Service implements KinkoCore {
  private readonly o: ServiceOptions;
  private readonly storage: Storage;
  private readonly listeners = new Set<(ev: VaultEvent) => void>();
  private state: VaultPhase = 'absent';
  private s: Session | null = null;
  private localData: LocalData | null = null;
  private itemCache: Map<string, ItemInfo> | null = null;
  private warningList: Warning[] = [];
  private queue: Promise<unknown> = Promise.resolve();

  constructor(o: ServiceOptions) {
    this.o = o;
    this.storage = o.storage;
  }

  // ---- 状態 ----

  phase(): VaultPhase {
    return this.state;
  }
  on(cb: (ev: VaultEvent) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  warnings(): Warning[] {
    return [...this.warningList];
  }
  private emit(ev: VaultEvent): void {
    for (const cb of [...this.listeners]) {
      try {
        cb(ev);
      } catch {
        // 1 つの画面の失敗で、ほかの画面のロックを止めない
      }
    }
  }
  private setPhase(phase: VaultPhase): void {
    if (this.state === phase) return;
    this.state = phase;
    this.emit({ type: 'phase', phase });
  }
  private now(): number {
    return this.o.now?.() ?? Date.now();
  }
  private need(): Session {
    if (!this.s) throw new KinkoError('locked', '金庫はロックされています。');
    return this.s;
  }
  private needWritable(): Session {
    const s = this.need();
    if (s.readOnly) throw new KinkoError('invalid', '前の世代を開いているため、変更できません。新しいパスワードで開き直してください。');
    return s;
  }
  private check(s: Session): void {
    if (!s.alive) throw new KinkoError('locked', '処理の途中で金庫がロックされました。');
  }
  /** 書き込みを 1 つずつ順番に行う */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  // ---- 作成・解除・ロック ----

  private checkPassword(password: string): void {
    if ([...password.normalize('NFKC')].length < MIN_PASSWORD)
      throw new KinkoError('weak-password', `パスワードは ${MIN_PASSWORD} 文字以上にしてください。無作為に選んだ単語を 6 つ以上並べるのがおすすめです。`);
  }

  create(password: string): Promise<void> {
    return this.exclusive(async () => {
      this.checkPassword(password);
      if ((await this.storage.listAll('')).some((p) => p.endsWith('.enc')))
        throw new KinkoError('invalid', 'このフォルダーには、すでに金庫のファイルがあります。同期が終わるのを待ってから開いてください。');
      const vmk = randomBytes(32);
      try {
        const vaultId = newId();
        const epochId = newId();
        const key = await sealKeyFile(this.o.kdf, password, vmk, { vaultId, epochId, epochNo: 1, supersedes: [], now: this.now(), params: this.params() });
        await writeNew(this.storage, keyPath(key.keyId), key.raw);
        await this.start(await deriveEpochKeys(vmk, vaultId, epochId, 1), false);
      } finally {
        vmk.fill(0);
      }
    });
  }
  private params(): KdfParams {
    return this.o.kdfParams ?? DEFAULT_KDF;
  }

  private async keyFiles(): Promise<{ path: string; raw: Uint8Array; header: KeyHeader }[]> {
    const out: { path: string; raw: Uint8Array; header: KeyHeader }[] = [];
    let unsupported: KinkoError | null = null;
    for (const path of (await this.storage.listAll('keys')).filter((p) => p.endsWith('.enc'))) {
      try {
        const raw = await this.storage.read(path);
        const { header } = parseAs(raw, 'key');
        if (!out.some((k) => k.header.key_id === header.key_id && k.raw.length === raw.length && k.raw.every((b, i) => b === raw[i]))) out.push({ path, raw, header });
      } catch (e) {
        if (e instanceof KinkoError && e.code === 'unsupported') unsupported = e;
      }
    }
    if (!out.length) throw unsupported ?? new KinkoError('not-arrived', '鍵のファイルが読めません。同期が終わるのを待ってください。');
    return out;
  }

  /** パスワードで開ける鍵のうち、世代が最も新しい物を返す。vmk は呼び出し側が消す。 */
  private async openWith(password: string, onlyEpoch?: string) {
    const files = await this.keyFiles();
    const replaced = new Set(files.flatMap((f) => f.header.supersedes));
    const mine = this.o.local.load()?.vaultId;
    const order = files
      .filter((f) => !onlyEpoch || f.header.epoch_id === onlyEpoch)
      .sort(
        (a, b) =>
          Number(b.header.vault_id === mine) - Number(a.header.vault_id === mine) ||
          b.header.epoch_no - a.header.epoch_no ||
          Number(replaced.has(a.header.key_id)) - Number(replaced.has(b.header.key_id)) ||
          b.header.created_at - a.header.created_at,
      );
    let damaged: KinkoError | null = null;
    for (const f of order) {
      let opened;
      try {
        opened = await openKeyFile(this.o.kdf, password, f.raw);
      } catch (e) {
        if (e instanceof KinkoError && e.code === 'corrupt') {
          damaged = e;
          continue;
        }
        throw e;
      }
      if (!opened) continue;
      const family = [];
      for (const k of files) if (k.header.epoch_id === f.header.epoch_id && (await verifyKeyFile(opened.keys, k.raw))) family.push(k);
      if (family.some((k) => k !== f && k.header.supersedes.includes(f.header.key_id))) {
        opened.vmk.fill(0);
        throw new KinkoError('wrong-password', 'このパスワードは変更済みです。新しいパスワードを入力してください。');
      }
      const newer = files.some((k) => k.header.vault_id === f.header.vault_id && k.header.epoch_no > f.header.epoch_no);
      return { ...opened, family, newer };
    }
    throw damaged ?? new KinkoError('wrong-password', 'パスワードが違います。');
  }

  unlock(password: string): Promise<void> {
    return this.exclusive(async () => {
      if (this.s) return;
      const { vmk, keys, family, newer } = await this.openWith(password);
      vmk.fill(0);
      await this.start(keys, newer);
      // 置き換え済みと確かめられた鍵ファイルを片付ける（同期で消し残った物）
      const gone = new Set(family.flatMap((k) => k.header.supersedes));
      for (const k of family) if (gone.has(k.header.key_id)) await this.storage.remove(k.path).catch(() => undefined);
    });
  }

  private async start(keys: EpochKeys, readOnly: boolean): Promise<void> {
    const s: Session = { alive: true, epoch: new Epoch(keys), link: null, readOnly, urls: new Set(), index: new SearchIndex() };
    const old = this.o.local.load();
    this.localData =
      old && old.vaultId === keys.vaultId ? old : { deviceId: toHex(randomBytes(8)), vaultId: keys.vaultId, epochNo: keys.epochNo, seen: {} };
    await this.load(s);
    this.s = s;
    this.changed(s);
    this.setPhase('unlocked');
  }

  private async load(s: Session): Promise<void> {
    const listing = await this.storage.listAll('');
    await s.epoch.sync(this.storage, listing, (done, total) => {
      if (done === total || done % 50 === 0) this.emit({ type: 'progress', label: '一覧を読み込んでいます', done, total });
    });
    const linkFile = `${s.epoch.keys.epochId}/link.enc`;
    if (!s.link && s.epoch.keys.epochNo > 1 && listing.includes(linkFile)) {
      try {
        s.link = parseLink((await openFile(s.epoch.keys, await this.storage.read(linkFile), 'link')).payload, s.epoch.keys);
      } catch {
        s.epoch.unreadable.add(linkFile);
      }
    }
    await this.computeWarnings(s, listing);
  }

  lock(): void {
    const s = this.s;
    if (!s) return;
    s.alive = false;
    this.s = null;
    this.itemCache = null;
    this.warningList = [];
    for (const u of s.urls) URL.revokeObjectURL(u);
    s.urls.clear();
    s.index.drop();
    s.epoch.revs.clear();
    s.epoch.byItem.clear();
    s.link = null;
    this.setPhase('locked');
  }

  refresh(): Promise<void> {
    return this.exclusive(async () => {
      const s = this.s;
      if (!s) {
        const any = (await this.storage.listAll('')).some((p) => p.endsWith('.enc'));
        if (!this.s) this.setPhase(any ? 'locked' : 'absent');
        return;
      }
      const before = [...s.epoch.metaFiles.keys(), ...s.epoch.objects.keys()].sort().join();
      await this.load(s);
      this.check(s);
      if ([...s.epoch.metaFiles.keys(), ...s.epoch.objects.keys()].sort().join() !== before) this.changed(s);
      else this.emit({ type: 'warnings' });
    });
  }

  private async computeWarnings(s: Session, listing?: string[]): Promise<void> {
    const out: Warning[] = [];
    const add = (kind: Warning['kind'], count: number, message: string): void => {
      if (count) out.push({ kind, count, message });
    };
    const { epoch } = s;
    const seen = Object.entries(this.localData!.seen).filter(([id, vv]) => !covers(epoch.itemVv(id), vv)).length;
    add('rollback', seen, `${seen} 件が、この端末で前に見た時より古いか、見当たりません。同期の途中でなければ、古い内容へ戻された可能性があります。`);
    add('unreadable', epoch.unreadable.size, `${epoch.unreadable.size} 個のファイルが読めません。同期の途中か、壊れています。自動では消しません。`);
    if (s.link) {
      const missing = Object.entries(s.link.items).filter(([id, vv]) => !covers(epoch.itemVv(id), vv)).length;
      add('incomplete-epoch', missing, `暗号化し直した項目のうち ${missing} 件が、まだ届いていません。`);
    }
    const rivals = await this.rivals(s);
    if (s.readOnly) add('newer-epoch', 1, '前の世代を開いています。新しいパスワードで開き直してください。変更はできません。');
    else if (rivals.newer) add('newer-epoch', 1, '別の端末で、全部が暗号化し直されました。ロックして、新しいパスワードで開き直してください。');
    else if (rivals.tied)
      add('newer-epoch', 1, '2 台で同時に暗号化し直したため、金庫が 2 つに分かれています。もう片方にだけある変更を書き出してから、残す方の端末で、もう一度「全部を暗号化し直す」を行ってください。');
    else {
      const epochs = new Set((listing ?? (await this.storage.listAll(''))).map((p) => p.split('/')[0]!).filter(isId));
      epochs.delete(epoch.keys.epochId);
      if (epochs.size) {
        const pending = (await this.pendingOld(s).catch(() => null))?.list.length ?? 0;
        add('old-epoch-changes', pending, `前の世代に、取り込んでいない変更が ${pending} 件あります。心当たりがある時だけ取り込んでください。`);
        add('old-epoch-present', epochs.size, '前の世代のファイルが残っています。全部の端末で新しい世代を確認してから消してください。');
      }
    }
    if (s.alive) this.warningList = out;
  }

  /** 今の世代より新しい世代と、同じ番号の別の世代があるか */
  private async rivals(s: Session): Promise<{ newer: boolean; tied: boolean }> {
    const { vaultId, epochId, epochNo } = s.epoch.keys;
    const others = (await this.keyFiles().catch(() => [])).map((k) => k.header).filter((h) => h.vault_id === vaultId && h.epoch_id !== epochId);
    return { newer: others.some((h) => h.epoch_no > epochNo), tied: others.some((h) => h.epoch_no === epochNo) };
  }

  dismissRollback(): void {
    const s = this.need();
    const seen: LocalData['seen'] = {};
    for (const id of s.epoch.byItem.keys()) seen[id] = s.epoch.itemVv(id);
    this.localData = { ...this.localData!, seen };
    this.o.local.save(this.localData);
    this.warningList = this.warningList.filter((w) => w.kind !== 'rollback');
    this.emit({ type: 'warnings' });
  }

  /** 一覧が変わった後の始末。1 項目だけの変化なら itemId を渡す。 */
  private changed(s: Session, itemId?: string): void {
    this.itemCache = null;
    const d = this.localData!;
    for (const id of itemId ? [itemId] : s.epoch.byItem.keys()) d.seen[id] = mergeVv([d.seen[id] ?? {}, s.epoch.itemVv(id)]);
    d.epochNo = Math.max(d.epochNo, s.epoch.keys.epochNo);
    this.o.local.save(d);
    if (this.state === 'unlocked') {
      this.emit({ type: 'items' });
      this.emit({ type: 'warnings' });
    }
  }

  // ---- 一覧 ----

  private heads(s: Session, id: string): Revision[] {
    const revs = s.epoch.byItem.get(id);
    if (!revs) throw new KinkoError('not-found', '項目が見つかりません。');
    return headsOf(revs).sort(preferred);
  }

  private all(): Map<string, ItemInfo> {
    const s = this.need();
    if (this.itemCache) return this.itemCache;
    const top = new Map<string, { rev: Revision; conflict: boolean }>();
    for (const id of s.epoch.byItem.keys()) {
      const heads = distinctHeads(this.heads(s, id));
      top.set(id, { rev: heads[0]!, conflict: heads.length > 1 });
    }
    const usable = (id: string): boolean => {
      const t = top.get(id);
      return !!t && !t.rev.deleted && t.rev.kind === 'folder';
    };
    const inCycle = (id: string): boolean => {
      const seen = new Set<string>();
      let p = top.get(id)!.rev.parent_id;
      while (p && usable(p) && !seen.has(p)) {
        if (p === id) return true;
        seen.add(p);
        p = top.get(p)!.rev.parent_id;
      }
      return false;
    };
    const out = new Map<string, ItemInfo>();
    for (const [id, { rev, conflict }] of top) {
      if (rev.deleted) continue;
      const orphan = rev.parent_id !== null && (!usable(rev.parent_id) || inCycle(id));
      out.set(id, { ...this.info(rev), parentId: orphan ? null : rev.parent_id, conflict, orphan });
    }
    this.itemCache = out;
    return out;
  }
  private info(rev: Revision): ItemInfo {
    return {
      id: rev.item_id,
      kind: rev.kind,
      name: rev.name,
      parentId: rev.parent_id,
      createdAt: rev.created_at,
      modifiedAt: rev.modified_at,
      mime: rev.content?.mime ?? null,
      size: rev.content?.size ?? 0,
      revId: rev.rev_id,
      conflict: false,
      orphan: false,
    };
  }
  items(): ItemInfo[] {
    return [...this.all().values()].map((i) => ({ ...i }));
  }
  item(id: Id): ItemInfo | null {
    const i = this.all().get(id);
    return i ? { ...i } : null;
  }
  /** 削除された項目の、最後の生きた版 */
  private lastLive(s: Session, id: string): Revision | null {
    const live = (s.epoch.byItem.get(id) ?? []).filter((r) => !r.deleted && s.epoch.available(r.content));
    return live.sort(preferred)[0] ?? null;
  }
  trash(): ItemInfo[] {
    const s = this.need();
    const alive = this.all();
    return [...s.epoch.byItem.keys()].flatMap((id) => {
      const rev = alive.has(id) ? null : this.lastLive(s, id);
      return rev ? [this.info(rev)] : [];
    });
  }
  revisions(id: Id): RevisionInfo[] {
    const s = this.need();
    const heads = new Set(this.heads(s, id));
    return s.epoch.byItem.get(id)!.slice().sort((a, b) => b.modified_at - a.modified_at).map((r) => this.revInfo(s, r, heads.has(r)));
  }
  private revInfo(s: Session, r: Revision, head: boolean): RevisionInfo {
    return {
      revId: r.rev_id,
      name: r.name,
      modifiedAt: r.modified_at,
      deviceId: r.device_id,
      thisDevice: r.device_id === this.localData!.deviceId,
      deleted: r.deleted,
      mime: r.content?.mime ?? null,
      size: r.content?.size ?? 0,
      head,
      available: s.epoch.available(r.content),
    };
  }

  // ---- 読む ----

  private revision(s: Session, id: Id, revId?: Id): Revision {
    const rev = revId ? s.epoch.revs.get(revId) : this.heads(s, id)[0];
    if (!rev || rev.item_id !== id) throw new KinkoError('not-found', '版が見つかりません。');
    return rev;
  }
  async read(id: Id, revId?: Id): Promise<Bytes> {
    const s = this.need();
    const rev = this.revision(s, id, revId);
    if (!rev.content) throw new KinkoError('invalid', 'この項目には、内容がありません。');
    const data = await s.epoch.readContent(this.storage, rev.content);
    if (!s.alive) data.fill(0);
    this.check(s);
    return data;
  }
  async readText(id: Id, revId?: Id): Promise<string> {
    const data = await this.read(id, revId);
    try {
      return decodeText(data);
    } catch {
      throw new KinkoError('invalid', '文字として読めないファイルです。');
    } finally {
      data.fill(0);
    }
  }
  async blobUrl(id: Id, revId?: Id): Promise<BlobHandle> {
    const s = this.need();
    const mime = this.revision(s, id, revId).content?.mime ?? '';
    const data = await this.read(id, revId);
    // 画像・音声・動画以外は、ブラウザーに解釈させない
    const type = /^(image|audio|video)\/[\w.+-]+$/.test(mime) ? mime : 'application/octet-stream';
    const url = URL.createObjectURL(new Blob([data], { type }));
    data.fill(0);
    s.urls.add(url);
    return {
      url,
      mime: type,
      release: () => {
        if (s.urls.delete(url)) URL.revokeObjectURL(url);
      },
    };
  }

  async search(query: string, signal?: AbortSignal, onPartial?: (hits: SearchHit[], left: number) => void): Promise<SearchHit[]> {
    const s = this.need();
    const terms = parseQuery(query);
    if (!terms.length) return [];
    const { index } = s;
    index.sync(this.all());
    const unread = [...this.all().values()].filter(
      (i) => i.kind === 'file' && isText(i.mime) && i.size <= 2_000_000 && !index.hasBody(i.id) && s.epoch.available(this.revision(s, i.id, i.revId).content),
    );
    if (unread.length) {
      // 本文は、最初に探した時に読んで覚える。読み終わるまでは、分かった分から返す
      let left = unread.length;
      let shown = Date.now();
      onPartial?.(index.find(terms), left);
      await pool(unread, 8, async (i) => {
        if (signal?.aborted || !s.alive) return;
        const text = await this.readText(i.id, i.revId).catch((e: unknown) => (e instanceof KinkoError && e.code === 'invalid' ? '' : null));
        if (!s.alive) return;
        if (text !== null) index.setBody(i.id, i.revId, text);
        left--;
        if (signal?.aborted || !left || Date.now() - shown < 400) return;
        shown = Date.now();
        onPartial?.(index.find(terms), left);
      });
      this.check(s);
      index.sync(this.all());
    }
    return signal?.aborted ? [] : index.find(terms);
  }

  // ---- 書く ----

  private async store(s: Session, data: Uint8Array, mime: string): Promise<Content> {
    const size = this.o.segmentSize ?? 4 * 1024 * 1024;
    const segments: Content['segments'] = [];
    for (let o = 0; o < data.length; o += size) segments.push({ id: newId(), size: Math.min(size, data.length - o) });
    const sha256 = await sha256Hex(data);
    const written: string[] = [];
    try {
      await pool(segments, 2, async (seg, i) => {
        this.check(s);
        const path = dataPath(s.epoch.keys.epochId, seg.id);
        const raw = await sealFile(s.epoch.keys, { type: 'data', object_id: seg.id }, data.subarray(i * size, i * size + seg.size));
        await writeNew(this.storage, path, raw);
        written.push(path);
        s.epoch.objects.set(seg.id, path);
      });
    } catch (e) {
      for (const p of written) await this.storage.remove(p).catch(() => undefined);
      throw e;
    }
    return { mime, size: data.length, sha256, segments };
  }

  /** 元にした版（parents）を置き換える新しい版を書く */
  private async commit(
    s: Session,
    itemId: string,
    parents: Revision[],
    next: Pick<Revision, 'kind' | 'name' | 'parent_id' | 'deleted' | 'content' | 'created_at'>,
  ): Promise<Revision> {
    const me = this.localData!.deviceId;
    const known = s.epoch.byItem.get(itemId) ?? [];
    const base = mergeVv(parents.map((p) => p.vv));
    const last = Math.max(0, this.localData!.seen[itemId]?.[me] ?? 0, ...known.map((r) => r.vv[me] ?? 0));
    let device = me;
    let vv: VersionVector = { ...base, [me]: last + 1 };
    // 元にしていない先端まで置き換えてしまうなら、別の枝にして必ず分岐として残す
    if (headsOf(known).some((h) => !covers(base, h.vv) && covers(vv, h.vv))) {
      device = toHex(randomBytes(8));
      vv = { ...base, [device]: 1 };
    }
    const rev: Revision = {
      rev_id: newId(),
      item_id: itemId,
      kind: next.kind,
      name: next.name,
      parent_id: next.parent_id,
      deleted: next.deleted,
      created_at: next.created_at,
      modified_at: Math.max(this.now(), ...parents.map((p) => p.modified_at + 1)),
      device_id: device,
      vv,
      parents: parents.map((p) => p.rev_id),
      content: next.content,
    };
    this.check(s);
    const path = metaPath(s.epoch.keys.epochId, rev.rev_id);
    await writeNew(this.storage, path, await sealFile(s.epoch.keys, { type: 'meta', rev_id: rev.rev_id }, padJson(rev)));
    this.check(s);
    s.epoch.add(rev, path);
    this.changed(s, itemId);
    return rev;
  }

  /** 代表の版と、それと同じ内容の先端 */
  private current(s: Session, id: string): Revision[] {
    const heads = this.heads(s, id);
    const groups = distinctHeads(heads);
    return heads.filter((h) => h === groups[0] || distinctHeads([groups[0]!, h]).length === 1).sort((a, b) => Number(b === groups[0]) - Number(a === groups[0]));
  }
  private checkParent(parentId: Id | null): void {
    if (parentId !== null && this.all().get(parentId)?.kind !== 'folder') throw new KinkoError('not-found', '入れ先のフォルダーが見つかりません。');
  }

  createFolder(parentId: Id | null, name: string): Promise<Id> {
    return this.exclusive(async () => {
      const s = this.needWritable();
      this.checkParent(parentId);
      const id = newId();
      await this.commit(s, id, [], { kind: 'folder', name: checkName(name), parent_id: parentId, deleted: false, content: null, created_at: this.now() });
      return id;
    });
  }
  createFile(parentId: Id | null, name: string, mime: string | null, data: Uint8Array): Promise<Id> {
    return this.exclusive(async () => {
      const s = this.needWritable();
      this.checkParent(parentId);
      const n = checkName(name);
      const id = newId();
      const content = await this.store(s, data, mime || guessMime(n));
      await this.commit(s, id, [], { kind: 'file', name: n, parent_id: parentId, deleted: false, content, created_at: this.now() });
      return id;
    });
  }
  write(id: Id, baseRevId: Id, data: Uint8Array): Promise<Id> {
    return this.exclusive(async () => {
      const s = this.needWritable();
      const base = this.revision(s, id, baseRevId);
      if (!base.content) throw new KinkoError('invalid', 'この項目には、内容を保存できません。');
      if (base.content.sha256 === (await sha256Hex(data)) && this.heads(s, id).includes(base)) return base.rev_id;
      const parents = this.current(s, id);
      const content = await this.store(s, data, base.content.mime);
      const rev = await this.commit(s, id, parents.includes(base) ? [base, ...parents.filter((p) => p !== base)] : [base], { ...base, content });
      return rev.rev_id;
    });
  }
  private change(id: Id, edit: (rev: Revision) => Partial<Pick<Revision, 'name' | 'parent_id'>>): Promise<void> {
    return this.exclusive(async () => {
      const s = this.needWritable();
      if (!this.all().has(id)) throw new KinkoError('not-found', '項目が見つかりません。');
      const parents = this.current(s, id);
      const next = { ...parents[0]!, ...edit(parents[0]!) };
      if (next.name !== parents[0]!.name || next.parent_id !== parents[0]!.parent_id) await this.commit(s, id, parents, next);
    });
  }
  rename(id: Id, name: string): Promise<void> {
    return this.change(id, () => ({ name: checkName(name) }));
  }
  move(id: Id, parentId: Id | null): Promise<void> {
    return this.change(id, () => {
      this.checkParent(parentId);
      for (let p = parentId; p; p = this.all().get(p)?.parentId ?? null)
        if (p === id) throw new KinkoError('invalid', 'フォルダーを、自分の中へは移動できません。');
      return { parent_id: parentId };
    });
  }
  remove(id: Id): Promise<void> {
    return this.exclusive(async () => {
      const s = this.needWritable();
      if (!this.all().has(id)) throw new KinkoError('not-found', '項目が見つかりません。');
      const targets = [id];
      for (let i = 0; i < targets.length; i++) for (const c of this.all().values()) if (c.parentId === targets[i]) targets.push(c.id);
      // 途中で止まっても迷子が出ないよう、奥から消す
      for (const t of targets.reverse()) {
        const heads = this.heads(s, t);
        await this.commit(s, t, heads, { ...heads[0]!, deleted: true, content: null });
      }
    });
  }
  restore(id: Id, revId?: Id): Promise<void> {
    return this.exclusive(async () => {
      const s = this.needWritable();
      const gone = !this.all().has(id);
      const one = async (item: Id, rev: Revision): Promise<void> => {
        if (!s.epoch.available(rev.content)) throw new KinkoError('not-arrived', 'この版の内容は、まだ届いていないか、整理されています。');
        const parent = rev.parent_id && this.all().get(rev.parent_id)?.kind === 'folder' ? rev.parent_id : null;
        await this.commit(s, item, revId ? this.current(s, item) : this.heads(s, item), { ...rev, parent_id: parent, deleted: false });
      };
      const rev = revId ? this.revision(s, id, revId) : this.lastLive(s, id);
      if (!rev || rev.deleted) throw new KinkoError('not-found', '復元できる版がありません。');
      await one(id, rev);
      if (!gone || rev.kind !== 'folder') return;
      const queue = [id];
      for (const folder of queue)
        for (const child of [...s.epoch.byItem.keys()]) {
          const live = this.all().has(child) ? null : this.lastLive(s, child);
          if (live?.parent_id !== folder) continue;
          await one(child, live);
          if (live.kind === 'folder') queue.push(child);
        }
    });
  }

  // ---- 分岐 ----

  async proposeMerge(id: Id): Promise<MergeProposal> {
    const s = this.need();
    const [a, b] = distinctHeads(this.heads(s, id));
    if (!a || !b) throw new KinkoError('invalid', 'この項目は分岐していません。');
    const heads: MergeProposal['heads'] = [this.revInfo(s, a, true), this.revInfo(s, b, true)];
    if (!a.content || !b.content || !isText(a.content.mime) || !isText(b.content.mime)) return { heads, text: null, clean: false };
    const [ta, tb] = [await this.readText(id, a.rev_id), await this.readText(id, b.rev_id)];
    const base = s.epoch.byItem
      .get(id)!
      .filter((r) => r.content && s.epoch.available(r.content) && covers(a.vv, r.vv) && covers(b.vv, r.vv))
      .sort((x, y) => (supersedes(x, y) ? -1 : supersedes(y, x) ? 1 : y.modified_at - x.modified_at))[0];
    const label = (r: Revision): string => `${r.device_id === this.localData!.deviceId ? 'この端末' : '別の端末'} ${stamp(r.modified_at)}`;
    const baseText = base ? await this.readText(id, base.rev_id) : '';
    this.check(s);
    const m = merge3(baseText, ta, tb, [label(a), label(b)]);
    return { heads, ...m };
  }

  resolve(id: Id, how: { keep: Id } | { text: string } | { both: true }): Promise<void> {
    return this.exclusive(async () => {
      const s = this.needWritable();
      const heads = this.heads(s, id);
      const distinct = distinctHeads(heads);
      const top = distinct[0]!;
      if ('keep' in how) {
        const keep = heads.find((h) => h.rev_id === how.keep);
        if (!keep) throw new KinkoError('stale', 'その版は、もう最新ではありません。開き直してください。');
        await this.commit(s, id, heads, keep);
      } else if ('text' in how) {
        if (!top.content) throw new KinkoError('invalid', 'この項目には、本文を保存できません。');
        await this.commit(s, id, heads, { ...top, content: await this.store(s, encodeText(how.text), top.content.mime) });
      } else {
        // 控えを先に作り、全部できてから 1 つにまとめる
        for (const h of distinct.slice(1)) {
          if (h.deleted || h.kind === 'folder') continue;
          const dot = h.name.lastIndexOf('.');
          const [stem, ext] = dot > 0 ? [h.name.slice(0, dot), h.name.slice(dot)] : [h.name, ''];
          const suffix = ` (分岐 ${stamp(h.modified_at).replace(/[/:]/g, '-')})${ext}`;
          const parent = h.parent_id && this.all().get(h.parent_id)?.kind === 'folder' ? h.parent_id : null;
          await this.commit(s, newId(), [], { ...h, name: stem.slice(0, 255 - suffix.length) + suffix, parent_id: parent });
        }
        await this.commit(s, id, heads, top);
      }
    });
  }

  // ---- 鍵の管理 ----

  changePassword(current: string, next: string): Promise<void> {
    return this.exclusive(async () => {
      const s = this.needWritable();
      this.checkPassword(next);
      const { vmk, keys, family } = await this.openWith(current, s.epoch.keys.epochId);
      try {
        this.check(s);
        const key = await sealKeyFile(this.o.kdf, next, vmk, {
          vaultId: keys.vaultId,
          epochId: keys.epochId,
          epochNo: keys.epochNo,
          supersedes: family.map((k) => k.header.key_id),
          now: this.now(),
          params: this.params(),
        });
        await writeNew(this.storage, keyPath(key.keyId), key.raw);
      } finally {
        vmk.fill(0);
      }
      for (const k of family) await this.storage.remove(k.path).catch(() => undefined);
    });
  }

  reencryptAll(current: string, next: string): Promise<void> {
    return this.exclusive(async () => {
      const s = this.needWritable();
      this.checkPassword(next);
      if (current.normalize('NFKC') === next.normalize('NFKC')) throw new KinkoError('invalid', '前と違うパスワードにしてください。');
      await this.load(s);
      this.check(s);
      if ((await this.rivals(s)).newer) throw new KinkoError('invalid', '別の端末で、もう暗号化し直されています。ロックして、新しいパスワードで開き直してください。');
      const old = s.epoch;
      const heads = [...old.byItem.keys()].flatMap((id) => this.heads(s, id));
      const missing = heads.filter((h) => !old.available(h.content)).length;
      const blocked = this.warningList.find((w) => w.kind === 'unreadable' || w.kind === 'rollback' || w.kind === 'incomplete-epoch');
      if (missing || blocked) throw new KinkoError('not-arrived', `まだ届いていないか、読めない物があるため、始められません。${blocked?.message ?? `内容の足りない項目: ${missing} 件`}`);

      const { vmk: oldVmk, keys: oldKeys } = await this.openWith(current, old.keys.epochId);
      const vmk = randomBytes(32);
      const keys = await deriveEpochKeys(vmk, oldKeys.vaultId, newId(), oldKeys.epochNo + 1);
      const written: string[] = [];
      const put = async (path: string, raw: Bytes): Promise<void> => {
        this.check(s);
        await writeNew(this.storage, path, raw);
        written.push(path);
      };
      try {
        const objects = [...new Map(heads.flatMap((h) => h.content?.segments ?? []).map((g) => [g.id, g])).values()];
        const total = objects.length + heads.length * 2;
        let done = 0;
        const step = (): void => this.emit({ type: 'progress', label: '全部を暗号化し直しています', done: ++done, total });
        await pool(objects, 2, async (g) => {
          const { payload } = await openFile(oldKeys, await this.storage.read(old.objects.get(g.id)!), 'data');
          await put(dataPath(keys.epochId, g.id), await sealFile(keys, { type: 'data', object_id: g.id }, payload));
          payload.fill(0);
          step();
        });
        await pool(heads, 8, async (h) => {
          await put(metaPath(keys.epochId, h.rev_id), await sealFile(keys, { type: 'meta', rev_id: h.rev_id }, padJson(h)));
          step();
        });
        // 書いた物だけを新しい鍵で読み直し、全件の一致を確かめる
        const check = new Epoch(keys);
        await check.sync(this.storage);
        if (check.unreadable.size || check.revs.size !== heads.length) throw new KinkoError('io', '書き直した内容の確認に失敗しました。元の金庫は変わっていません。');
        await pool(heads, 2, async (h) => {
          this.check(s);
          if (h.content) (await check.readContent(this.storage, h.content)).fill(0);
          step();
        });
        const link: LinkPayload = {
          epoch_no: keys.epochNo,
          prev_epoch_id: oldKeys.epochId,
          prev_vmk: toHex(oldVmk),
          items: Object.fromEntries([...old.byItem.keys()].map((id) => [id, mergeVv(this.heads(s, id).map((h) => h.vv))])),
          created_at: this.now(),
        };
        await put(`${keys.epochId}/link.enc`, await sealFile(keys, { type: 'link' }, padJson(link)));
        const key = await sealKeyFile(this.o.kdf, next, vmk, {
          vaultId: keys.vaultId,
          epochId: keys.epochId,
          epochNo: keys.epochNo,
          supersedes: [],
          now: this.now(),
          params: this.params(),
        });
        await put(keyPath(key.keyId), key.raw); // ここで新しい世代が有効になる
      } catch (e) {
        for (const p of written.reverse()) await this.storage.remove(p).catch(() => undefined);
        await this.storage.removeEmptyDir(keys.epochId).catch(() => undefined);
        throw e;
      } finally {
        vmk.fill(0);
        oldVmk.fill(0);
      }
      s.epoch = new Epoch(keys);
      s.link = null;
      await this.load(s);
      this.check(s);
      this.changed(s);
    });
  }

  /** 前の世代にあって、今の世代に含まれない版（先端だけ） */
  private async pendingOld(s: Session): Promise<{ old: Epoch; list: Revision[] } | null> {
    if (!s.link) return null;
    const vmk = fromHex(s.link.prev_vmk);
    const old = new Epoch(await deriveEpochKeys(vmk, s.epoch.keys.vaultId, s.link.prev_epoch_id, s.epoch.keys.epochNo - 1));
    vmk.fill(0);
    await old.sync(this.storage);
    const list = [...old.byItem.values()].flatMap((revs) => headsOf(revs)).filter((r) => !covers(s.epoch.itemVv(r.item_id), r.vv));
    return { old, list };
  }
  importOldEpoch(): Promise<number> {
    return this.exclusive(async () => {
      const s = this.needWritable();
      const pending = await this.pendingOld(s);
      let n = 0;
      for (const rev of pending?.list ?? []) {
        if (!pending!.old.available(rev.content)) continue;
        this.check(s);
        let content = rev.content;
        if (content) {
          const data = await pending!.old.readContent(this.storage, content);
          content = await this.store(s, data, content.mime);
          data.fill(0);
        }
        const moved: Revision = { ...rev, content };
        const path = metaPath(s.epoch.keys.epochId, rev.rev_id);
        await writeNew(this.storage, path, await sealFile(s.epoch.keys, { type: 'meta', rev_id: rev.rev_id }, padJson(moved)));
        this.check(s);
        s.epoch.add(moved, path);
        n++;
      }
      await this.computeWarnings(s);
      this.changed(s);
      return n;
    });
  }
  removeOldEpochs(): Promise<void> {
    return this.exclusive(async () => {
      const s = this.needWritable();
      const { epochId, epochNo, vaultId } = s.epoch.keys;
      if (this.warningList.some((w) => w.kind === 'incomplete-epoch' || w.kind === 'unreadable'))
        throw new KinkoError('not-arrived', '新しい世代が全部そろっていないため、前の世代を消せません。');
      const files = await this.keyFiles();
      if (files.some((k) => k.header.vault_id !== vaultId || k.header.epoch_no > epochNo || (k.header.epoch_no === epochNo && k.header.epoch_id !== epochId)))
        throw new KinkoError('invalid', '別の金庫か、同時に作られた世代の鍵があるため、自動では消せません。');
      for (const k of files) if (k.header.epoch_id !== epochId) await this.storage.remove(k.path);
      const old = new Set((await this.storage.listAll('')).map((p) => p.split('/')[0]!).filter((d) => isId(d) && d !== epochId));
      for (const d of old) {
        for (const p of await this.storage.listAll(d)) if (p.endsWith('.enc')) await this.storage.remove(p);
        await this.storage.removeEmptyDir(d);
      }
      await this.computeWarnings(s);
      this.emit({ type: 'warnings' });
    });
  }

  prune({ retentionDays }: PruneOptions): Promise<number> {
    return this.exclusive(async () => {
      const s = this.need();
      if (!retentionDays || s.readOnly || s.epoch.unreadable.size || this.warningList.some((w) => w.kind === 'rollback' || w.kind === 'incomplete-epoch')) return 0;
      const { epoch } = s;
      const now = this.now();
      const doomed: Revision[] = [];
      for (const revs of epoch.byItem.values()) {
        if (!headsOf(revs).every((h) => epoch.available(h.content))) continue; // 最新の内容がそろうまで、古い物を消さない
        for (const r of revs) {
          const over = revs.filter((o) => supersedes(o, r));
          if (!over.length) continue;
          const replacedAt = Math.min(...over.map((o) => o.modified_at));
          // 続けて保存した途中の版は、1 日で間引く
          const draft = over.some((o) => o.device_id === r.device_id && !o.deleted && !r.deleted && o.modified_at - r.modified_at < 600_000 && now - o.modified_at > DAY);
          if (now - replacedAt > retentionDays * DAY || draft) doomed.push(r);
        }
      }
      if (!doomed.length) return 0;
      const gone = new Set(doomed.map((r) => r.rev_id));
      const kept = new Set([...epoch.revs.values()].filter((r) => !gone.has(r.rev_id)).flatMap((r) => r.content?.segments.map((g) => g.id) ?? []));
      for (const [path, rev] of [...epoch.metaFiles]) {
        if (!gone.has(rev)) continue;
        this.check(s);
        await this.storage.remove(path);
        epoch.forget(path);
      }
      for (const r of doomed)
        for (const g of r.content?.segments ?? []) {
          const path = epoch.objects.get(g.id);
          if (!path || kept.has(g.id)) continue;
          this.check(s);
          await this.storage.remove(path);
          epoch.objects.delete(g.id);
        }
      this.changed(s);
      return doomed.length;
    });
  }
}

function stamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
