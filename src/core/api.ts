// 画面（src/ui）と中核（src/core）の境界。画面はこのファイルの型だけに依存する。

import type { FindTarget } from './page-find.ts';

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
    | 'vault-missing' // 開いている間に、金庫のファイルが丸ごと無くなった
    | 'old-epoch-changes' // 前の世代に、取り込んでいない版がある
    | 'old-epoch-blind' // 前の世代に、取り込んでいない版があるかを確かめられない物がある
    | 'old-epoch-present' // 前の世代がまだ残っている
    | 'two-passwords' // 2 台で別々にパスワードを変え、両方が使える
    | 'damaged-key' // 鍵ファイルの控えが壊れている
    | 'not-remembered' // 端末の記録を残せない
    | 'unknown-epoch'; // 前の世代と確かめられない世代がある（鍵が未着の新しい世代かもしれない）
  message: string;
  count: number;
}

export type VaultEvent =
  | { type: 'phase'; phase: VaultPhase }
  | { type: 'items' }
  | { type: 'warnings' }
  /** 解除した時に、退避してあった書きかけを保存した */
  | { type: 'drafts'; saved: number; left: number }
  | { type: 'progress'; label: string; done: number; total: number | null; /** 利用者が始めた処理か */ byUser?: boolean };

/** 退避する書きかけの、保存先。まだ 1 度も保存していないノートは、名前と場所 */
export type DraftTarget = { id: Id; baseRevId: Id } | { name: string; parentId: Id | null };

export interface SearchHit {
  itemId: Id;
  /** 入っているフォルダー。例: 証明書/契約。最上位なら空 */
  path: string;
  /** 本文に一致した行の抜粋。名前やフォルダーだけに一致したら null。秘密欄の値は伏せてある */
  excerpt: string | null;
  /** 飛び飛びの一致や、打ち間違いを補った一致 */
  fuzzy: boolean;
  /** 画面に出す文（名前・場所・抜粋）の、当たった所。強調に使う */
  marks(text: string): Range[];
}
/** 文の中の [始まり, 終わり) */
export type Range = [number, number];
export interface TagInfo {
  name: string;
  ids: Id[];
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
  /** この端末で前に開いた金庫のファイルが、見当たらない（phase が absent の時だけ） */
  missing(): boolean;
  /** 保存できない書きかけを、暗号化してこの端末に退避する。次に解除した時に、自動で保存する */
  stash(to: DraftTarget, data: Uint8Array): Promise<void>;
  /** 同期的に終わる。鍵・一覧・Blob URL を捨て、phase イベントを同期的に送る。 */
  lock(): void;

  /** 削除済みを除く全項目。並び順は保証しない。 */
  items(): ItemInfo[];
  item(id: Id): ItemInfo | null;
  /** 削除済みで、まだ復元できる項目 */
  trash(): ItemInfo[];
  /** ごみ箱へ移した時刻。生きている物と、まだ届いていないだけかもしれない物は null */
  removedAt(id: Id): number | null;
  /** この端末だけに残す覚え書き。いまの世代の鍵で暗号化する。null は消す。残せなければ失敗にする */
  keep(text: string | null): Promise<void>;
  /** 覚え書き。無いか、読めなければ null */
  kept(): Promise<string | null>;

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
  /** 2 つの版の内容が同じか。違いが、名前や場所だけの時に true */
  sameContent(id: Id, a: Id, b: Id): boolean;
  proposeMerge(id: Id): Promise<MergeProposal>;
  /** 分岐を 1 つにする。keep: その版を採用 / text: 書き直した本文 / both: もう片方を別の項目として残す */
  resolve(
    id: Id,
    how: { keep: Id } | { text: string } | { both: true },
    /** 利用者に見せた版の revId。これだけを置き換え、ほかの先端は分岐のまま残す */
    shown: Id[],
  ): Promise<void>;

  /**
   * 名前・フォルダー・本文から、近い順に探す。書き方の揺れ・読みがな・話し言葉・打ち間違いを補う（決まりは search.ts の先頭）。
   * 索引はメモリにだけ作り、lock() で捨てる。本文を読み終わるまでは、途中の結果と残りの件数を onPartial へ渡す。
   */
  search(query: string, signal?: AbortSignal, onPartial?: (hits: SearchHit[], left: number) => void): Promise<SearchHit[]>;
  /** 本文に書いた #タグ。まだ読んでいない本文を読んでから返す */
  tags(signal?: AbortSignal): Promise<TagInfo[]>;
  /** 同期で届いた変更を読み直す */
  refresh(): Promise<void>;

