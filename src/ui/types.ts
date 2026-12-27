import type { BlobHandle, ErrorCode, ItemInfo } from '../core/api.ts';

export type SortMode = 'name-asc' | 'name-desc' | 'modified-desc' | 'modified-asc';

export type MainPanelMode =
  | { kind: 'empty' }
  | { kind: 'item'; itemId: string }
  | { kind: 'merge'; itemId: string }
  | { kind: 'history'; itemId: string }
  | { kind: 'settings' };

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

export function clearEl(node: HTMLElement): void {
  // 既存の canvas があれば同期的にサイズを 0 にして内容バッファを破棄する
  const canvases = node.querySelectorAll('canvas');
  for (let i = 0; i < canvases.length; i++) {
    const c = canvases[i];
    if (c) {
      const ctx = c.getContext('2d');
      if (ctx) {
        ctx.clearRect(0, 0, c.width, c.height);
      }
      c.width = 0;
      c.height = 0;
    }
  }
  // 入力欄・テキストエリアの値を消去
  const inputs = node.querySelectorAll('input, textarea');
  for (let i = 0; i < inputs.length; i++) {
    const inp = inputs[i];
    if (inp instanceof HTMLInputElement || inp instanceof HTMLTextAreaElement) {
      inp.value = '';
    }
  }
  // メディア要素の再生停止とソース解除
  const media = node.querySelectorAll('audio, video');
  for (let i = 0; i < media.length; i++) {
    const m = media[i];
    if (m instanceof HTMLMediaElement) {
      try {
        m.pause();
      } catch {
        // 無視
      }
      m.removeAttribute('src');
      try {
        m.load();
      } catch {
        // 無視
      }
    }
  }
  const imgs = node.querySelectorAll('img');
  for (let i = 0; i < imgs.length; i++) {
    const img = imgs[i];
    if (img) {
      img.removeAttribute('src');
    }
  }
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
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

export interface PasswordStrength {
  level: 0 | 1 | 2 | 4;
  label: string;
  hint: string;
  length: number;
  acceptable: boolean;
}

export function evaluatePasswordStrength(pw: string): PasswordStrength {
  const length = Array.from(pw).length;
  if (length === 0) {
    return {
      level: 0,
      label: '未入力',
      hint: '12 文字以上が必要です。無作為に選んだ単語を 6 つ以上並べると覚えやすく強力です。',
      length: 0,
      acceptable: false,
    };
  }
  if (length < 12) {
    return {
      level: 1,
      label: '短すぎます（使えません）',
      hint: '12 文字以上が必要です。無作為に選んだ単語を 6 つ以上並べてください。',
      length,
      acceptable: false,
    };
  }
  if (length < 20) {
    return {
      level: 2,
      label: '使えますが、もう少し長くしてください',
      hint: '20 文字以上が目安です。無作為に選んだ単語を 6 つ以上並べると安心です。',
      length,
      acceptable: true,
    };
  }
  return {
    level: 4,
    label: '長さは十分です（無作為に選んだ単語の場合）',
    hint: '無作為に選んだ単語を 6 つ以上並べたものであれば十分な長さです。',
    length,
    acceptable: true,
  };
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
