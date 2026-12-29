// 金庫の本体。鍵と一覧を持ち、保管場所への読み書きを順番に行う。
import type {
  BlobHandle,
  DraftTarget,
  Id,
  ItemInfo,
  KinkoService,
  MergeProposal,
  RevisionInfo,
  SearchHit,
  TagInfo,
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
  parseContainer,
  deriveEpochKeys,
  padJson,
  parseAs,
  randomBytes,
  sealFile,
  sealKeyFile,
  sha256Hex,
  toHex,
  verifyKeyFile,
  type AnyHeader,
  type Bytes,
  type EpochKeys,
  type Kdf,
  type KdfParams,
  type KeyHeader,
} from './crypto.ts';
import { guessMime, isText } from './mime.ts';
import { weakness } from './password.ts';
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
  type Segment,
  type VersionVector,
} from './revisions.ts';
import { SearchIndex, parseQuery } from './search.ts';
import { writeNew, type Draft, type LocalData, type LocalState, type Storage } from './storage.ts';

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
  clockSteady(): boolean;
  prune(opts: PruneOptions): Promise<number>;
}

const DAY = 86_400_000;
const metaPath = (epoch: string, rev: string): string => `${epoch}/meta/${rev.slice(0, 2)}/${rev}.enc`;
const dataPath = (epoch: string, obj: string): string => `${epoch}/data/${obj.slice(0, 2)}/${obj}.enc`;
const keyPath = (id: string): string => `keys/${id}.enc`;
const copyPath = (id: string): string => `keys/${id}-copy.enc`;

/** 1 つの鍵ファイル。中身が同じ物は 1 つにまとめる */
interface KeyFile {
  paths: string[];
  raw: Uint8Array;
  header: KeyHeader;
}
const toBase64 = (b: Uint8Array): string => {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
};
const fromBase64 = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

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

/** 決まりどおりの置き場所にあるファイル */
const REGULAR = /^(?:keys\/[^/]+|[0-9a-f]{32}\/(?:meta|data)\/.+|[0-9a-f]{32}\/link)\.enc$/;
interface Stray {
  type: AnyHeader['type'];
  epochId: string;
  /** 断片だけ。object_id */
  objectId: string | null;
}
/**
 * 決まりの場所に無いファイルを、中のヘッダーで見分ける。
 * 同期ソフトは、フォルダーを「名前 (1)」のように変えることがある。ファイルは変わらないので、1 度読めば覚えておける。
 */
class Strays {
  private readonly known = new Map<string, Stray>();
  /** 読めなかった数。届いている途中かもしれないので、覚えずに毎回読み直す */
  unreadable = 0;
  async find(storage: Storage, listing: string[]): Promise<Map<string, Stray>> {
    const paths = listing.filter((p) => p.endsWith('.enc') && !REGULAR.test(p));
    let bad = 0;
    await pool(paths, 8, async (p) => {
      if (this.known.has(p)) return;
      try {
        const { header: h } = parseContainer(await storage.read(p));
        this.known.set(p, { type: h.type, epochId: h.epoch_id, objectId: h.type === 'data' ? h.object_id : null });
      } catch {
        bad++;
      }
    });
    this.unreadable = bad;
    return new Map(paths.flatMap((p) => (this.known.has(p) ? [[p, this.known.get(p)!] as const] : [])));
  }
}

/** 1 つの世代の、読めた版の一覧 */
class Epoch {
  readonly keys: EpochKeys;
  readonly revs = new Map<string, Revision>();
  readonly byItem = new Map<string, Revision[]>();
  /** 読めた版ファイルのパス → rev_id */
  readonly metaFiles = new Map<string, string>();
  readonly unreadable = new Set<string>();
  /** 整理の前の確かめで、最新の内容が壊れていた項目 */
  readonly damaged = new Set<string>();
  /** object_id → パス。同期ソフトが作った複製も並べ、前の物から試す */
  objects = new Map<string, string[]>();
  /** 項目ごとの先端。版が増減した項目だけ、求め直す */
  private readonly tops = new Map<string, Revision[]>();
  constructor(keys: EpochKeys) {
    this.keys = keys;
  }