  changePassword(current: string, next: string): Promise<void>;
  /** 主鍵を作り直し、全項目を暗号化し直す */
  reencryptAll(current: string, next: string): Promise<void>;
  /** 前の世代にだけある変更。取り込む前に、利用者へ見せる */
  oldChanges(): Promise<{ name: string; kind: ItemInfo['kind']; deleted: boolean; modifiedAt: number; exists: boolean }[]>;
  /** それを取り込む。本物とは限らないので、今ある項目は置き換えず、分岐にする。戻り値は取り込んだ件数 */
  importOldEpoch(): Promise<number>;
  /** 新しい世代の鍵ファイルを、偽物として無視し、今の世代に書けるようにする */
  ignoreNewer(): Promise<void>;
  /** 「前より古い・消えている」の警告を、承知のうえで消す */
  dismissRollback(): void;
  /** 前の世代と確かめられた物だけを消す。取り込んでいない変更がある時は、discard を渡さない限り消さない */
  removeOldEpochs(opts?: { discard?: boolean }): Promise<void>;
}

/** 操作の一覧の 1 行。'line' は区切り線、heading は下に続くまとまりの見出し */
export type MenuEntry =
  | 'line'
  | { heading: string }
  | { title: string; icon: string; tone?: 'warn' | 'danger'; checked?: boolean; disabled?: boolean; /** 開いている画面の「…」で、同じ操作を見分ける名前 */ key?: string; run?(): void };

/** コピーした値のゆくえ。cleared: 消した / changed: 別の物がコピーされたので触れていない / failed: 消せなかった */
export type CopyEnd = 'cleared' | 'changed' | 'failed';

/** 本文の編集欄。Obsidian の部品（src/obsidian-editor.ts）か、自前の物（src/ui/own-editor.ts） */
export interface NoteEditor {
  /** 本文の上の、本文と一緒に送られる所。題と保存の状態を置く */
  slot: HTMLElement;
  getText(): string;
  /** 本文を差し替える。onChange は呼ばない。own は、利用者が閲覧の画面で変えた物。別の端末の版は「元に戻す」に入れない */
  setText(text: string, own?: boolean): void;
  focus(): void;
  /** 閲覧に切り替えて隠れた時と、ページ内検索を開いた時。編集の命令が本文に効かないようにし、置き換えの欄を閉じる */
  rest(): void;
  /** 書いている行を、見える所へ送る */
  reveal(): void;
  /** atEnd は、カーソルの所でなく本文の末尾へ入れる */
  insertSecret(atEnd?: boolean): void;
  /** 書いている位置 */
  cursor(): number;
  /** 本文の一部を書き換え、そこを見える所へ送る。元に戻せる */
  put(edit: { from: number; to: number; insert: string }): void;
  /** ページ内検索で探す場所 */
  find: FindTarget;
  destroy(): void;
}
export interface EditorOptions {
  text: string;
  markdown: boolean;
  /** ```secret の中身を伏せたカード。edit は、その欄を書き換えられる形に開く */
  secretCard(raw: string, edit: () => void): { el: HTMLElement; destroy(): void };
  /** 伏せた欄をまたいで写した。covered: 値は伏せて写した / all: 続けてもう一度コピーしたので、値も入っている / cut: 切り取ったので、値も入っている / kept: 置き換えたが、伏せた欄の中はそのまま */
  onTakeSecret(how: 'covered' | 'all' | 'cut' | 'kept', text: string): void;
  onChange(): void;
  onSave(): void;
  onToggleMode(): void;
  /** ページ内検索を開く。step があれば、次（1）か前（-1）の当たりへ進む */
  onFind(step?: 1 | -1): void;
  /** 置き換えの欄を開く。ページ内検索の帯と 2 つ並べない */
  onReplace(): void;
  /** こちらで差し替えた時も含めて、本文が変わった */
  onText(): void;
  /** [[名前]] と埋め込みを開く */
  openLink(target: string): void;
  openTag(tag: string): void;
  /** 埋め込みの中身を el に描き、片付ける関数を返す。金庫に無ければ null */
  embed(target: string): { name: string; render(el: HTMLElement): () => void } | null;
  /** [[ の候補に出す名前 */
  linkNames(): string[];
  /** 貼り付け・ドロップされたファイルを金庫へ入れ、埋め込みに使う名前を返す */
  importFiles(files: File[]): Promise<string[]>;
}

