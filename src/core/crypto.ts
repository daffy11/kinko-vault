// 形式仕様 1 の暗号と入れ物。仕様の正本は FORMAT.md。
import type { ErrorCode } from './api.ts';

export class KinkoError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = 'KinkoError';
    this.code = code;
  }
}

export type Bytes = Uint8Array<ArrayBuffer>;

export interface KdfParams {
  v: 19;
  m_kib: number;
  t: number;
  p: 1;
}
/** パスワードのバイト列から 32 バイトを導く。渡した password は呼び出し側が消す。 */
export type Kdf = (password: Bytes, salt: Bytes, params: KdfParams) => Promise<Bytes>;

export const DEFAULT_KDF: KdfParams = { v: 19, m_kib: 65536, t: 3, p: 1 };
export const MAX_SEGMENT = 8 * 1024 * 1024;

const FORMAT_VERSION = 1;
const SUITE_ID = 1;
const MAGIC = [0x4b, 0x4e, 0x4b, 0x4f, 0x01]; // KNKO と、入れ物の版
const MAX_HEADER = 65536;
const NONCE = 12;
const WRAPPED = 48; // 32 バイトの鍵 + タグ
const MAC = 32;

const utf8 = new TextEncoder();
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export const encodeText = (s: string): Bytes => utf8.encode(s) as Bytes;
export const decodeText = (b: Uint8Array): string => strictUtf8.decode(b);

export function randomBytes(n: number): Bytes {
  return crypto.getRandomValues(new Uint8Array(n));
}
export function toHex(b: Uint8Array): string {
  let s = '';
  for (const x of b) s += x.toString(16).padStart(2, '0');
  return s;
}
export function fromHex(s: string): Bytes {
  if (s.length % 2 || /[^0-9a-f]/.test(s)) throw new KinkoError('corrupt', '16進の値が壊れています。');
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}
export const newId = (): string => toHex(randomBytes(16));
export const isId = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v);

export function concat(...parts: Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
export async function sha256Hex(data: Uint8Array): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', data as Bytes)));
}

// ---- 入れ物 ----

export interface BaseHeader {
  format_version: 1;
  suite_id: 1;
  type: 'key' | 'meta' | 'data' | 'link';
  vault_id: string;
  epoch_id: string;
}
export interface KeyHeader extends BaseHeader {
  type: 'key';
  key_id: string;
  epoch_no: number;
  kdf: 'argon2id';
  kdf_params: KdfParams;
  salt: string;
  created_at: number;
  supersedes: string[];
}
export interface MetaHeader extends BaseHeader {
  type: 'meta';
  rev_id: string;
}
export interface DataHeader extends BaseHeader {
  type: 'data';
  object_id: string;
}
export interface LinkHeader extends BaseHeader {
  type: 'link';
}
interface HeaderOf {
  key: KeyHeader;
  meta: MetaHeader;
  data: DataHeader;
  link: LinkHeader;
}
export type AnyHeader = HeaderOf[keyof HeaderOf];

export interface Parsed<H extends AnyHeader = AnyHeader> {
  header: H;
  aad: Bytes;
  body: Bytes;
}

const bad = (why: string): KinkoError => new KinkoError('corrupt', `ファイルが壊れています（${why}）。`);
const tooNew = (): KinkoError => new KinkoError('unsupported', 'この版の Kinko では読めない、新しい形式のファイルです。プラグインを更新してください。');

function encodeHeader(header: AnyHeader): Bytes {
  const json = encodeText(JSON.stringify(header));
  if (json.length > MAX_HEADER) throw new KinkoError('invalid', 'ヘッダーが大きすぎます。');
  const len = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0, json.length);
  return concat(new Uint8Array(MAGIC), len, json);
}

const isCount = (v: unknown, min: number): v is number => Number.isSafeInteger(v) && (v as number) >= min;

function checkKeyHeader(h: Record<string, unknown>): void {
  const p = h.kdf_params as Record<string, unknown> | null;
  if (!isId(h.key_id) || !isId(h.salt) || !isCount(h.epoch_no, 1) || !isCount(h.created_at, 0)) throw bad('鍵のヘッダー');
  if (!Array.isArray(h.supersedes) || !h.supersedes.every(isId)) throw bad('鍵のヘッダー');
  if (h.kdf !== 'argon2id' || !p || typeof p !== 'object') throw new KinkoError('unsupported', '知らない鍵導出方式です。');
  if (p.v !== 19 || p.p !== 1 || !isCount(p.m_kib, 19456) || p.m_kib > 1048576 || !isCount(p.t, 1) || p.t > 16)
    throw new KinkoError('unsupported', '鍵導出の設定値が、許される範囲の外です。');
}

