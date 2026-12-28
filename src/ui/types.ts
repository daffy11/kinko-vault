import type { BlobHandle, ErrorCode, ItemInfo, KinkoHost, KinkoService } from '../core/api.ts';

export type SortMode = 'name-asc' | 'name-desc' | 'modified-desc' | 'modified-asc';

export interface BlobTracker {
  track(handle: BlobHandle): BlobHandle;
  release(handle: BlobHandle): void;
  releaseAll(): void;
}

export function createBlobTracker(): BlobTracker {
  const handles = new Set<BlobHandle>();
  return {
    track(handle: BlobHandle): BlobHandle {
      handles.add(handle);
      return handle;
    },
    release(handle: BlobHandle): void {
      if (handles.delete(handle)) {
        try {
          handle.release();
        } catch {
          // 既に解放済みの場合は無視
        }
      }
    },
    releaseAll(): void {
      for (const h of handles) {
        try {
          h.release();
        } catch {
          // 既に解放済みの場合は無視
        }
      }
      handles.clear();
    },
  };
}

export interface KinkoLikeError {
  code?: ErrorCode;
  message?: string;
}

export function getErrorCode(err: unknown): ErrorCode | null {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as KinkoLikeError).code;
    if (typeof code === 'string') {
      return code as ErrorCode;
    }
  }
  return null;
}

export function getErrorMessage(err: unknown, fallback = '処理に失敗しました。'): string {
  if (err instanceof Error && err.message) {
    return err.message;
  }
  if (typeof err === 'object' && err !== null && 'message' in err) {
    const msg = (err as KinkoLikeError).message;
    if (typeof msg === 'string' && msg.length > 0) {
      return msg;
    }
  }
  return fallback;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

/** 中身を捨てる。canvas・入力欄・再生中の物は、要素が残っていても中身が読めないようにしてから外す */
export function clearEl(node: HTMLElement): void {
  for (const c of node.querySelectorAll('canvas')) c.width = c.height = 0;
  for (const input of node.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')) input.value = '';
  for (const m of node.querySelectorAll<HTMLMediaElement>('audio, video')) {
    m.pause();
    m.removeAttribute('src');
    m.load();
  }
  for (const img of node.querySelectorAll('img')) img.removeAttribute('src');
  node.replaceChildren();
}

/** clearEl に加えて、外した後も参照が残りうる要素から、名前や本文の文字を消す。ロックと終了の時に使う */
export function wipeEl(node: HTMLElement): void {
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  while (walker.nextNode()) {
    const n = walker.currentNode;
    // iPhone のサイドバーは別の画面にあり、そこの部品は instanceof では見分けられない
    if (n.nodeType === Node.TEXT_NODE) (n as Text).data = '';
    else if (n.nodeType === Node.ELEMENT_NODE) for (const a of [...(n as Element).attributes]) (n as Element).removeAttribute(a.name);
  }
  clearEl(node);
}

/**
 * CodeMirror が控えている「いま入力した文字」を消す。閉じた編集欄は、外の物に握られて残ることがある
 * （例: 開いたままの、ファイルを選ぶ窓）。公開の型には無いので、無くても動くようにする。
 */
export function forgetTyping(view: object): void {
  const input = (view as { inputState?: { insertingText?: string } }).inputState;
  if (input) input.insertingText = '';
}

/** アイコンだけのボタン。clickable-icon を付けると、Obsidian とテーマの見た目に合う */
export function iconButton(host: KinkoHost, icon: string, label: string, onClick?: (ev: MouseEvent) => void): HTMLButtonElement {
  const btn = el('button', 'kinko-icon-btn clickable-icon');
  btn.type = 'button';
  setIconButton(host, btn, icon, label);
  if (onClick) btn.addEventListener('click', onClick);
  return btn;
}
export function setIconButton(host: KinkoHost, btn: HTMLButtonElement, icon: string, label: string): void {
  btn.replaceChildren();
  host.setIcon(btn, icon);
  btn.setAttribute('aria-label', label);
}
export function textButton(label: string, onClick: () => void, cls = ''): HTMLButtonElement {
  const btn = el('button', `kinko-btn ${cls}`.trim(), label);
  btn.type = 'button';
  btn.addEventListener('click', onClick);
  return btn;
}
export function icon(host: KinkoHost, name: string, cls = ''): HTMLElement {
  const span = el('span', `kinko-ico ${cls}`.trim());
  host.setIcon(span, name);
  return span;
}

/** 押す・長押し・右クリックを付ける。area は指で押す所、row は右クリックを受ける行 */
export function pressable(area: HTMLElement, row: HTMLElement, open: (ev: MouseEvent) => void, menu: (at: MouseEvent | HTMLElement) => void): void {
  let press: number | null = null;
  let held = false;
  let from = [0, 0];
  const cancel = (): void => {
    if (press !== null) window.clearTimeout(press);
    press = null;
  };
  area.addEventListener('pointerdown', (e) => {
    held = false;
    if (e.pointerType === 'mouse') return;
    from = [e.clientX, e.clientY];
    cancel();
    press = window.setTimeout(() => {
      press = null;
      held = true;
      menu(row);
    }, 480);
  });
  area.addEventListener('pointermove', (e) => {
    if (press !== null && Math.hypot(e.clientX - from[0]!, e.clientY - from[1]!) > 8) cancel();
  });
  for (const type of ['pointerup', 'pointercancel', 'pointerleave'] as const) area.addEventListener(type, cancel);
  // 長押しでメニューを出した後に、指を離した分を「押した」と数えない
  area.addEventListener('touchend', (e) => held && e.preventDefault());
  area.addEventListener('click', (e) => {
    if (!held) open(e);
    held = false;
  });
  row.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    cancel();
    if (!held) menu(e);
  });
}