/** 画面が外の世界に頼む物。Obsidian 版は src/main.ts、確認用の版は dev/harness が用意する。 */
export interface KinkoHost {
  mobile: boolean;
  /** 設定の値。画面の説明に使う。openIn は、ノートを開いた時の形（Obsidian の設定に合わせる） */
  settings(): { idleMinutes: number; hideSeconds: number; retentionDays: number; openIn: 'read' | 'edit' };
  /** 短い知らせ。項目の名前や中身を入れないこと */
  notice(message: string): void;
  /** 普段のフォルダーに置いた、入口のファイル。無い版では使わない */
  entries?: { count(ids: Set<Id>): Promise<number>; /** ごみ箱へ移した物の入口を片付ける */ removed(ids: Set<Id>): void };
  /** 利用者が始めた長い処理が進んだ。途中で自動ロックしないようにする */
  active?(): void;
  /** 値をコピーする。seconds は自動で消すまでの秒数（0 は自動で消さない）、end は消した結果 */
  copySecret(text: string): Promise<{ seconds: number; end: Promise<CopyEnd> }>;
  /** 平文のまま端末へ書き出す。呼ぶ前の確認は画面側で行う。利用者が共有の画面でやめたら false */
  exportFile(name: string, mime: string, data: Uint8Array): Promise<boolean>;
  /** 外部リンクを開く。http / https / mailto だけ渡すこと。 */
  openExternal(url: string): void;
  /** pdf.js の本体（pdfjsLib）を返す */
  loadPdfJs(): Promise<unknown>;
  /** Obsidian のアイコン（lucide 名）を要素に入れる */
  setIcon(el: HTMLElement, icon: string): void;
  /** 操作の一覧を出す。スマホは下から、PC は押した所に出る */
  menu(at: MouseEvent | HTMLElement, entries: MenuEntry[]): void;
  /** 打って絞り込む選択。選ばずに閉じたら undefined */
  pick<T>(placeholder: string, options: { label: string; icon: string; value: T }[]): Promise<T | undefined>;
  /** 小さな窓を出す。× や外側を押して閉じた時も、close を呼んだ時も、onClose を 1 度だけ呼ぶ */
  sheet(options: { title: string; onClose(): void }): { body: HTMLElement; close(): void };
  /** menu・pick・sheet を、同期的に閉じる。ロックした時と、背面へ回った時に呼ぶ */
  closePopups(): void;
  /** 開いている画面の全部の書きかけを保存する。保存できなければ投げる */
  saveAll?(): Promise<void>;
  /** 画面の上のヘッダーに、ロックのボタンを出す（null で消す）。ヘッダーが無い時は false を返すので、画面側で出す */
  showLock(onLock: (() => void) | null): boolean;
  /** Obsidian の編集欄を作る。使えない版では null。画面側は自前の編集欄に切り替える */
  createEditor(parent: HTMLElement, options: EditorOptions): NoteEditor | null;
}

/** コマンドパレットやホットキーから呼ぶ操作 */
export type UiCommand = 'new-note' | 'add-photo' | 'search' | 'find' | 'toggle-mode' | 'insert-secret' | 'make-password' | 'save' | 'trash' | 'settings';

/** src/ui/index.ts が公開する関数の型 */
export interface KinkoUi {
  /**
   * 未保存の編集を保存する。ロックの直前に呼ばれる。
   * orStash を付けると、保存できない時は暗号化して端末に退避する（自動ロック用。必ずロックできるように）。
   */
  flush(orStash?: boolean): Promise<void>;
  /** true で中身を即座に覆う（アプリが背面へ回った時）。同期的に終わること。 */
  cover(on: boolean): void;
  /** 特定の項目を開く */
  open(id: Id): void;
  /** タグの付いた項目を並べる（一覧のある画面だけ） */
  findTag?(tag: string): void;
  /** いまの画面で使える操作 */
  commands(): Partial<Record<UiCommand, () => void>>;
  destroy(): void;
}
export type MountKinko = (root: HTMLElement, service: KinkoService, host: KinkoHost) => KinkoUi;
