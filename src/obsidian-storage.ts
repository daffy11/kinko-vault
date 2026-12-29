import { normalizePath, type App, type DataAdapter } from 'obsidian';
import type { LocalData, LocalState, Storage } from './core/storage.ts';

/** Obsidian のファイル操作。金庫のフォルダーの外には触れない。 */
export class ObsidianStorage implements Storage {
  private readonly adapter: DataAdapter;
  /** 金庫のフォルダー。Obsidian の中で名前や場所が変わったら、付いていく */
  private readonly folder: () => string;
  private readonly dirs = new Set<string>();
  /** 前に見た時は、フォルダーがあった */
  private seen = false;
  constructor(app: App, folder: () => string) {
    this.adapter = app.vault.adapter;
    this.folder = folder;
  }
  private get root(): string {
    return normalizePath(this.folder());
  }
  private abs(path: string): string {
    return path ? `${this.root}/${path}` : this.root;
  }
  async listAll(dir: string): Promise<string[]> {
    const start = this.abs(dir);
    const { root } = this;
    const found = await this.adapter.exists(start);
    if (start === root) this.seen = found;
    if (!found) return [];
    const out: string[] = [];
    let level = [start];
    while (level.length) {
      const found = await Promise.all(level.map((d) => this.adapter.list(d)));
      for (const f of found) for (const p of f.files) out.push(p.slice(root.length + 1));
      level = found.flatMap((f) => f.folders);
    }
    return out;
  }
  exists(path: string): Promise<boolean> {
    return this.adapter.exists(this.abs(path));
  }
  async read(path: string): Promise<Uint8Array> {
    return new Uint8Array(await this.adapter.readBinary(this.abs(path)));
  }
  async write(path: string, data: Uint8Array): Promise<void> {
    // あったはずの金庫が、丸ごと無い。移されたか消されたので、同じ場所に作り直さない。鍵の無い所へ書くと、後で開けなくなる
    if (this.seen && !(await this.adapter.exists(this.root))) throw new Error('金庫のフォルダーがありません');
    const full = this.abs(path);
    const dir = full.slice(0, full.lastIndexOf('/'));
    await this.ensureDir(dir);
    const exact = data.byteLength === data.buffer.byteLength ? data.buffer : data.slice().buffer;
    try {
      await this.adapter.writeBinary(full, exact as ArrayBuffer);
    } catch (e) {
      // 同期ソフトなどが、フォルダーごと消していることがある。作り直して 1 度だけやり直す
      if (await this.adapter.exists(dir).catch(() => true)) throw e;
      this.dirs.clear();
      await this.ensureDir(dir);
      await this.adapter.writeBinary(full, exact as ArrayBuffer);
    }
  }
  private async ensureDir(dir: string): Promise<void> {
    if (this.dirs.has(dir)) return;
    const cut = dir.lastIndexOf('/');
    if (cut > 0) await this.ensureDir(dir.slice(0, cut));
    if (!(await this.adapter.exists(dir)))
      await this.adapter.mkdir(dir).catch(async (e: unknown) => {
        if (!(await this.adapter.exists(dir))) throw e; // 同時に作られただけなら成功とみなす
      });
    this.dirs.add(dir);
  }
  async remove(path: string): Promise<void> {
    const full = this.abs(path);
    if (await this.adapter.exists(full)) await this.adapter.remove(full);
  }
  async removeEmptyDir(path: string): Promise<void> {
    if (!path || !(await this.exists(path)) || (await this.listAll(path)).length) return;
    await this.adapter.rmdir(this.abs(path), true);
    this.dirs.clear();
  }
}

/** この端末だけの覚え書き。Obsidian の localStorage は同期されない。 */
export class ObsidianLocalState implements LocalState {
  private readonly app: App;
  private readonly folder: () => string;
  constructor(app: App, folder: () => string) {
    this.app = app;
    this.folder = folder;
  }
  private read(folder: string): LocalData | null {
    const d = this.app.loadLocalStorage(PREFIX + normalizePath(folder)) as LocalData | null;
    return d && typeof d === 'object' && d.deviceId && d.seen ? d : null;
  }
  load(): LocalData | null {
    return this.read(this.folder());
  }
  save(data: LocalData): void {
    this.app.saveLocalStorage(PREFIX + normalizePath(this.folder()), data);
  }
  adopt(vaultId: string): LocalData | null {
    const here = normalizePath(this.folder());
    // 本体は「Vault の番号-名前」で置く。ほかの Vault の物には触れない
    const mine = `${(this.app as App & { appId?: string }).appId ?? ''}-${PREFIX}`;
    for (const key of Object.keys(window.localStorage)) {
      if (!key.startsWith(mine)) continue;
      const from = key.slice(mine.length);
      const found = from === here ? null : this.read(from);
      if (found?.vaultId !== vaultId) continue;
      this.save(found);
      this.app.saveLocalStorage(PREFIX + from, null);
      return found;
    }
    return null;
  }
}
const PREFIX = 'kinko-vault:';