/** 復号はせず、形と版だけを調べる。 */
export function parseContainer(raw: Uint8Array): Parsed {
  if (raw.length < 10 || MAGIC.slice(0, 4).some((b, i) => raw[i] !== b)) throw bad('印が違う');
  if (raw[4] !== MAGIC[4]) throw tooNew();
  const len = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(5);
  if (len < 1 || len > MAX_HEADER || raw.length < 9 + len) throw bad('ヘッダーの長さ');
  const aad = raw.slice(0, 9 + len) as Bytes;
  let h: Record<string, unknown>;
  try {
    h = JSON.parse(decodeText(aad.subarray(9))) as Record<string, unknown>;
  } catch {
    throw bad('ヘッダー');
  }
  if (!h || typeof h !== 'object' || Array.isArray(h)) throw bad('ヘッダー');
  if (h.format_version !== FORMAT_VERSION || h.suite_id !== SUITE_ID) throw tooNew();
  if (!isId(h.vault_id) || !isId(h.epoch_id)) throw bad('ID');
  switch (h.type) {
    case 'key':
      checkKeyHeader(h);
      break;
    case 'meta':
      if (!isId(h.rev_id)) throw bad('ID');
      break;
    case 'data':
      if (!isId(h.object_id)) throw bad('ID');
      break;
    case 'link':
      break;
    default:
      throw new KinkoError('unsupported', '知らない種類のファイルです。');
  }
  return { header: h as unknown as AnyHeader, aad, body: raw.slice(9 + len) as Bytes };
}

export function parseAs<T extends keyof HeaderOf>(raw: Uint8Array, type: T): Parsed<HeaderOf[T]> {
  const p = parseContainer(raw);
  if (p.header.type !== type) throw bad('種類が違う');
  return p as Parsed<HeaderOf[T]>;
}

// ---- 鍵 ----

async function hkdfBase(raw: Bytes): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
}
const hkdf = (salt: string, info: string): HkdfParams => ({
  name: 'HKDF',
  hash: 'SHA-256',
  salt: fromHex(salt),
  info: encodeText(info),
});

/** 1 つの世代の鍵。どれも取り出し不可で、生の VMK は持たない。 */
export interface EpochKeys {
  vaultId: string;
  epochId: string;
  epochNo: number;
  wrap: CryptoKey;
  mac: CryptoKey;
}

export async function deriveEpochKeys(vmk: Bytes, vaultId: string, epochId: string, epochNo: number): Promise<EpochKeys> {
  const base = await hkdfBase(vmk);
  const [wrap, mac] = await Promise.all([
    crypto.subtle.deriveKey(hkdf(epochId, 'kinko/v1/dek-wrap'), base, { name: 'AES-GCM', length: 256 }, false, ['wrapKey', 'unwrapKey']),
    crypto.subtle.deriveKey(hkdf(epochId, 'kinko/v1/key-mac'), base, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign', 'verify']),
  ]);
  return { vaultId, epochId, epochNo, wrap, mac };
}

async function deriveKek(kdf: Kdf, password: string, salt: string, params: KdfParams, vaultId: string): Promise<CryptoKey> {
  const pw = encodeText(password.normalize('NFKC'));
  let ikm: Bytes | null = null;
  try {
    ikm = await kdf(pw, fromHex(salt), params);
    return await crypto.subtle.deriveKey(hkdf(vaultId, 'kinko/v1/kek'), await hkdfBase(ikm), { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  } finally {
    pw.fill(0);
    ikm?.fill(0);
  }
}

export async function sealKeyFile(
  kdf: Kdf,
  password: string,
  vmk: Bytes,
  info: { vaultId: string; epochId: string; epochNo: number; supersedes: string[]; now: number; params?: KdfParams },
): Promise<{ keyId: string; raw: Bytes }> {
  const header: KeyHeader = {
    format_version: 1,
    suite_id: 1,
    type: 'key',
    vault_id: info.vaultId,
    epoch_id: info.epochId,
    key_id: newId(),
    epoch_no: info.epochNo,
    kdf: 'argon2id',
    kdf_params: info.params ?? DEFAULT_KDF,
    salt: toHex(randomBytes(16)),
    created_at: info.now,
    supersedes: info.supersedes,
  };
  const aad = encodeHeader(header);
  const kek = await deriveKek(kdf, password, header.salt, header.kdf_params, info.vaultId);
  const nonce = randomBytes(NONCE);
  const wrapped = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad }, kek, vmk));
  const signed = concat(aad, nonce, wrapped);
  const { mac } = await deriveEpochKeys(vmk, info.vaultId, info.epochId, info.epochNo);
  const tag = new Uint8Array(await crypto.subtle.sign('HMAC', mac, signed));
  return { keyId: header.key_id, raw: concat(signed, tag) };
}