/** 項目の入っているフォルダー。例: 証明書 › 契約。最上位なら空 */
export function folderPath(service: KinkoService, item: ItemInfo): string {
  const names: string[] = [];
  for (let p = item.parentId, n = 0; p && n < 64; n++) {
    const f = service.item(p);
    if (!f) break;
    names.unshift(f.name);
    p = f.parentId;
  }
  return names.join(' › ');
}

/** 行の右端に出す印。拡張子・分岐・迷子・同期待ち */
export function badges(service: KinkoService, item: ItemInfo): HTMLElement[] {
  const out: HTMLElement[] = [];
  const ext = extensionTag(item);
  if (ext) out.push(el('span', 'kinko-ext', ext));
  if (item.conflict) out.push(el('span', 'kinko-badge kinko-badge-warn', '分岐'));
  if (item.orphan) out.push(el('span', 'kinko-badge', '迷子'));
  if (item.kind === 'file' && service.revisions(item.id).find((r) => r.revId === item.revId)?.available === false) out.push(el('span', 'kinko-badge', '同期待ち'));
  return out;
}

/** 詳細側の画面に共通の、1 段の上部バー */
export interface DetailBar {
  root: HTMLElement;
  title: HTMLElement;
  /** 名前の下の、高さの決まった欄。保存の状態などを、同じ場所に出し続ける */
  status: HTMLElement;
  right: HTMLElement;
}
/** onBack が無ければ、戻るボタンを出さない（普通のタブで開いている時） */
export function detailBar(host: KinkoHost, title: string, onBack: (() => void) | null): DetailBar {
  const root = el('header', 'kinko-bar');
  const wrap = el('div', 'kinko-bar-titles');
  const titleEl = el('div', 'kinko-bar-title', title);
  const status = el('div', 'kinko-bar-status');
  wrap.append(titleEl, status);
  const right = el('div', 'kinko-bar-right');
  if (onBack) {
    const back = iconButton(host, 'arrow-left', '戻る', onBack);
    back.classList.add('kinko-back');
    root.append(back);
  }
  root.append(wrap, right);
  return { root, title: titleEl, status, right };
}

/** 一覧・見出しに出す名前。.md は省く（Obsidian と同じ） */
export const displayName = (item: { name: string; kind: string }): string =>
  item.kind === 'file' ? item.name.replace(/\.(md|markdown)$/i, '') || item.name : item.name;

/** .md 以外の拡張子。例: PNG */
export function extensionTag(item: ItemInfo): string {
  const m = item.kind === 'file' && !isMarkdownItem(item) ? /\.([a-z0-9]{1,5})$/i.exec(item.name) : null;
  return m ? m[1]!.toUpperCase() : '';
}
/** 拡張子を印（extensionTag）で出す所の名前 */
export const shortName = (item: ItemInfo): string => (extensionTag(item) ? item.name.slice(0, item.name.lastIndexOf('.')) : displayName(item));

export function formatAgo(ms: number, now = Date.now()): string {
  const min = Math.floor((now - ms) / 60_000);
  if (min < 1) return 'たった今';
  if (min < 60) return `${min} 分前`;
  if (min < 60 * 24) return `${Math.floor(min / 60)} 時間前`;
  if (min < 60 * 24 * 7) return `${Math.floor(min / 60 / 24)} 日前`;
  return formatDateTime(ms).slice(0, 10);
}