  add(rev: Revision, path: string): void {
    this.metaFiles.set(path, rev.rev_id);
    if (this.revs.has(rev.rev_id)) return;
    this.revs.set(rev.rev_id, rev);
    this.tops.delete(rev.item_id);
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
    this.tops.delete(rev.item_id);
    const rest = this.byItem.get(rev.item_id)!.filter((r) => r !== rev);
    if (rest.length) this.byItem.set(rev.item_id, rest);
    else this.byItem.delete(rev.item_id);
  }
  /** フォルダーの今の状態に合わせる。読み込み済みの版は読み直さない（版ファイルは変わらない）。 */
  async sync(
    storage: Storage,
    listing?: string[],
    strays: Map<string, Stray> = new Map(),
    progress?: (done: number, total: number) => void,
  ): Promise<void> {
    const files = (listing ?? (await storage.listAll(this.keys.epochId))).filter((p) => p.startsWith(this.keys.epochId + '/') && REGULAR.test(p));
    const metas = new Set(files.filter((p) => p.startsWith(`${this.keys.epochId}/meta/`)));
    const objects = new Map<string, string[]>();
    const addObject = (id: string, path: string, first: boolean): void => {
      const list = objects.get(id);
      if (!list) objects.set(id, [path]);
      else if (first) list.unshift(path);
      else list.push(path);
    };
    for (const p of files) {
      const m = /\/data\/.*?([0-9a-f]{32})([^/]*)\.enc$/.exec(p);
      if (m) addObject(m[1]!, p, !m[2]);
    }
    for (const [p, h] of strays) {
      if (h.epochId !== this.keys.epochId) continue;
      if (h.type === 'meta') metas.add(p);
      else if (h.objectId) addObject(h.objectId, p, false);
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
  heads(id: string): Revision[] {
    let top = this.tops.get(id);
    if (!top) this.tops.set(id, (top = headsOf(this.byItem.get(id) ?? [])));
    return top;
  }
  /** ロックした時に、読んだ中身を手放す */
  clear(): void {
    this.revs.clear();
    this.byItem.clear();
    this.tops.clear();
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
      const paths = this.objects.get(s.id);
      if (!paths) throw new KinkoError('not-arrived', 'このファイルの内容は、まだ全部届いていません。同期が終わるのを待ってください。');
      out.set(await this.readSegment(storage, s, paths), offset);
      offset += s.size;
    }
    if ((await sha256Hex(out)) !== c.sha256) throw new KinkoError('corrupt', '内容が、記録と一致しません。');
    return out;
  }
  async readSegment(storage: Storage, s: Segment, paths: string[]): Promise<Bytes> {
    let failure: unknown;
    for (const path of paths) {
      try {
        const raw = await storage.read(path).catch(() => {
          throw new KinkoError('io', '内容を読み込めませんでした。');
        });
        const { header, payload } = await openFile(this.keys, raw, 'data');
        if (header.object_id !== s.id || payload.length !== s.size) throw new KinkoError('corrupt', '内容の断片が、記録と一致しません。');
        return payload;
      } catch (e) {
        failure ??= e; // 無事な複製があれば、そちらを使う
      }
    }
    throw failure;
  }
}

interface Session {
  alive: boolean;
  epoch: Epoch;
  link: LinkPayload | null;
  /** 残っている前の世代の、読めた版。読み直すたびに全部を読まないよう、持っておく */
  past: Map<string, Epoch>;
  readOnly: boolean;
  /** 開いている間に、金庫のファイルが丸ごと無くなった。戻るまで書き込まない */
  gone: boolean;
  /** この端末で前に開いた世代より古い。承知するまで書き込まない */
  rolledBack: boolean;
  /** この世代を開けるパスワードの数 */
  passwords: number;
  brokenKeys: number;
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
  /** 端末の記録を残せなかった */
  private forgetful = false;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly strays = new Strays();
  /** この起動の間に作った、枝の番号。続きを書く時に使い回し、版ベクトルを長くしない */
  private readonly branches = new Set<string>();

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
    if (s.gone) throw new KinkoError('io', '金庫のフォルダーが見当たらないため、保存できません。金庫の設定の警告を確かめてください。');
    if (s.readOnly)
      throw new KinkoError(
        'invalid',
        s.rolledBack
          ? '前に開いた世代より古い金庫のため、変更できません。設定の警告を確かめてください。'
          : 'ここより新しい世代の鍵があるため、変更できません。新しいパスワードで開き直すか、金庫の設定の警告を確かめてください。',
      );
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
    const reason = weakness(password);
    if (reason) throw new KinkoError('weak-password', `${reason}無作為に選んだ単語を 6 つ以上並べるのがおすすめです。`);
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
        await this.writeKey(key);
        await this.start(await deriveEpochKeys(vmk, vaultId, epochId, 1), false);
      } finally {
        vmk.fill(0);
      }
    });
  }
  private params(): KdfParams {
    return this.o.kdfParams ?? DEFAULT_KDF;
  }

  /** 鍵ファイルと、その控えを書く。この 1 つが壊れると何も開けないため、同じ物を 2 つ置く */
  private async writeKey(key: { keyId: string; raw: Bytes }): Promise<void> {
    await writeNew(this.storage, keyPath(key.keyId), key.raw);
    await writeNew(this.storage, copyPath(key.keyId), key.raw).catch(() => undefined);
  }

  /** listing は、読んだばかりの一覧。フォルダーの一覧はスマホでは遅いので、1 つの操作の中では読み直さない */
  private async keyFiles(unparsed: string[] = [], listing?: string[]): Promise<KeyFile[]> {
    const out: KeyFile[] = [];
    let unsupported: KinkoError | null = null;
    listing ??= await this.storage.listAll('');
    const strays = await this.strays.find(this.storage, listing);
    for (const path of listing.filter((p) => (p.startsWith('keys/') && REGULAR.test(p)) || strays.get(p)?.type === 'key')) {
      try {
        const raw = await this.storage.read(path);
        const { header } = parseAs(raw, 'key');
        const twin = out.find((k) => k.header.key_id === header.key_id && k.raw.length === raw.length && k.raw.every((b, i) => b === raw[i]));
        if (twin) twin.paths.push(path);
        else out.push({ paths: [path], raw, header });
      } catch (e) {
        if (e instanceof KinkoError && e.code === 'unsupported') unsupported = e;
        unparsed.push(path);
      }
    }
    if (!out.length) throw unsupported ?? new KinkoError('not-arrived', '鍵のファイルが読めません。同期が終わるのを待ってください。');
    return out;
  }

  /** パスワードで開ける鍵のうち、世代が最も新しい物を返す。vmk は呼び出し側が消す。 */
  private async openWith(password: string, onlyEpoch?: string) {
    const local = this.o.local.load();
    const unparsed: string[] = [];
    const listing = await this.storage.listAll('');
    const files = await this.keyFiles(unparsed, listing);
    const replaced = new Set(files.flatMap((f) => f.header.supersedes));
    const ignored = (f: KeyFile): boolean => !!local?.ignored?.includes(f.header.key_id);
    const known = (f: KeyFile): boolean => !!local?.keys?.[f.header.key_id];
    const cost = (f: KeyFile): number => f.header.kdf_params.m_kib * f.header.kdf_params.t;
    const order = files
      .filter((f) => !onlyEpoch || f.header.epoch_id === onlyEpoch)
      .sort(
        (a, b) =>
          Number(b.header.vault_id === local?.vaultId) - Number(a.header.vault_id === local?.vaultId) ||
          Number(ignored(a)) - Number(ignored(b)) ||
          // 前に開けた鍵を先に試す。偽の鍵ファイルを置かれても、その重い計算を待たずに開ける
          Number(known(b)) - Number(known(a)) ||
          b.header.epoch_no - a.header.epoch_no ||
          Number(replaced.has(a.header.key_id)) - Number(replaced.has(b.header.key_id)) ||
          b.header.created_at - a.header.created_at,
      );
    let best: (NonNullable<Awaited<ReturnType<typeof openKeyFile>>> & { file: KeyFile }) | null = null;
    let damaged: KinkoError | null = null;
    let refused = false;
    for (const f of order) {
      // もう開けていれば、同じパスワードで開ける、もっと新しい世代だけを試す
      if (best && (f.header.vault_id !== best.header.vault_id || f.header.epoch_no <= best.header.epoch_no || ignored(f) || cost(f) > cost(best.file))) continue;
      try {
        const opened = await openKeyFile(this.o.kdf, password, f.raw);
        if (opened) {
          best?.vmk.fill(0);
          best = { ...opened, file: f };
        } else refused = true;
      } catch (e) {
        // 壊れた物や、この端末では計算できない設定の物があっても、残りを試す
        damaged ??= e instanceof KinkoError ? e : new KinkoError('io', '鍵の計算に失敗しました。ほかのアプリを閉じて、もう一度試してください。');
      }
    }
    if (best) {
      const { file, keys } = best;
      const family: KeyFile[] = [];
      // 開けた鍵と同じ名前なのに、中身が違う物。壊れた控え
      const broken = unparsed.filter((p) => p.startsWith(`keys/${file.header.key_id}`));
      for (const k of files) {
        if (k.header.epoch_id !== file.header.epoch_id) continue;
        if (await verifyKeyFile(keys, k.raw)) family.push(k);
        else if (k.header.key_id === file.header.key_id) broken.push(...k.paths);
      }
      if (family.some((k) => k !== file && k.header.supersedes.includes(file.header.key_id))) {
        best.vmk.fill(0);
        throw new KinkoError('wrong-password', 'このパスワードは変更済みです。新しいパスワードを入力してください。');
      }
      const newer = files.some((k) => k.header.vault_id === file.header.vault_id && k.header.epoch_no > file.header.epoch_no && !ignored(k));
      return { ...best, family, broken, newer, listing };
    }
    if (damaged && !refused) throw damaged;
    const intact = await Promise.all(files.map(async (f) => local?.keys?.[f.header.key_id] === (await sha256Hex(f.raw))));
    if (damaged || (local?.keys && !intact.some(Boolean)))
      throw new KinkoError(
        'wrong-password',
        'このパスワードでは開けません。鍵のファイルが、前に開いた時から変わっています。別の端末でパスワードを変えた時は、新しい方を入れてください。変えていない時は壊れているので、同期先にある前の版から keys フォルダーの中を戻してください。',
      );
    throw new KinkoError('wrong-password', 'パスワードが違います。');
  }

  unlock(password: string): Promise<void> {
    return this.exclusive(async () => {
      if (this.s) return;
      const { vmk, keys, file, family, broken, newer, listing } = await this.openWith(password);
      vmk.fill(0);
      await this.start(keys, newer, listing);
      const s = this.need();
      // 置き換え済みと確かめられた鍵ファイルを片付ける（同期で消し残った物）
      const gone = new Set(family.flatMap((k) => k.header.supersedes));
      for (const k of family) if (gone.has(k.header.key_id)) await this.removeKey(k);
      s.passwords = new Set(family.map((k) => k.header.key_id).filter((id) => !gone.has(id))).size;
      s.brokenKeys = broken.length;
      if (!s.readOnly) await this.repairKey(file, broken).catch(() => undefined);
      const d = this.localData!;
      d.keys = { [file.header.key_id]: await sha256Hex(file.raw) };
      d.ignored = d.ignored?.filter((k) => k !== file.header.key_id);
      this.remember();
      this.check(s);
      if (s.passwords > 1 || broken.length) await this.computeWarnings(s);
      await this.applyDrafts(s);
      this.emit({ type: 'warnings' });
    });
  }

  private async removeKey(k: KeyFile): Promise<void> {
    for (const p of k.paths) await this.storage.remove(p).catch(() => undefined);
  }
  /** 鍵ファイルが 1 つしか無い金庫（0.1 で作った物）と、片方が壊れた金庫に、控えを足す。壊れた物は、無事な物が 2 つそろってから消す */
  private async repairKey(file: KeyFile, broken: string[]): Promise<void> {
    for (let n = file.paths.length; n < 2; n++) {
      let path = copyPath(file.header.key_id);
      if (await this.storage.exists(path)) path = path.replace('.enc', `-${toHex(randomBytes(4))}.enc`);
      await writeNew(this.storage, path, file.raw);
    }
    for (const p of broken) await this.storage.remove(p);
  }

  missing(): boolean {
    return this.state === 'absent' && this.o.local.load() !== null;
  }

  async stash(to: DraftTarget, data: Uint8Array): Promise<void> {
    const s = this.need();
    const sealed = await sealFile(s.epoch.keys, { type: 'data', object_id: newId() }, data);
    const name = 'name' in to ? toBase64(await sealFile(s.epoch.keys, { type: 'data', object_id: newId() }, encodeText(to.name))) : undefined;
    this.check(s);
    const d = this.localData!;
    const draft: Draft = { epochId: s.epoch.keys.epochId, itemId: 'id' in to ? to.id : null, sealed: toBase64(sealed), at: this.now() };
    if ('id' in to) draft.baseRevId = to.baseRevId;
    else Object.assign(draft, { name, parentId: to.parentId });
    // 同じノートの物が既にあっても、置き換えない。2 か所で書いていた時や、前の分をまだ戻せていない時に、片方を失うため
    const before = d.drafts;
    d.drafts = [...(before ?? []), draft];
    try {
      this.o.local.save(d);
    } catch (e) {
      // 入り切らない物を持ったままだと、この後の記録も全部残せなくなる
      d.drafts = before;
      throw e;
    }
  }
  /** 退避した書きかけを保存する。元の版が最新でなければ、いつもどおり分岐になる。保存できない物は残す */
  private async applyDrafts(s: Session): Promise<void> {
    const d = this.localData!;
    if (!d.drafts?.length || s.readOnly) return;
    const done = new Set<Draft>();
    for (const x of d.drafts) {
      try {
        const keys = await this.draftKeys(s, x.epochId);
        const { payload } = await openFile(keys, fromBase64(x.sealed), 'data');
        const base = x.itemId && x.baseRevId ? s.epoch.revs.get(x.baseRevId) : null;
        if (base?.content && base.item_id === x.itemId) await this.save(s, x.itemId, base.rev_id, payload);
        else {
          // 新しいノートか、元の版がもう無い物
          const name = x.name ? decodeText((await openFile(keys, fromBase64(x.name), 'data')).payload) : `書きかけ ${stamp(x.at).replace(/[/:]/g, '-')}.md`;
          const parent = x.parentId && this.all().get(x.parentId)?.kind === 'folder' ? x.parentId : null;
          await this.make(s, parent, name, null, payload);
        }
        payload.fill(0);
        done.add(x);
      } catch {
        // 残しておき、次に開いた時にもう一度試す
      }
    }
    // 戻している間に退避された物を、消さない
    d.drafts = d.drafts.filter((x) => !done.has(x));
    this.remember();
    this.emit({ type: 'drafts', saved: done.size, left: d.drafts.length });
  }
  /** 退避した後に、別の端末で暗号化し直していたら、前の世代の鍵で開く */
  private async draftKeys(s: Session, epochId: string): Promise<EpochKeys> {
    const keys = [s.epoch.keys, ...(await this.pastKeys(s))].find((k) => k.epochId === epochId);
    if (!keys) throw new KinkoError('not-found', '書きかけを開く鍵が見つかりません。');
    return keys;
  }
  /** link.enc をたどれる、前の世代の鍵。新しい物から並べる */
  private async pastKeys(s: Session): Promise<EpochKeys[]> {
    const { vaultId, epochNo } = s.epoch.keys;
    const out: EpochKeys[] = [];
    let link = s.link;
    for (let no = epochNo - 1; link && no >= 1; no--) {
      const vmk = fromHex(link.prev_vmk);
      const keys = await deriveEpochKeys(vmk, vaultId, link.prev_epoch_id, no);
      vmk.fill(0);
      out.push(keys);
      if (no === 1) break;
      link = await this.storage
        .read(`${keys.epochId}/link.enc`)
        .then((raw) => openFile(keys, raw, 'link'))
        .then((f) => parseLink(f.payload, keys))
        .catch(() => null);
    }
    return out;
  }

  private async start(keys: EpochKeys, readOnly: boolean, listing?: string[]): Promise<void> {
    const s: Session = { alive: true, epoch: new Epoch(keys), link: null, past: new Map(), gone: false, readOnly, rolledBack: false, passwords: 1, brokenKeys: 0, urls: new Set(), index: new SearchIndex() };
    const here = this.o.local.load();
    const old = here?.vaultId === keys.vaultId ? here : this.o.local.adopt?.(keys.vaultId);
    this.localData =
      old && old.vaultId === keys.vaultId ? old : { deviceId: toHex(randomBytes(8)), vaultId: keys.vaultId, epochNo: keys.epochNo, seen: {} };
    if (!readOnly && keys.epochNo < this.localData.epochNo) s.readOnly = s.rolledBack = true;
    await this.load(s, listing);
    this.s = s;
    try {
      await this.separateClone(s);
      this.changed(s);
    } catch (e) {
      // 半端に開いたままだと、次に解除できない
      s.alive = false;
      this.s = this.itemCache = null;
      s.index.drop();
      throw e;
    }
    this.setPhase('unlocked');
  }

  private async load(s: Session, listing?: string[]): Promise<void> {
    listing ??= await this.storage.listAll('');
    s.gone = !listing.some((p) => p.endsWith('.enc'));
    const strays = await this.strays.find(this.storage, listing);
    await s.epoch.sync(this.storage, listing, strays, (done, total) => {
      if (done === total || done % 50 === 0) this.emit({ type: 'progress', label: '一覧を読み込んでいます', done, total });
    });
    const regularLink = `${s.epoch.keys.epochId}/link.enc`;
    const linkFile = listing.includes(regularLink) ? regularLink : [...strays].find(([, h]) => h.type === 'link' && h.epochId === s.epoch.keys.epochId)?.[0];
    if (!s.link && s.epoch.keys.epochNo > 1 && linkFile) {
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
    s.epoch.clear();
    for (const e of s.past.values()) e.clear();
    s.past.clear();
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
      if ([...s.epoch.metaFiles.keys(), ...s.epoch.objects.keys()].sort().join() !== before) {
        await this.separateClone(s);
        this.changed(s);
      } else this.emit({ type: 'warnings' });
    });
  }

  private async computeWarnings(s: Session, listing?: string[]): Promise<void> {
    listing ??= await this.storage.listAll('');
    const out: Warning[] = [];
    const add = (kind: Warning['kind'], count: number, message: string): void => {
      if (count) out.push({ kind, count, message });
    };
    const { epoch } = s;
    const seen = Object.entries(this.localData!.seen).filter(([id, vv]) => !covers(epoch.itemVv(id), vv)).length;
    add('vault-missing', s.gone ? 1 : 0, '金庫のフォルダーが見当たらないか、空です。移したか名前を変えた時は、設定の「金庫のフォルダー」を新しい場所にしてください。戻るまで、変更は保存できません。');
    add('rollback', s.gone ? 0 : seen, `${seen} 件が、この端末で前に見た時より古いか、見当たりません。同期の途中でなければ、古い内容へ戻された可能性があります。`);
    if (s.rolledBack) add('rollback', 1, 'この端末で前に開いた世代より、古い世代の金庫です。古い内容へ戻された可能性があるため、承知するまで変更できません。');
    const unreadable = epoch.unreadable.size + this.strays.unreadable;
    add('unreadable', unreadable, `${unreadable} 個のファイルが読めません。同期の途中か、壊れています。自動では消しません。`);
    add('unreadable', epoch.damaged.size, `${epoch.damaged.size} 件は、最新の内容が途中までしか届いていないか、壊れています。前の版を消さずに残しています。版の履歴から戻せます。`);
    add('not-remembered', this.forgetful ? 1 : 0, 'この端末の記憶の領域がいっぱいで、「前に見た版」を覚えられません。保存はできていますが、古い内容へ戻された時に気付けないことがあります。');
    if (s.link) {
      const missing = Object.entries(s.link.items).filter(([id, vv]) => !covers(epoch.itemVv(id), vv)).length;
      add('incomplete-epoch', missing, `暗号化し直した項目のうち ${missing} 件が、まだ届いていません。`);
    } else if (epoch.keys.epochNo > 1) add('incomplete-epoch', 1, '暗号化し直した時の記録が、まだ届いていません。全部そろったかを確かめられません。');
    add('damaged-key', s.brokenKeys, '鍵ファイルの片方が壊れていたため、無事な方で開き、控えを作り直しました。');
    add('two-passwords', s.passwords > 1 ? s.passwords : 0, `${s.passwords} 個のパスワードで開ける状態です（2 台で別々に変えた時などに起きます）。もう一度パスワードを変えると、1 つになります。`);
    const rivals = await this.rivals(s, listing);
    if (s.readOnly && !s.rolledBack) add('newer-epoch', 1, 'ここより新しい世代の鍵があるため、変更できません。パスワードを変えたか暗号化し直した時は、ロックして新しいパスワードで開き直してください。心当たりが無ければ、誰かが置いた偽の鍵かもしれません。下の「無視する」で続けられます。');
    else if (rivals.newer) add('newer-epoch', 1, '別の端末で、全部が暗号化し直されました。ロックして、新しいパスワードで開き直してください。');
    else if (rivals.tied)
      add('newer-epoch', 1, '2 台で同時に暗号化し直したため、金庫が 2 つに分かれています。もう片方にだけある変更を書き出してから、残す方の端末で、もう一度「全部を暗号化し直す」を行ってください。');
    else {
      const epochs = new Set(listing.map((p) => p.split('/')[0]!).filter(isId));
      epochs.delete(epoch.keys.epochId);
      const old = await this.oldEpochs(s, listing);
      const unknown = [...epochs].filter((e) => !old.has(e)).length;
      add('unknown-epoch', unknown, `前の世代と確かめられない世代が ${unknown} 個あります。新しい世代の鍵がまだ届いていないか、別の金庫の物です。自動では消しません。`);
      if (epochs.size > unknown) {
        const pending = await this.pendingOld(s, listing).catch(() => ({ list: [], checked: new Set<string>() }));
        add('old-epoch-changes', pending.list.length, `前の世代に、取り込んでいない変更が ${pending.list.length} 件あります。心当たりがある時だけ取り込んでください。`);
        const blind = [...epochs].filter((e) => old.has(e) && !pending.checked.has(e)).length;
        add('old-epoch-blind', blind, `前の世代のうち ${blind} 個は、今の世代とのつながりの記録が無いため、取り込んでいない変更があるかを確かめられません。`);
        add('old-epoch-present', epochs.size - unknown, '前の世代のファイルが残っています。全部の端末で新しい世代を確認してから消してください。');
      }
    }
    if (s.alive) this.warningList = out;
  }

  /** 今の世代より新しい世代と、同じ番号の別の世代があるか */
  private async rivals(s: Session, listing?: string[]): Promise<{ newer: boolean; tied: boolean }> {
    const { vaultId, epochId, epochNo } = s.epoch.keys;
    const ignored = this.localData?.ignored ?? [];
    const others = (await this.keyFiles([], listing).catch(() => []))
      .map((k) => k.header)
      .filter((h) => h.vault_id === vaultId && h.epoch_id !== epochId && !ignored.includes(h.key_id));
    return { newer: others.some((h) => h.epoch_no > epochNo), tied: others.some((h) => h.epoch_no === epochNo) };
  }

  /** 今の世代より前と確かめられた世代。link.enc をたどれる物と、番号の若い鍵ファイルが同じ金庫にある物だけ */
  private async oldEpochs(s: Session, listing?: string[]): Promise<Set<string>> {
    const { vaultId, epochId, epochNo } = s.epoch.keys;
    const keys = (await this.keyFiles([], listing).catch(() => [])).map((k) => k.header);
    const out = new Set(keys.filter((h) => h.vault_id === vaultId && h.epoch_no < epochNo).map((h) => h.epoch_id));
    for (const k of await this.pastKeys(s)) out.add(k.epochId);
    out.delete(epochId);
    return out;
  }

  ignoreNewer(): Promise<void> {
    return this.exclusive(async () => {
      const s = this.need();
      const { vaultId, epochId, epochNo } = s.epoch.keys;
      const found = (await this.keyFiles()).map((k) => k.header).filter((h) => h.vault_id === vaultId && h.epoch_id !== epochId && h.epoch_no >= epochNo);
      const d = this.localData!;
      d.ignored = [...new Set([...(d.ignored ?? []), ...found.map((h) => h.key_id)])];
      this.o.local.save(d);
      if (!s.rolledBack) s.readOnly = false;
      await this.computeWarnings(s);
      this.emit({ type: 'warnings' });
    });
  }

  /**
   * この端末の記録ごと複製された端末（機種変更の後も両方を使う時など）を見つけ、番号の枝を分ける。
   * 同じ番号を 2 台で使うと、片方の版がもう片方を黙って置き換えるため、すでに置き換わった自分の版は、分岐として書き直す。
   */
  private async separateClone(s: Session): Promise<void> {
    const d = this.localData!;
    if (s.readOnly) return;
    // 重なりに気付いて番号を変えた後にも、前の番号の版は遅れて届く
    for (const me of [d.deviceId, ...(d.former ?? [])]) await this.separate(s, me);
  }
  private async separate(s: Session, me: string): Promise<void> {
    const d = this.localData!;
    const mine = new Map<string, Revision[]>();
    for (const [id, revs] of s.epoch.byItem) {
      const own = revs.filter((r) => r.device_id === me);
      const counts = own.map((r) => r.vv[me]!);
      // 自分が書いた覚えの無い番号か、同じ番号の別の版
      const unknown = Object.keys(d.seen).length > 0 && counts.some((n) => n > (d.seen[id]?.[me] ?? 0));
      if (unknown || new Set(counts).size < counts.length) mine.set(id, own);
    }
    if (!mine.size) return;
    if (me === d.deviceId) {
      d.former = [...(d.former ?? []), me];
      d.deviceId = toHex(randomBytes(8));
      this.remember();
    }
    for (const [id, own] of mine) {
      const reached = new Set<Revision>(s.epoch.heads(id));
      const twins = [...reached].filter((h) => [...reached].some((o) => o.rev_id < h.rev_id && covers(o.vv, h.vv)));
      for (const r of reached) for (const p of r.parents) if (s.epoch.revs.has(p)) reached.add(s.epoch.revs.get(p)!);
      const from = Math.min(...[...reached].map((r) => r.vv[me] ?? Infinity));
      // 番号の上では置き換わっているのに、最新の版の元をたどっても出てこない物。整理で途切れた所より前は、判断できないので触れない
      const off = own.filter((r) => !reached.has(r) && r.vv[me]! >= from);
      const lost = off.filter((r) => !off.some((o) => o.parents.includes(r.rev_id)));
      // 内容がまだ届いていない物も、枝にしておく。もう枝にした物は、増やさない
      const branched = new Set(s.epoch.byItem.get(id)!.flatMap((r) => r.parents));
      for (const r of [...twins, ...lost]) if (!branched.has(r.rev_id)) await this.branch(s, r, r.content);
    }
  }
  /** その版の内容を、今あるどの版も置き換えず、どの版にも置き換えられない、別の枝として書く */
  private async branch(s: Session, rev: Revision, content: Content | null): Promise<void> {
    const device = toHex(randomBytes(8));
    const copy: Revision = { ...rev, content, rev_id: newId(), device_id: device, vv: { [device]: 1 }, parents: [rev.rev_id] };
    const path = metaPath(s.epoch.keys.epochId, copy.rev_id);
    await writeNew(this.storage, path, await sealFile(s.epoch.keys, { type: 'meta', rev_id: copy.rev_id }, padJson(copy)));
    this.check(s);
    s.epoch.add(copy, path);
  }

  dismissRollback(): void {
    const s = this.need();
    if (s.rolledBack) s.readOnly = s.rolledBack = false;
    const seen: LocalData['seen'] = {};
    for (const id of s.epoch.byItem.keys()) seen[id] = s.epoch.itemVv(id);
    this.localData = { ...this.localData!, seen, epochNo: s.epoch.keys.epochNo };
    this.remember();
    this.warningList = this.warningList.filter((w) => w.kind !== 'rollback');
    this.emit({ type: 'warnings' });
  }

  /** この端末の記録を残す。いっぱいで残せなくても、保存や解除そのものは失敗にしない */
  private remember(): void {
    try {
      this.o.local.save(this.localData!);
      this.forgetful = false;
    } catch {
      this.forgetful = true;
    }
  }
  /** 一覧が変わった後の始末。1 項目だけの変化なら itemId を渡す。 */
  private changed(s: Session, itemId?: string): void {
    this.itemCache = null;
    const d = this.localData!;
    for (const id of itemId ? [itemId] : s.epoch.byItem.keys()) d.seen[id] = mergeVv([d.seen[id] ?? {}, s.epoch.itemVv(id)]);
    d.epochNo = Math.max(d.epochNo, s.epoch.keys.epochNo);
    this.remember();
    if (this.state === 'unlocked') {
      this.emit({ type: 'items' });
      this.emit({ type: 'warnings' });
    }
  }

  // ---- 一覧 ----

  private heads(s: Session, id: string): Revision[] {
    if (!s.epoch.byItem.has(id)) throw new KinkoError('not-found', '項目が見つかりません。');
    return [...s.epoch.heads(id)].sort(preferred);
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
  /** フォルダーと一緒に捨てた物。前に別に捨てた物は含めない */
  private removedWith(s: Session, folder: Id): Set<Id> {
    const inside = new Map<Id, { id: Id; at: number }[]>();
    for (const id of s.epoch.byItem.keys()) {
      const at = this.removedAt(id);
      const parent = at === null ? null : this.lastLive(s, id)?.parent_id;
      if (at !== null && parent) inside.set(parent, [...(inside.get(parent) ?? []), { id, at }]);
    }
    const under = new Map<Id, number>();
    const queue = [folder];
    for (const p of queue)
      for (const c of inside.get(p) ?? []) {
        if (c.id === folder || under.has(c.id)) continue;
        under.set(c.id, c.at);
        queue.push(c.id);
      }
    const top = this.removedAt(folder) ?? 0;
    const others = [...under].filter(([, at]) => at <= top).sort((a, b) => b[1] - a[1]);
    const same = others.filter(([, at]) => at === top);
    // 0.3.6 までは、奥から 1 つずつ、別の時刻で捨てていた。間の空いていない続きを、同じ操作とみなす
    const out = new Set<Id>(same.map(([id]) => id));
    let last = top;
    if (!same.length)
      for (const [id, at] of others) {
        if (last - at > 10_000) break;
        out.add(id);
        last = at;
      }
    return out;
  }
  removedAt(id: Id): number | null {
    const s = this.need();
    if (this.all().has(id) || !s.epoch.byItem.has(id)) return null;
    const heads = this.heads(s, id);
    return heads.every((h) => h.deleted) ? Math.max(...heads.map((h) => h.modified_at)) : null;
  }
  async keep(text: string | null): Promise<void> {
    const s = this.need();
    const sealed = text === null ? null : toBase64(await sealFile(s.epoch.keys, { type: 'data', object_id: newId() }, encodeText(text)));
    this.check(s);
    const d = this.localData!;
    const before = d.kept;
    if (sealed) d.kept = { epochId: s.epoch.keys.epochId, sealed };
    else delete d.kept;
    this.remember();
    if (!this.forgetful) return;
    if (before) d.kept = before;
    else delete d.kept;
    throw new KinkoError('io', 'この端末の記録を残せませんでした。');
  }
  async kept(): Promise<string | null> {
    const s = this.need();
    const { kept } = this.localData!;
    if (kept?.epochId !== s.epoch.keys.epochId) return null;
    try {
      return decodeText((await openFile(s.epoch.keys, fromBase64(kept.sealed), 'data')).payload);
    } catch {
      return null;
    }
  }
  sameContent(id: Id, a: Id, b: Id): boolean {
    const s = this.need();
    return this.revision(s, id, a).content?.sha256 === this.revision(s, id, b).content?.sha256;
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
    let shown = 0;
    await this.readBodies(s, signal, (left) => {
      // 本文を読み終わるまでは、分かった分から返す
      if (!onPartial || !left || Date.now() - shown < 400) return;
      onPartial(s.index.find(terms), left);
      shown = Date.now();
    });
    const steps = s.index.search(terms);
    for (let from = performance.now(); ; ) {
      const r = steps.next();
      if (r.done) return signal?.aborted ? [] : r.value;
      if (performance.now() - from < 12) continue;
      // 件数が多い時も、入力と表示を止めない
      await new Promise((next) => setTimeout(next));
      this.check(s);
      if (signal?.aborted) return [];
      from = performance.now();
    }
  }
  async tags(signal?: AbortSignal): Promise<TagInfo[]> {
    const s = this.need();
    await this.readBodies(s, signal);
    return s.index.tags();
  }
  /** まだ索引に無い本文を読んで、メモリに覚える */
  private async readBodies(s: Session, signal?: AbortSignal, onRead?: (left: number) => void): Promise<void> {
    const { index } = s;
    index.sync(this.all());
    const unread = [...this.all().values()].filter(
      (i) => i.kind === 'file' && isText(i.mime, i.name) && i.size <= 2_000_000 && !index.hasBody(i.id) && s.epoch.available(this.revision(s, i.id, i.revId).content),
    );
    if (!unread.length) return;
    let left = unread.length;
    onRead?.(left);
    await pool(unread, 8, async (i) => {
      if (signal?.aborted || !s.alive) return;
      const text = await this.readText(i.id, i.revId).catch((e: unknown) => (e instanceof KinkoError && e.code === 'invalid' ? '' : null));
      if (!s.alive) return;
      if (text !== null) index.setBody(i.id, i.revId, text);
      left--;
      if (!signal?.aborted) onRead?.(left);
    });
    this.check(s);
    index.sync(this.all());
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
        s.epoch.objects.set(seg.id, [path]);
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
    at = this.now(),
  ): Promise<Revision> {
    const me = this.localData!.deviceId;
    const base = mergeVv(parents.map((p) => p.vv));
    const last = mergeVv([this.localData!.seen[itemId] ?? {}, ...[s.epoch, ...s.past.values()].map((e) => e.itemVv(itemId))]);
    // 番号の続きにするのは、元にした版が、その番号の最後の版まで含む時だけ。飛ばすと、元にしていない版まで置き換えたことになる
    // 古い版から書いた時と、前に見た版が見当たらない時は、新しい枝の番号にして、必ず分岐として残す
    let device = [me, ...this.branches].find((d) => (d === me || d in base) && (base[d] ?? 0) === (last[d] ?? 0));
    if (!device) this.branches.add((device = toHex(randomBytes(8))));
    const vv: VersionVector = { ...base, [device]: (base[device] ?? 0) + 1 };
    const rev: Revision = {
      rev_id: newId(),
      item_id: itemId,
      kind: next.kind,
      name: next.name,
      parent_id: next.parent_id,
      deleted: next.deleted,
      created_at: next.created_at,
      modified_at: Math.max(at, ...parents.map((p) => p.modified_at + 1)),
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
      this.checkParent(parentId);
      return this.make(this.needWritable(), parentId, name, mime, data);
    });
  }
  private async make(s: Session, parentId: Id | null, name: string, mime: string | null, data: Uint8Array): Promise<Id> {
    const n = checkName(name);
    const id = newId();
    const content = await this.store(s, data, mime || guessMime(n));
    await this.commit(s, id, [], { kind: 'file', name: n, parent_id: parentId, deleted: false, content, created_at: this.now() });
    return id;
  }
  write(id: Id, baseRevId: Id, data: Uint8Array): Promise<Id> {
    return this.exclusive(() => this.save(this.needWritable(), id, baseRevId, data));
  }
  private async save(s: Session, id: Id, baseRevId: Id, data: Uint8Array): Promise<Id> {
    let base = this.revision(s, id, baseRevId);
    if (!base.content) throw new KinkoError('invalid', 'この項目には、内容を保存できません。');
    // 書いている間に変わったのが名前や場所だけなら、その続きとして書く。元の版から書くと、自分の改名と本文が分岐になる
    const now = this.current(s, id)[0]!;
    if (supersedes(now, base) && now.content?.sha256 === base.content.sha256) base = now;
    if (base.content!.sha256 === (await sha256Hex(data)) && this.heads(s, id).includes(base)) return base.rev_id;
    const parents = this.current(s, id);
    const content = await this.store(s, data, base.content!.mime);
    const rev = await this.commit(s, id, parents.includes(base) ? [base, ...parents.filter((p) => p !== base)] : [base], { ...base, content });
    return rev.rev_id;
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
      // 全部を同じ時刻にする。戻す時に、一緒に捨てた物だけを戻すため
      const at = Math.max(this.now(), ...targets.flatMap((t) => this.heads(s, t).map((h) => h.modified_at + 1)));
      for (const t of targets.reverse()) {
        const heads = this.heads(s, t);
        await this.commit(s, t, heads, { ...heads[0]!, deleted: true, content: null }, at);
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
        // 古い断片を指し直すだけだと、別の端末の整理がその断片を消すことがある。新しい断片として書く
        let content = rev.content;
        if (content) {
          const data = await s.epoch.readContent(this.storage, content);
          content = await this.store(s, data, content.mime);
          data.fill(0);
        }
        // 生きている項目を過去の版へ戻す時は、名前と場所は今のままにする
        const now = revId && !gone ? this.current(s, item) : null;
        await this.commit(s, item, now ?? this.heads(s, item), { ...rev, content, name: now?.[0]!.name ?? rev.name, parent_id: now ? now[0]!.parent_id : parent, deleted: false });
      };
      const rev = revId ? this.revision(s, id, revId) : this.lastLive(s, id);
      if (!rev || rev.deleted) throw new KinkoError('not-found', '復元できる版がありません。');
      const together = gone && rev.kind === 'folder' ? this.removedWith(s, id) : null;
      await one(id, rev);
      if (!together) return;
      const queue = [id];
      for (const folder of queue)
        for (const child of [...s.epoch.byItem.keys()]) {
          const live = this.all().has(child) ? null : this.lastLive(s, child);
          if (live?.parent_id !== folder || !together.has(child)) continue;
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
    if (!a.content || !b.content || !isText(a.content.mime, a.name) || !isText(b.content.mime, b.name)) return { heads, text: null, clean: false };
    // 片方の内容が届かない・文字として読めない時も、どちらを残すかは選べるようにする
    const read = (r: Revision): Promise<string | null> => this.readText(id, r.rev_id).catch(() => null);
    const [ra, rb] = [await read(a), await read(b)];
    this.check(s);
    if (ra === null || rb === null) return { heads, text: null, clean: false };
    // 改行の種類だけの違いを、食い違いにしない。保存する時に、元の種類へ戻す
    const lf = (t: string): string => t.replace(/\r\n?/g, '\n');
    const [ta, tb] = [lf(ra), lf(rb)];
    const base = this.commonBase(s, id, [a, b], (r) => !!r.content && s.epoch.available(r.content));
    const label = (r: Revision): string => `${r.device_id === this.localData!.deviceId ? 'この端末' : '別の端末'} ${stamp(r.modified_at)}`;
    const baseText = lf((base && (await read(base))) ?? '');
    this.check(s);
    const m = merge3(baseText, ta, tb, [label(a), label(b)]);
    return { heads, ...m };
  }

  /** どの先端も含んでいる、いちばん新しい版 */
  private commonBase(s: Session, id: Id, heads: Revision[], usable: (r: Revision) => boolean = () => true): Revision | undefined {
    const shared = s.epoch.byItem.get(id)!.filter((r) => usable(r) && heads.every((h) => supersedes(h, r)));
    return headsOf(shared).sort(preferred)[0];
  }

  resolve(id: Id, how: { keep: Id } | { text: string } | { both: true }, shown: Id[]): Promise<void> {
    return this.exclusive(async () => {
      const s = this.needWritable();
      const seen = shown.map((r) => this.revision(s, id, r));
      // 見せた版と、それと同じ内容の先端だけを置き換える
      const heads = [...new Set([...seen, ...this.heads(s, id).filter((h) => seen.some((x) => distinctHeads([x, h]).length === 1))])];
      const distinct = distinctHeads(heads);
      const top = distinct[0];
      if (!top) throw new KinkoError('invalid', '統合する版がありません。');
      if ('keep' in how) {
        const keep = heads.find((h) => h.rev_id === how.keep);
        if (!keep) throw new KinkoError('stale', 'その版は、もう最新ではありません。開き直してください。');
        await this.commit(s, id, heads, keep);
      } else if ('text' in how) {
        if (!top.content) throw new KinkoError('invalid', 'この項目には、本文を保存できません。');
        const crlf = (await this.readText(id, top.rev_id).catch(() => '')).includes('\r\n');
        // 片方だけが変えた名前と場所は、そちらを採る。両方が違う物に変えていれば、代表の物
        const alive = distinct.filter((h) => !h.deleted);
        const base = this.commonBase(s, id, alive);
        const pick = <K extends 'name' | 'parent_id'>(key: K): Revision[K] => {
          const changed = new Set(alive.map((h) => h[key]).filter((v) => !base || v !== base[key]));
          return changed.size === 1 ? [...changed][0]! : top[key];
        };
        await this.commit(s, id, heads, { ...top, name: pick('name'), parent_id: pick('parent_id'), content: await this.store(s, encodeText(crlf ? how.text.replace(/\r?\n/g, '\r\n') : how.text), top.content.mime) });
      } else {
        // 控えを先に作り、全部できてから 1 つにまとめる
        for (const h of distinct.slice(1)) {
          if (h.deleted || h.kind === 'folder') continue;
          // 「1. 長い題」のような名前の後ろを、拡張子と間違えない
          const dot = h.name.lastIndexOf('.');
          const [stem, ext] = dot > 0 && h.name.length - dot <= 24 ? [h.name.slice(0, dot), h.name.slice(dot)] : [h.name, ''];
          const suffix = ` (分岐 ${stamp(h.modified_at).replace(/[/:]/g, '-')})${ext}`;
          const parent = h.parent_id && this.all().get(h.parent_id)?.kind === 'folder' ? h.parent_id : null;
          await this.commit(s, newId(), [], { ...h, name: checkName(stem.slice(0, 255 - suffix.length).replace(/[\uD800-\uDBFF]$/, '') + suffix), parent_id: parent });
        }
        await this.commit(s, id, heads, top);
      }
    });
  }

  // ---- 鍵の管理 ----

  private async rememberKey(s: Session, key: { keyId: string; raw: Bytes }): Promise<void> {
    if (!s.alive) return;
    this.localData!.keys = { [key.keyId]: await sha256Hex(key.raw) };
    this.remember();
  }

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
        await this.writeKey(key);
        await this.rememberKey(s, key);
      } finally {
        vmk.fill(0);
      }
      for (const k of family) await this.removeKey(k);
      s.passwords = 1;
      s.brokenKeys = 0;
      await this.computeWarnings(s);
      this.emit({ type: 'warnings' });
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
        const step = (): void => this.emit({ type: 'progress', label: '全部を暗号化し直しています', done: ++done, total, byUser: true });
        await pool(objects, 2, async (g) => {
          const payload = await old.readSegment(this.storage, g, old.objects.get(g.id)!);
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
        await put(copyPath(key.keyId), key.raw); // 控えが先でも、ここで新しい世代が有効になる
        await put(keyPath(key.keyId), key.raw);
        this.localData!.keys = { [key.keyId]: await sha256Hex(key.raw) };
      } catch (e) {
        for (const p of written.reverse()) await this.storage.remove(p).catch(() => undefined);
        await this.storage.removeEmptyDir(keys.epochId).catch(() => undefined);
        throw e;
      } finally {
        vmk.fill(0);
        oldVmk.fill(0);
      }
      s.past.set(old.keys.epochId, old);
      s.epoch = new Epoch(keys);
      s.link = null;
      await this.load(s);
      this.check(s);
      this.changed(s);
    });
  }

  /** 前の世代にあって、今の世代に含まれない版（先端だけ）。checked は、中身を確かめられた世代 */
  private async pendingOld(s: Session, listing?: string[]): Promise<{ list: { rev: Revision; from: Epoch }[]; checked: Set<string> }> {
    listing ??= await this.storage.listAll('');
    const strays = await this.strays.find(this.storage, listing);
    const checked = new Set<string>();
    const found = new Map<string, { rev: Revision; from: Epoch }>();
    const byItem = new Map<string, Revision[]>();
    for (const keys of await this.pastKeys(s)) {
      const old = s.past.get(keys.epochId) ?? new Epoch(keys);
      s.past.set(keys.epochId, old);
      await old.sync(this.storage, listing, strays);
      this.check(s);
      checked.add(keys.epochId);
      for (const rev of old.revs.values()) {
        const same = found.get(rev.rev_id);
        if (!same) byItem.set(rev.item_id, [...(byItem.get(rev.item_id) ?? []), rev]);
        if (!same || (!same.from.available(rev.content) && old.available(rev.content))) found.set(rev.rev_id, { rev, from: old });
      }
    }
    const taken = new Set([...s.epoch.revs.values()].flatMap((r) => r.parents)); // 取り込み済みの版は、元の rev_id を parents に持つ
    const heads = [...byItem.values()].flatMap(headsOf);
    // 取り込んだ版は、後の整理で消えることがある。この端末でも覚えておく
    const d = this.localData!;
    const known = heads.map((r) => r.rev_id).filter((r) => taken.has(r) || d.taken?.includes(r));
    if (known.length !== (d.taken?.length ?? 0)) {
      d.taken = known;
      this.remember();
    }
    // 記録ごと複製した端末があると、同じ番号の別の版がありうる。番号では含んでいても、中身は含んでいない
    const twin = (r: Revision): boolean =>
      [...byItem.get(r.item_id)!, ...(s.epoch.byItem.get(r.item_id) ?? [])].some((o) => o.rev_id !== r.rev_id && o.device_id === r.device_id && o.vv[r.device_id] === r.vv[r.device_id]);
    const list = heads.filter((r) => !known.includes(r.rev_id) && !s.epoch.revs.has(r.rev_id) && (!covers(s.epoch.itemVv(r.item_id), r.vv) || twin(r)));
    return { list: list.map((r) => found.get(r.rev_id)!), checked };
  }
  async oldChanges(): Promise<{ name: string; kind: ItemInfo['kind']; deleted: boolean; modifiedAt: number; exists: boolean }[]> {
    const s = this.need();
    const pending = await this.pendingOld(s);
    this.check(s);
    return pending.list.map(({ rev: r }) => ({ name: r.name, kind: r.kind, deleted: r.deleted, modifiedAt: r.modified_at, exists: this.all().has(r.item_id) }));
  }
  importOldEpoch(): Promise<number> {
    return this.exclusive(async () => {
      const s = this.needWritable();
      const pending = await this.pendingOld(s);
      let n = 0;
      for (const { rev, from } of pending.list) {
        if (!from.available(rev.content)) continue;
        this.check(s);
        let content = rev.content;
        if (content) {
          const data = await from.readContent(this.storage, content);
          content = await this.store(s, data, content.mime);
          data.fill(0);
        }
        // 漏れた鍵で作られた偽物かもしれない。番号を引き継がず、今ある版とは必ず分岐させる
        await this.branch(s, rev, content);
        n++;
      }
      await this.computeWarnings(s);
      this.changed(s);
      return n;
    });
  }
  removeOldEpochs(opts: { discard?: boolean } = {}): Promise<void> {
    return this.exclusive(async () => {
      const s = this.needWritable();
      const { epochId, epochNo, vaultId } = s.epoch.keys;
      if (this.warningList.some((w) => w.kind === 'incomplete-epoch' || w.kind === 'unreadable'))
        throw new KinkoError('not-arrived', '新しい世代が全部そろっていないため、前の世代を消せません。');
      const files = await this.keyFiles();
      if (files.some((k) => k.header.vault_id !== vaultId || k.header.epoch_no > epochNo || (k.header.epoch_no === epochNo && k.header.epoch_id !== epochId)))
        throw new KinkoError('invalid', '別の金庫か、同時に作られた世代の鍵があるため、自動では消せません。');
      const old = await this.oldEpochs(s);
      const present = new Set((await this.storage.listAll('')).map((p) => p.split('/')[0]!).filter((d) => isId(d) && d !== epochId));
      if (present.size && ![...present].some((d) => old.has(d)))
        throw new KinkoError('invalid', '前の世代と確かめられる物がありません。残っているのは、鍵がまだ届いていない新しい世代か、別の金庫の物かもしれないため、消しません。');
      const { list, checked } = await this.pendingOld(s);
      if (list.length && !opts.discard) throw new KinkoError('invalid', `前の世代に、取り込んでいない変更が ${list.length} 件あります。先に取り込むか、捨ててよいかを確かめてください。`);
      if ([...present].some((d) => old.has(d) && !checked.has(d)) && !opts.discard) throw new KinkoError('invalid', '前の世代に、取り込んでいない変更があるかを確かめられない物があります。捨ててよいかを確かめてください。');
      for (const k of files) if (old.has(k.header.epoch_id)) await this.removeKey(k);
      for (const d of [...present].filter((e) => old.has(e))) {
        for (const p of await this.storage.listAll(d)) if (p.endsWith('.enc')) await this.storage.remove(p);
        await this.storage.removeEmptyDir(d);
      }
      await this.computeWarnings(s);
      this.emit({ type: 'warnings' });
    });
  }

  private async intact(s: Session, id: string, heads: Revision[]): Promise<boolean> {
    try {
      for (const h of heads) if (h.content) (await s.epoch.readContent(this.storage, h.content)).fill(0);
      return true;
    } catch (e) {
      if (e instanceof KinkoError && e.code !== 'io') s.epoch.damaged.add(id);
      return false;
    }
  }
  /** 端末の時計が、大きく飛ばずに 3 日続いているか。狂った時計で、ごみ箱を早く空にしないため */
  clockSteady(): boolean {
    this.need();
    const d = this.localData!;
    const now = this.now();
    const jumped = !d.clock || now < d.clock.at - DAY || now > d.clock.at + 45 * DAY;
    d.clock = { at: now, since: jumped ? now : d.clock!.since };
    this.remember();
    return now - d.clock.since >= 3 * DAY;
  }
  prune({ retentionDays }: PruneOptions): Promise<number> {
    return this.exclusive(async () => {
      const s = this.need();
      if (!retentionDays || s.readOnly || s.epoch.unreadable.size || this.warningList.some((w) => w.kind === 'rollback' || w.kind === 'incomplete-epoch')) return 0;
      const { epoch } = s;
      const now = this.now();
      const doomed: Revision[] = [];
      const told = epoch.damaged.size;
      epoch.damaged.clear();
      for (const [id, revs] of [...epoch.byItem]) {
        const heads = epoch.heads(id);
        if (!heads.every((h) => epoch.available(h.content))) continue; // 最新の内容がそろうまで、古い物を消さない
        const old: Revision[] = [];
        // 置き換えた版は、必ず後の時刻を持つ。時刻の順に並べ、すぐ後ろだけを見る
        const line = [...revs].sort((a, b) => a.modified_at - b.modified_at);
        for (const [i, r] of line.entries()) {
          if (heads.includes(r)) continue;
          let replacedAt = Infinity;
          // 続けて保存した途中の版は 7 日で間引く。別の端末が、それを元に書いて同期する前に消さないよう、短くしすぎない
          let draft = false;
          for (let j = i + 1; j < line.length && !draft; j++) {
            const o = line[j]!;
            const soon = o.modified_at - r.modified_at < 600_000;
            if (!soon && replacedAt < Infinity) break;
            if (!supersedes(o, r)) continue;
            replacedAt = Math.min(replacedAt, o.modified_at);
            draft = soon && o.device_id === r.device_id && !o.deleted && !r.deleted && now - o.modified_at > 7 * DAY;
          }
          if (now - replacedAt > retentionDays * DAY || draft) old.push(r);
        }
        // ファイルがあっても、途中で切れているか壊れていることがある。残す物が本当に読める時だけ、古い物を消す
        if (old.length && (await this.intact(s, id, heads))) doomed.push(...old);
        this.check(s);
      }
      if (told || epoch.damaged.size) {
        await this.computeWarnings(s);
        this.emit({ type: 'warnings' });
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
          const paths = epoch.objects.get(g.id);
          if (!paths || kept.has(g.id)) continue;
          this.check(s);
          for (const path of paths) await this.storage.remove(path);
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
