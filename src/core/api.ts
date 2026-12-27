// 画面（src/ui）と中核（src/core）の境界。画面はこのファイルの型だけに依存する。

export type Id = string;

export type VaultPhase = 'absent' | 'locked' | 'unlocked';

export interface ItemInfo {
  id: Id;
  kind: 'file' | 'folder';
  name: string;
  /** 最上位は null。親が見つからない項目は orphan = true で、parentId は null にして返す。 */
  parentId: Id | null;
  createdAt: number;
  modifiedAt: number;
  /** ファイルだけ */
  mime: string | null;
  size: number;
  /** 代表として見せている版 */
  revId: Id;
  /** 2 つ以上の異なる先端がある */
  conflict: boolean;
  orphan: boolean;
}

export interface RevisionInfo {
  revId: Id;
  name: string;
  modifiedAt: number;
  deviceId: string;
  thisDevice: boolean;
  deleted: boolean;
  mime: string | null;
  size: number;
  /** 先端（最新）かどうか */
  head: boolean;
  /** 内容の断片が全部この端末にあるか。false は「同期待ち」 */
  available: boolean;
}

export interface MergeProposal {
  /** 比べた先端（2 つ） */
  heads: [RevisionInfo, RevisionInfo];
  /** テキスト同士なら統合案。<<<<<<< などの目印が残る所は clean = false */
  text: string | null;
  clean: boolean;
}

export interface Warning {
  kind:
    | 'rollback' // 前に見た版より古い、または消えている
    | 'unreadable' // 読めない・壊れた・届いていないファイル
    | 'incomplete-epoch' // 主鍵の作り直し後、まだ全部届いていない
    | 'newer-epoch' // もっと新しい世代の鍵がある（古いパスワードで開いた）
    | 'old-epoch-changes' // 前の世代に、取り込んでいない版がある
    | 'old-epoch-present'; // 前の世代がまだ残っている
  message: string;
  count: number;
}

export type VaultEvent =
  | { type: 'phase'; phase: VaultPhase }
  | { type: 'items' }
  | { type: 'warnings' }
  | { type: 'progress'; label: string; done: number; total: number | null };

export interface SearchHit {
  itemId: Id;
  /** 入っているフォルダー。例: 証明書/契約。最上位なら空 */
  path: string;
  /** 本文に一致した行の抜粋。名前やフォルダーだけに一致したら null。秘密欄の値は伏せてある */
  excerpt: string | null;
  /** 飛び飛びの一致や、打ち間違いを補った一致 */
  fuzzy: boolean;
}

export interface BlobHandle {
  url: string;
  mime: string;
  release(): void;
}

/** 失敗はすべて KinkoError で投げる。message は、そのまま利用者に見せてよい日本語。 */
export type ErrorCode =
  | 'locked'
  | 'wrong-password'
  | 'weak-password'
  | 'unsupported'
  | 'corrupt'
  | 'not-arrived' // 同期待ち
  | 'not-found'
  | 'stale' // 編集の元にした版が、すでに最新ではない
  | 'invalid'
  | 'io';

export interface KinkoService {
  phase(): VaultPhase;
  on(cb: (ev: VaultEvent) => void): () => void;
  warnings(): Warning[];

  create(password: string): Promise<void>;
  unlock(password: string): Promise<void>;
  /** 同期的に終わる。鍵・一覧・Blob URL を捨て、phase イベントを同期的に送る。 */
  lock(): void;

  /** 削除済みを除く全項目。並び順は保証しない。 */
  items(): ItemInfo[];
  item(id: Id): ItemInfo | null;
  /** 削除済みで、まだ復元できる項目 */
  trash(): ItemInfo[];

  /** 内容を読む。revId を省くと代表の版。 */
  read(id: Id, revId?: Id): Promise<Uint8Array>;
  readText(id: Id, revId?: Id): Promise<string>;
  /** 画像・音声・動画用。lock() で全部無効になる。 */
  blobUrl(id: Id, revId?: Id): Promise<BlobHandle>;

  createFolder(parentId: Id | null, name: string): Promise<Id>;
  createFile(parentId: Id | null, name: string, mime: string | null, data: Uint8Array): Promise<Id>;
  /**
   * 内容を保存して新しい revId を返す。baseRevId は編集を始めた時の版。
   * すでに別の版が最新なら上書きせず、分岐として残す（データは失われない）。
   */
  write(id: Id, baseRevId: Id, data: Uint8Array): Promise<Id>;
  rename(id: Id, name: string): Promise<void>;
  move(id: Id, parentId: Id | null): Promise<void>;
  /** フォルダーは中身ごと */
  remove(id: Id): Promise<void>;
  restore(id: Id, revId?: Id): Promise<void>;

  revisions(id: Id): RevisionInfo[];
  proposeMerge(id: Id): Promise<MergeProposal>;
  /** 分岐を 1 つにする。keep: その版を採用 / text: 書き直した本文 / both: もう片方を別の項目として残す */
  resolve(
    id: Id,
    how: { keep: Id } | { text: string } | { both: true },
  ): Promise<void>;

  /**
   * 名前・フォルダー・本文から探す。空白で区切った語を全部含む項目を、近い順に返す。
   * 索引はメモリにだけ作り、lock() で捨てる。本文を読み終わるまでは、途中の結果と残りの件数を onPartial へ渡す。
   */
  search(query: string, signal?: AbortSignal, onPartial?: (hits: SearchHit[], left: number) => void): Promise<SearchHit[]>;
  /** 同期で届いた変更を読み直す */
  refresh(): Promise<void>;

  changePassword(current: string, next: string): Promise<void>;
  /** 主鍵を作り直し、全項目を暗号化し直す */
  reencryptAll(current: string, next: string): Promise<void>;
  /** 前の世代にだけある版を取り込む。戻り値は取り込んだ件数 */
  importOldEpoch(): Promise<number>;
  /** 「前より古い・消えている」の警告を、承知のうえで消す */
  dismissRollback(): void;
  /** 前の世代を消す */
  removeOldEpochs(): Promise<void>;
}

/** 画面が外の世界に頼む物。Obsidian 版は src/main.ts、確認用の版は dev/harness が用意する。 */
export interface KinkoHost {
  mobile: boolean;
  /** 短い知らせ */
  notice(message: string): void;
  /** 値をコピーし、一定時間後とロック時に消す。戻り値は消すまでの秒数（0 は自動で消さない） */
  copySecret(text: string): Promise<number>;
  /** 平文のまま端末へ書き出す。呼ぶ前の確認は画面側で行う。 */
  exportFile(name: string, mime: string, data: Uint8Array): Promise<void>;
  /** 外部リンクを開く。http / https / mailto だけ渡すこと。 */
  openExternal(url: string): void;
  /** pdf.js の本体（pdfjsLib）を返す */
  loadPdfJs(): Promise<unknown>;
  /** Obsidian のアイコン（lucide 名）を要素に入れる */
  setIcon(el: HTMLElement, icon: string): void;
}

/** src/ui/index.ts が公開する関数の型 */
export interface KinkoUi {
  /** 未保存の編集を保存する。ロックの直前に呼ばれる。 */
  flush(): Promise<void>;
  /** true で中身を即座に覆う（アプリが背面へ回った時）。同期的に終わること。 */
  cover(on: boolean): void;
  /** 特定の項目を開く */
  open(id: Id): void;
  destroy(): void;
}
export type MountKinko = (root: HTMLElement, service: KinkoService, host: KinkoHost) => KinkoUi;