/** 自動でロックするまでの目安。例: 操作しないと 5 分、画面を離れると 60 秒でロック */
export function lockNote(host: KinkoHost): string {
  const s = host.settings();
  return `操作しないと ${s.idleMinutes} 分、画面を離れると${s.hideSeconds ? ` ${s.hideSeconds} 秒` : 'すぐ'}でロック`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}

export function formatDateTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '不明';
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${y}/${m}/${day} ${hh}:${mm}`;
}

export function isMarkdownItem(item: ItemInfo): boolean {
  if (item.kind !== 'file') return false;
  const mime = (item.mime ?? '').toLowerCase();
  if (mime === 'text/markdown' || mime === 'text/x-markdown') return true;
  const lower = item.name.toLowerCase();
  return lower.endsWith('.md') || lower.endsWith('.markdown');
}

export function isTextItem(item: ItemInfo): boolean {
  if (item.kind !== 'file') return false;
  if (isMarkdownItem(item)) return true;
  const mime = (item.mime ?? '').toLowerCase();
  if (mime.startsWith('text/')) return true;
  if (mime === 'application/json' || mime === 'application/xml') return true;
  const lower = item.name.toLowerCase();
  return (
    lower.endsWith('.txt') ||
    lower.endsWith('.json') ||
    lower.endsWith('.csv') ||
    lower.endsWith('.yaml') ||
    lower.endsWith('.yml') ||
    lower.endsWith('.toml') ||
    lower.endsWith('.ini')
  );
}

export function isImageMime(mime: string | null, name: string): boolean {
  const m = (mime ?? '').toLowerCase();
  if (m.startsWith('image/')) return true;
  const lower = name.toLowerCase();
  return /\.(png|jpe?g|gif|webp|avif|bmp|svg|ico|heic|heif)$/.test(lower);
}

export function isPdfMime(mime: string | null, name: string): boolean {
  const m = (mime ?? '').toLowerCase();
  if (m === 'application/pdf') return true;
  return name.toLowerCase().endsWith('.pdf');
}

export function isAudioMime(mime: string | null, name: string): boolean {
  const m = (mime ?? '').toLowerCase();
  if (m.startsWith('audio/')) return true;
  return /\.(mp3|m4a|wav|ogg|flac|aac|opus|webm)$/.test(name.toLowerCase()) && !m.startsWith('video/');
}

export function isVideoMime(mime: string | null, name: string): boolean {
  const m = (mime ?? '').toLowerCase();
  if (m.startsWith('video/')) return true;
  return /\.(mp4|mov|m4v|mkv|ogv)$/.test(name.toLowerCase());
}

export function safeDecodeURIComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function normalizeLookupName(name: string): string {
  return name.normalize('NFC').trim().toLowerCase();
}

export function resolveVaultItemByName(items: ItemInfo[], rawTarget: string): ItemInfo | null {
  const cleaned = rawTarget.split('#')[0]?.trim() ?? '';
  if (!cleaned) return null;
  const targetNorm = normalizeLookupName(cleaned);
  const targetWithMd = targetNorm.endsWith('.md') ? targetNorm : `${targetNorm}.md`;

  // 1. そのままの名前で完全一致
  for (const item of items) {
    if (item.kind !== 'file') continue;
    const itemNorm = normalizeLookupName(item.name);
    if (itemNorm === targetNorm) return item;
  }
  // 2. .md を補って一致
  for (const item of items) {
    if (item.kind !== 'file') continue;
    const itemNorm = normalizeLookupName(item.name);
    if (itemNorm === targetWithMd) return item;
  }
  // 3. パス末尾のファイル名で一致
  const slashIdx = targetNorm.lastIndexOf('/');
  if (slashIdx >= 0) {
    const base = targetNorm.slice(slashIdx + 1);
    const baseMd = base.endsWith('.md') ? base : `${base}.md`;
    for (const item of items) {
      if (item.kind !== 'file') continue;
      const itemNorm = normalizeLookupName(item.name);
      if (itemNorm === base || itemNorm === baseMd) return item;
    }
  }
  return null;
}

export function isAllowedExternalUrl(url: string): boolean {
  const trimmed = url.trim();
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:';
  } catch {
    return false;
  }
}

export function isExternalLikeHref(raw: string): boolean {
  const trimmed = raw.trim().toLowerCase();
  return (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('data:') ||
    trimmed.startsWith('file:') ||
    trimmed.startsWith('javascript:')
  );
}