/** 生の VMK を返す。使い終わったら呼び出し側が fill(0) する。パスワード違いは null。 */
export async function openKeyFile(kdf: Kdf, password: string, raw: Uint8Array): Promise<{ vmk: Bytes; keys: EpochKeys; header: KeyHeader } | null> {
  const { header, aad, body } = parseAs(raw, 'key');
  if (body.length !== NONCE + WRAPPED + MAC) throw bad('鍵の長さ');
  const kek = await deriveKek(kdf, password, header.salt, header.kdf_params, header.vault_id);
  let vmk: Bytes;
  try {
    vmk = new Uint8Array(
      await crypto.subtle.decrypt({ name: 'AES-GCM', iv: body.subarray(0, NONCE), additionalData: aad }, kek, body.subarray(NONCE, NONCE + WRAPPED)),
    );
  } catch {
    return null;
  }
  const keys = await deriveEpochKeys(vmk, header.vault_id, header.epoch_id, header.epoch_no);
  if (!(await verifyKeyFile(keys, raw))) {
    vmk.fill(0);
    throw bad('鍵の署名');
  }
  return { vmk, keys, header };
}

/** パスワード無しで、その世代の鍵ファイルとして本物かを調べる。 */
export async function verifyKeyFile(keys: EpochKeys, raw: Uint8Array): Promise<boolean> {
  const signed = raw.slice(0, raw.length - MAC) as Bytes;
  return crypto.subtle.verify('HMAC', keys.mac, raw.slice(raw.length - MAC) as Bytes, signed);
}

// ---- 版・断片・世代の関係 ----

type SealedHeader = MetaHeader | DataHeader | LinkHeader;
type SealedExtra = { type: 'meta'; rev_id: string } | { type: 'data'; object_id: string } | { type: 'link' };

export async function sealFile(keys: EpochKeys, extra: SealedExtra, payload: Uint8Array): Promise<Bytes> {
  const { type, ...rest } = extra;
  const header = { format_version: 1, suite_id: 1, type, vault_id: keys.vaultId, epoch_id: keys.epochId, ...rest } as SealedHeader;
  const aad = encodeHeader(header);
  const dek = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const n1 = randomBytes(NONCE);
  const n2 = randomBytes(NONCE);
  const [wrapped, data] = await Promise.all([
    crypto.subtle.wrapKey('raw', dek, keys.wrap, { name: 'AES-GCM', iv: n1, additionalData: aad }),
    crypto.subtle.encrypt({ name: 'AES-GCM', iv: n2, additionalData: aad }, dek, payload as Bytes),
  ]);
  return concat(aad, n1, new Uint8Array(wrapped), n2, new Uint8Array(data));
}

export async function openFile<T extends 'meta' | 'data' | 'link'>(
  keys: EpochKeys,
  raw: Uint8Array,
  type: T,
): Promise<{ header: HeaderOf[T]; payload: Bytes }> {
  const { header, aad, body } = parseAs(raw, type);
  if (header.vault_id !== keys.vaultId || header.epoch_id !== keys.epochId) throw bad('別の金庫か世代のファイル');
  if (body.length < NONCE + WRAPPED + NONCE + 16) throw bad('長さ');
  const o = NONCE + WRAPPED;
  try {
    const dek = await crypto.subtle.unwrapKey(
      'raw',
      body.subarray(NONCE, o),
      keys.wrap,
      { name: 'AES-GCM', iv: body.subarray(0, NONCE), additionalData: aad },
      { name: 'AES-GCM' },
      false,
      ['decrypt'],
    );
    const payload = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: body.subarray(o, o + NONCE), additionalData: aad }, dek, body.subarray(o + NONCE));
    return { header, payload: new Uint8Array(payload) };
  } catch {
    throw bad('認証に失敗');
  }
}

/** JSON を 512 の倍数に空白で埋める（名前の長さを隠す）。 */
export function padJson(value: unknown): Bytes {
  const json = encodeText(JSON.stringify(value));
  const out = new Uint8Array(Math.ceil(json.length / 512) * 512).fill(0x20);
  out.set(json);
  return out;
}
