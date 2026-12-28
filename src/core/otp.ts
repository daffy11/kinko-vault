// 2 段階認証の番号（TOTP、RFC 6238）。種は端末の外へ出さない。
import type { Bytes } from './crypto.ts';

export interface Otp {
  key: Bytes;
  hash: 'SHA-1' | 'SHA-256' | 'SHA-512';
  digits: number;
  /** 番号が変わる間隔（秒） */
  period: number;
}

/** 空白と - を除いた base32。読めなければ null */
function base32(text: string): Bytes | null {
  const clean = text.replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase();
  if (!/^[A-Z2-7]{8,}$/.test(clean)) return null;
  const out = new Uint8Array(Math.floor((clean.length * 5) / 8));
  let bits = 0;
  let held = 0;
  let n = 0;
  for (const c of clean) {
    held = ((held << 5) | 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c)) & 0xfff;
    bits += 5;
    if (bits >= 8) out[n++] = (held >> (bits -= 8)) & 255;
  }
  return out;
}

const LABEL = /(?:^|[^a-z])(?:2\s*fa|t?otp|mfa)(?![a-z])|authenticator|ワンタイム|認証(?:コード|アプリ)|[2二]\s*(?:段階|要素)|多要素/i;
/** 復旧コードは、字の並びが種と似ていても、そのまま見せる */
const SPARE = /復旧|回復|復元|リカバリ|バックアップ|予備|緊急|recover|backup|emergency/i;
/** 秘密の値の 1 行が、2 段階認証の種か。otpauth:// の物と、項目名がそれらしい base32 だけ */
export function parseOtp(label: string, value: string): Otp | null {
  const text = value.normalize('NFKC').trim();
  if (!/^otpauth:/i.test(text)) {
    const name = label.normalize('NFKC');
    const key = LABEL.test(name) && !SPARE.test(name) && text.replace(/[\s=-]/g, '').length >= 16 ? base32(text) : null;
    return key && { key, hash: 'SHA-1', digits: 6, period: 30 };
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  // ブラウザーによって、totp が host に入る物と pathname に入る物がある
  if (!/^otpauth:\/\/totp(?:\/|\?|$)/i.test(text)) return null;
  const get = (k: string): string | null => url.searchParams.get(k);
  const key = base32(get('secret') ?? '');
  const hash = ({ SHA1: 'SHA-1', SHA256: 'SHA-256', SHA512: 'SHA-512' } as const)[(get('algorithm') ?? 'SHA1').toUpperCase().replace('-', '')];
  const digits = Number(get('digits') ?? 6);
  const period = Number(get('period') ?? 30);
  if (!key || !hash || ![6, 7, 8].includes(digits) || !Number.isInteger(period) || period < 5 || period > 300) return null;
  return { key, hash, digits, period };
}

/** その時刻の番号 */
export async function otpCode({ key, hash, digits, period }: Otp, now: number): Promise<string> {
  const counter = new Uint8Array(8);
  new DataView(counter.buffer).setBigUint64(0, BigInt(Math.floor(now / 1000 / period)));
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', k, counter));
  const at = mac[mac.length - 1]! & 15;
  const n = (((mac[at]! & 127) << 24) | (mac[at + 1]! << 16) | (mac[at + 2]! << 8) | mac[at + 3]!) >>> 0;
  return String(n % 10 ** digits).padStart(digits, '0');
}
/** 次の番号に変わるまでの秒数 */
export const otpLeft = ({ period }: Otp, now: number): number => period - (Math.floor(now / 1000) % period);
