// ファイルの読み書き。金庫のフォルダーから見た相対パス（区切りは /）で扱う。
import { KinkoError } from './crypto.ts';

export interface Storage {
  /** dir の下の全ファイルの相対パス。dir が無ければ空。 */
  listAll(dir: string): Promise<string[]>;
  exists(path: string): Promise<boolean>;
  read(path: string): Promise<Uint8Array>;
  /** 親フォルダーは無ければ作る。 */
  write(path: string, data: Uint8Array): Promise<void>;
  remove(path: string): Promise<void>;
  /** 中が空のフォルダーだけを消す。空でなければ何もしない。 */
  removeEmptyDir(path: string): Promise<void>;
}

/** 端末ごとの覚え書き。同期されない場所に置く。平文の名前は入れない。 */
export interface LocalState {
  load(): LocalData | null;
  save(data: LocalData): void;
  /** 金庫のフォルダーの名前や場所が変わる前の、同じ金庫の記録を引き継ぐ。無ければ null */
  adopt?(vaultId: string): LocalData | null;
}
export interface LocalData {
  deviceId: string;
  vaultId: string;
  /** 前に使っていた番号。複製した端末と重なっていたため、変えた物。後から届く版も、重なりを確かめる */
  former?: string[];
  /** これまでに見た最大の世代番号 */
  epochNo: number;
  /** 項目ごとに、これまでに見た版ベクトルの最大値 */
  seen: Record<string, Record<string, number>>;
  /** 前に開けた鍵ファイル（key_id → 中身の SHA-256）。壊れたのか、パスワードが違うのかを見分ける */
  keys?: Record<string, string>;
  /** 利用者が「偽物として無視する」とした鍵ファイル */
  ignored?: string[];
  /** 保存できないままロックした時の、書きかけ。その世代の鍵で暗号化してある */
  drafts?: Draft[];
  /** 前の世代から取り込んだ版。今の世代の整理で消えても、また知らせないため */
  taken?: string[];
  /** 整理のための時計。at は前に見た時刻、since は、大きく飛ばずに続いている時刻の始まり */
  clock?: { at: number; since: number };
  /** ごみ箱の物の、入口の場所。戻した時に置き直す。その世代の鍵で暗号化してある */
  kept?: { epochId: string; sealed: string };
}
export interface Draft {
  epochId: string;
  /** まだ 1 度も保存していないノートは null */
  itemId: string | null;
  baseRevId?: string;
  /** 新しいノートの名前。本文と同じく暗号化してある */
  name?: string;
  parentId?: string | null;
  sealed: string;
  at: number;
}

const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * 新しい名前で書き、読み戻して一致を確かめる。上書きはしない。
 * 失敗した時は、自分が書きかけた物だけを消す。
 */
export async function writeNew(storage: Storage, path: string, data: Uint8Array): Promise<void> {
  if (await storage.exists(path)) throw new KinkoError('io', '同じ名前のファイルがすでにあるため、書き込みを中止しました。');
  try {
    await storage.write(path, data);
    if (!same(await storage.read(path), data)) throw new Error('mismatch');
  } catch {
    await storage.remove(path).catch(() => undefined);
    throw new KinkoError('io', '保存できませんでした。空き容量と、金庫のフォルダーに書き込めるかを確認してください。');
  }
}

/** 試験と確認用ページで使う、メモリ上の保管場所。 */
export class MemoryStorage implements Storage {
  files: Map<string, Uint8Array>;
  constructor(files: Map<string, Uint8Array> = new Map()) {
    this.files = files;
  }
  async listAll(dir: string): Promise<string[]> {
    const prefix = dir ? dir + '/' : '';
    return [...this.files.keys()].filter((k) => k.startsWith(prefix));
  }
  async exists(path: string): Promise<boolean> {
    return this.files.has(path);
  }
  async read(path: string): Promise<Uint8Array> {
    const f = this.files.get(path);
    if (!f) throw new Error('not found');
    return f.slice();
  }
  async write(path: string, data: Uint8Array): Promise<void> {
    this.files.set(path, data.slice());
  }
  async remove(path: string): Promise<void> {
    this.files.delete(path);
  }
  async removeEmptyDir(): Promise<void> {}
}

export class MemoryLocalState implements LocalState {
  data: LocalData | null = null;
  load(): LocalData | null {
    return this.data ? structuredClone(this.data) : null;
  }
  save(data: LocalData): void {
    this.data = structuredClone(data);
  }
}
