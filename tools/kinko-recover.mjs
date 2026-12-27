#!/usr/bin/env node
/**
 * Kinko Vault 独立復旧 CLI（形式仕様 1 準拠）
 *
 * 依存: Node.js 24.7 以上の標準モジュールのみ
 *   node:crypto / node:fs / node:path / node:readline / node:util / node:url
 *
 * 使い方:
 *   node kinko-recover.mjs <金庫のフォルダー> --list
 *   node kinko-recover.mjs <金庫のフォルダー> --out <書き出し先>
 *     --all-revisions   先端だけでなく、残っている全部の版を書き出す
 *     --epoch <ID>      世代を指定する（既定は、開けた中で最大の epoch_no）
 *     --password-stdin  標準入力の 1 行目をパスワードにする
 *     --json            結果を JSON で出す
 *
 * 終了コード:
 *   0: 全部成功
 *   1: 一部だけ成功（壊れた・足りないファイルや検証エラーあり）
 *   2: 開けない・使い方の誤り
 */

import {
  argon2Sync,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  timingSafeEqual,
} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// --- 仕様定数（FORMAT.md 準拠） ---
const MAGIC = Buffer.from([0x4b, 0x4e, 0x4b, 0x4f]); // "KNKO"
const CONTAINER_VERSION = 0x01;
const FORMAT_VERSION = 1;
const SUITE_ID = 1;
const MIN_HEADER_LEN = 1;
const MAX_HEADER_LEN = 65536;
const KEY_BODY_LEN = 92; // nonce(12) + GCM(32+16=48) + HMAC(32)
const MIN_ENVELOPE_BODY_LEN = 88; // n1(12) + GCM(32+16=48) + n2(12) + GCM_tag(16)
const MAX_DATA_SEGMENT_LEN = 8 * 1024 * 1024; // 8 MiB

const KDF_VERSION = 19; // 0x13
const KDF_PARALLELISM = 1;
const KDF_MIN_M_KIB = 19456;
const KDF_MAX_M_KIB = 1048576;
const KDF_MIN_T = 1;
const KDF_MAX_T = 16;

const INFO_KEK = Buffer.from('kinko/v1/kek', 'utf8');
const INFO_DEK_WRAP = Buffer.from('kinko/v1/dek-wrap', 'utf8');
const INFO_KEY_MAC = Buffer.from('kinko/v1/key-mac', 'utf8');

const VALID_TYPES = new Set(['key', 'meta', 'data', 'link']);
const HEX32_LOWER_RE = /^[0-9a-f]{32}$/;
const HEX32_ANY_RE = /^[0-9a-f]{32}$/i;
const HEX16_LOWER_RE = /^[0-9a-f]{16}$/;
const HEX64_ANY_RE = /^[0-9a-f]{64}$/i;

// Windows 予約名（大文字小文字無視・拡張子付き含む）
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])\s*(\.|$)/i;
// 制御文字・双方向制御文字・パス区切り・Windows 禁止文字
const UNSAFE_NAME_CHARS_RE = /[/\\<>:"|?*\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });

const ORPHAN_DIR_NAME = '_orphans';
const VAULT_ROOT_KEY = '__ROOT__';
const ORPHAN_ROOT_KEY = '__ORPHAN__';

// --- ユーティリティ ---

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isHex32(s) {
  return typeof s === 'string' && HEX32_LOWER_RE.test(s);
}

function isHex32Any(s) {
  return typeof s === 'string' && HEX32_ANY_RE.test(s);
}

function isHex16(s) {
  return typeof s === 'string' && HEX16_LOWER_RE.test(s);
}

function isHex64Any(s) {
  return typeof s === 'string' && HEX64_ANY_RE.test(s);
}

function zeroBuffer(buf) {
  if (Buffer.isBuffer(buf)) {
    buf.fill(0);
  }
}

function decodeStrictUtf8(buf) {
  return utf8FatalDecoder.decode(buf);
}

// --- 名前の安全化とパス検証（「復旧する側の注意」） ---

/** 名前の長さ。Windows は UTF-16、macOS と Linux は UTF-8 のバイト数で上限（255）が決まる。 */
const nameLength = (s) => (process.platform === 'win32' ? s.length : Buffer.byteLength(s, 'utf8'));

/** 文字の途中で切らずに、上限までの長さにする。 */
function truncateName(s, max) {
  let out = '';
  for (const ch of s) {
    if (nameLength(out + ch) > max) break;
    out += ch;
  }
  return out;
}

/**
 * 信頼できない項目名を、Windows / macOS / Linux で安全な単一ファイル・フォルダー名へ変換する。
 */
export function sanitizeName(rawName, maxChars = 180) {
  let s = typeof rawName === 'string' ? rawName.normalize('NFC') : '';
  // パス区切り・制御文字・Windows 禁止文字を置換
  s = s.replace(UNSAFE_NAME_CHARS_RE, '_');
  // 末尾の空白とピリオドを置換（Windows が暗黙除去する文字）
  s = s.replace(/[\s.]+$/g, (m) => '_'.repeat(m.length));
  // "." や ".." のみの名前を防ぐ
  if (s === '.' || s === '..') {
    s = '_'.repeat(s.length);
  }
  // 空文字ならフォールバック
  if (s.length === 0) {
    s = '_unnamed';
  }
  // Windows 予約名なら先頭に "_" を付ける
  if (WINDOWS_RESERVED_RE.test(s)) {
    s = '_' + s;
  }
  // 極端に長い名前を安全に切り詰める（拡張子を極力保持）
  if (nameLength(s) > maxChars) {
    const { stem, ext } = splitStemExt(s);
    const keepExt = nameLength(ext) <= 24 ? ext : '';
    s = truncateName(stem, maxChars - nameLength(keepExt)) + keepExt;
    s = s.replace(/[\s.]+$/g, (m) => '_'.repeat(m.length));
    if (s.length === 0 || s === '.' || s === '..') {
      s = '_unnamed';
    }
    if (WINDOWS_RESERVED_RE.test(s)) {
      s = '_' + s;
    }
  }
  return s;
}

/**
 * ファイル名を拡張子の手前で分割する。先頭ドットのみ（例: .gitignore）は拡張子扱いしない。
 */
function splitStemExt(name) {
  const idx = name.lastIndexOf('.');
  if (idx <= 0 || idx === name.length - 1) {
    return { stem: name, ext: '' };
  }
  return { stem: name.slice(0, idx), ext: name.slice(idx) };
}

/**
 * 書き出し先が outDir の内側であることを厳密に検証する。
 */
export function assertInsideDir(baseDir, targetPath) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (rel === '' || rel === '.' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw new Error(`書き出し先の外へのパスが検出されました: ${targetPath}`);
  }
  const parts = rel.split(path.sep);
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') {
      throw new Error(`不正なパス要素が検出されました: ${targetPath}`);
    }
  }
  return resolvedTarget;
}

/**
 * childPath が parentPath と同一または配下にあるか判定する（Windows の大文字小文字を吸収）。
 */
function isSameOrSubPath(parentPath, childPath) {
  const normParent = path.resolve(parentPath);
  const normChild = path.resolve(childPath);
  const p = process.platform === 'win32' ? normParent.toLowerCase() : normParent;
  const c = process.platform === 'win32' ? normChild.toLowerCase() : normChild;
  const rel = path.relative(p, c);
  return rel === '' || !(rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel));
}

/**
 * 実在する祖先まで遡って realpath を解決する（存在しない --out 先でもシンボリックリンク越し判定が可能）。
 */
function resolveRealPathBestEffort(targetPath) {
  const resolved = path.resolve(targetPath);
  const trailing = [];
  let cur = resolved;
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return trailing.length === 0 ? real : path.join(real, ...trailing.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) {
        return resolved;
      }
      trailing.push(path.basename(cur));
      cur = parent;
    }
  }
}

// --- 入れ物パーサー ---

/**
 * ファイルの先頭（ヘッダー部のみ）を読み取って検証する（巨大 data 断片を走査時に全読み込みしないため）。
 */
function readContainerHeaderOnly(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return { ok: false, reason: '通常ファイルではありません' };
    }
    if (stat.size < 10) {
      return { ok: false, reason: `ファイルが短すぎます（${stat.size} バイト）` };
    }
    const prefix = Buffer.allocUnsafe(9);
    const n1 = fs.readSync(fd, prefix, 0, 9, 0);
    if (n1 !== 9) {
      return { ok: false, reason: '先頭 9 バイトを読み取れません' };
    }
    if (!prefix.subarray(0, 4).equals(MAGIC)) {
      return { ok: false, reason: 'マジックバイト KNKO が一致しません' };
    }
    if (prefix[4] !== CONTAINER_VERSION) {
      return { ok: false, reason: `未知の入れ物の版です: ${prefix[4]}` };
    }
    const headerLen = prefix.readUInt32BE(5);
    if (headerLen < MIN_HEADER_LEN || headerLen > MAX_HEADER_LEN) {
      return { ok: false, reason: `ヘッダー長が範囲外です: ${headerLen}` };
    }
    if (9 + headerLen > stat.size) {
      return { ok: false, reason: `ヘッダーが途中で切れています（必要 ${9 + headerLen} バイト、実際 ${stat.size} バイト）` };
    }
    const headerBuf = Buffer.allocUnsafe(headerLen);
    let readTotal = 0;
    while (readTotal < headerLen) {
      const n = fs.readSync(fd, headerBuf, readTotal, headerLen - readTotal, 9 + readTotal);
      if (n <= 0) {
        return { ok: false, reason: 'ヘッダーの読み取りに失敗しました' };
      }
      readTotal += n;
    }
    const parsedHeader = parseAndValidateCommonHeader(headerBuf);
    if (!parsedHeader.ok) {
      return parsedHeader;
    }
    return {
      ok: true,
      header: parsedHeader.header,
      headerLen,
      fileSize: stat.size,
      bodyLen: stat.size - (9 + headerLen),
    };
  } catch (err) {
    return { ok: false, reason: `ファイル読み取り失敗: ${err.message}` };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // 無視
      }
    }
  }
}

/**
 * バッファ全体から入れ物を解析し、AAD と本体を切り出す。
 */
export function parseContainerBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 10) {
    return { ok: false, reason: 'ファイルが短すぎます' };
  }
  if (!buf.subarray(0, 4).equals(MAGIC)) {
    return { ok: false, reason: 'マジックバイト KNKO が一致しません' };
  }
  if (buf[4] !== CONTAINER_VERSION) {
    return { ok: false, reason: `未知の入れ物の版です: ${buf[4]}` };
  }
  const headerLen = buf.readUInt32BE(5);
  if (headerLen < MIN_HEADER_LEN || headerLen > MAX_HEADER_LEN) {
    return { ok: false, reason: `ヘッダー長が範囲外です: ${headerLen}` };
  }
  if (9 + headerLen > buf.length) {
    return { ok: false, reason: 'ヘッダーが途中で切れています' };
  }
  const headerBuf = buf.subarray(9, 9 + headerLen);
  const parsedHeader = parseAndValidateCommonHeader(headerBuf);
  if (!parsedHeader.ok) {
    return parsedHeader;
  }
  return {
    ok: true,
    header: parsedHeader.header,
    aad: buf.subarray(0, 9 + headerLen),
    body: buf.subarray(9 + headerLen),
    raw: buf,
  };
}

function parseAndValidateCommonHeader(headerBuf) {
  let headerText;
  try {
    headerText = decodeStrictUtf8(headerBuf);
  } catch {
    return { ok: false, reason: 'ヘッダーが不正な UTF-8 です' };
  }
  let header;
  try {
    header = JSON.parse(headerText);
  } catch {
    return { ok: false, reason: 'ヘッダーの JSON を解析できません' };
  }
  if (!isPlainObject(header)) {
    return { ok: false, reason: 'ヘッダーは JSON オブジェクトでなければなりません' };
  }
  if (header.format_version !== FORMAT_VERSION) {
    return { ok: false, reason: `未知の format_version です: ${String(header.format_version)}` };
  }
  if (header.suite_id !== SUITE_ID) {
    return { ok: false, reason: `未知の suite_id です: ${String(header.suite_id)}` };
  }
  if (typeof header.type !== 'string' || !VALID_TYPES.has(header.type)) {
    return { ok: false, reason: `未知の type です: ${String(header.type)}` };
  }
  if (!isHex32(header.vault_id)) {
    return { ok: false, reason: 'vault_id の形式が不正です' };
  }
  if (!isHex32(header.epoch_id)) {
    return { ok: false, reason: 'epoch_id の形式が不正です' };
  }
  return { ok: true, header };
}

// --- 暗号処理（暗号の組 1） ---

function aes256GcmDecrypt(key, nonce, ciphertext, tag, aad) {
  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function deriveKey(ikm, salt, info) {
  return Buffer.from(hkdfSync('sha256', ikm, salt, info, 32));
}

/**
 * 鍵ファイルのヘッダーと本体長を、KDF 実行前に厳格検証する。
 */
export function validateKeyHeaderAndBodyLen(header, bodyLen) {
  if (!isHex32(header.key_id)) {
    return { ok: false, reason: '鍵ファイルの key_id が不正です' };
  }
  if (!Number.isSafeInteger(header.epoch_no) || header.epoch_no < 1) {
    return { ok: false, reason: `鍵ファイルの epoch_no が不正です: ${String(header.epoch_no)}` };
  }
  if (header.kdf !== 'argon2id') {
    return { ok: false, reason: `未対応の KDF です: ${String(header.kdf)}` };
  }
  if (!isPlainObject(header.kdf_params)) {
    return { ok: false, reason: 'kdf_params がオブジェクトではありません' };
  }
  const { v, m_kib, t, p } = header.kdf_params;
  if (v !== KDF_VERSION) {
    return { ok: false, reason: `KDF の版 v が範囲外です（必須 ${KDF_VERSION}、実際 ${String(v)}）` };
  }
  if (p !== KDF_PARALLELISM) {
    return { ok: false, reason: `KDF の並列度 p が範囲外です（必須 ${KDF_PARALLELISM}、実際 ${String(p)}）` };
  }
  if (!Number.isInteger(m_kib) || m_kib < KDF_MIN_M_KIB || m_kib > KDF_MAX_M_KIB) {
    return {
      ok: false,
      reason: `KDF のメモリ m_kib が範囲外です（${KDF_MIN_M_KIB}〜${KDF_MAX_M_KIB}、実際 ${String(m_kib)}）`,
    };
  }
  if (!Number.isInteger(t) || t < KDF_MIN_T || t > KDF_MAX_T) {
    return {
      ok: false,
      reason: `KDF の反復回数 t が範囲外です（${KDF_MIN_T}〜${KDF_MAX_T}、実際 ${String(t)}）`,
    };
  }
  if (!isHex32Any(header.salt)) {
    return { ok: false, reason: '鍵ファイルの salt が不正です' };
  }
  if (!Number.isSafeInteger(header.created_at)) {
    return { ok: false, reason: '鍵ファイルの created_at が不正です' };
  }
  if (!Array.isArray(header.supersedes) || !header.supersedes.every((s) => isHex32(s))) {
    return { ok: false, reason: '鍵ファイルの supersedes が不正です' };
  }
  if (bodyLen !== KEY_BODY_LEN) {
    return { ok: false, reason: `鍵ファイルの本体長が不正です（必須 ${KEY_BODY_LEN}、実際 ${bodyLen}）` };
  }
  return { ok: true };
}

/**
 * 鍵ファイルを復号し、VMK 取得後に HMAC-SHA-256 を検証する。
 */
function decryptKeyContainer(parsed, passwordNfkcBuf) {
  const { header, aad, body, raw } = parsed;
  const check = validateKeyHeaderAndBodyLen(header, body.length);
  if (!check.ok) {
    return { ok: false, kind: 'invalid_key', reason: check.reason };
  }
  const { m_kib, t, p } = header.kdf_params;
  const saltBytes = Buffer.from(header.salt, 'hex');
  const vaultIdBytes = Buffer.from(header.vault_id, 'hex');
  const epochIdBytes = Buffer.from(header.epoch_id, 'hex');

  let ikm;
  let kek;
  let mk;
  let vmk;
  try {
    ikm = argon2Sync('argon2id', {
      message: passwordNfkcBuf,
      nonce: saltBytes,
      passes: t,
      parallelism: p,
      memory: m_kib,
      tagLength: 32,
    });
    kek = deriveKey(ikm, vaultIdBytes, INFO_KEK);

    const nonce = body.subarray(0, 12);
    const vmkCt = body.subarray(12, 44);
    const vmkTag = body.subarray(44, 60);
    const mac = body.subarray(60, 92);

    try {
      vmk = aes256GcmDecrypt(kek, nonce, vmkCt, vmkTag, aad);
    } catch {
      return { ok: false, kind: 'auth_failed', reason: 'パスワード不一致または鍵の認証失敗' };
    }
    if (vmk.length !== 32) {
      zeroBuffer(vmk);
      return { ok: false, kind: 'corrupt', reason: '復号した VMK の長さが 32 バイトではありません' };
    }

    mk = deriveKey(vmk, epochIdBytes, INFO_KEY_MAC);
    const expectedMac = createHmac('sha256', mk).update(raw.subarray(0, raw.length - 32)).digest();
    if (!timingSafeEqual(expectedMac, mac)) {
      zeroBuffer(vmk);
      return { ok: false, kind: 'hmac_mismatch', reason: '鍵ファイルの HMAC-SHA-256 検証に失敗しました' };
    }

    return { ok: true, vmk };
  } catch (err) {
    if (vmk) zeroBuffer(vmk);
    return { ok: false, kind: 'corrupt', reason: `鍵の復号に失敗しました: ${err.message}` };
  } finally {
    zeroBuffer(ikm);
    zeroBuffer(kek);
    zeroBuffer(mk);
  }
}

/**
 * meta / data / link ファイルを復号する。
 */
function decryptEnvelopeContainer(parsed, wk) {
  const { aad, body } = parsed;
  if (body.length < MIN_ENVELOPE_BODY_LEN) {
    return { ok: false, reason: `本体が短すぎます（${body.length} バイト）` };
  }
  const n1 = body.subarray(0, 12);
  const dekCt = body.subarray(12, 44);
  const dekTag = body.subarray(44, 60);
  const n2 = body.subarray(60, 72);
  const payloadCt = body.subarray(72, body.length - 16);
  const payloadTag = body.subarray(body.length - 16);

  let dek;
  try {
    dek = aes256GcmDecrypt(wk, n1, dekCt, dekTag, aad);
  } catch {
    return { ok: false, reason: 'DEK の認証復号に失敗しました（改ざんまたは鍵不一致）' };
  }
  if (dek.length !== 32) {
    zeroBuffer(dek);
    return { ok: false, reason: 'DEK の長さが 32 バイトではありません' };
  }

  try {
    const plaintext = aes256GcmDecrypt(dek, n2, payloadCt, payloadTag, aad);
    return { ok: true, plaintext };
  } catch {
    return { ok: false, reason: '中身の認証復号に失敗しました（改ざんまたは切り詰め）' };
  } finally {
    zeroBuffer(dek);
  }
}

// --- ペイロード検証（meta / link） ---

function parsePaddedJson(buf) {
  let text;
  try {
    text = decodeStrictUtf8(buf);
  } catch {
    return { ok: false, reason: '中身が不正な UTF-8 です' };
  }
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    return { ok: false, reason: '中身の JSON を解析できません' };
  }
  if (!isPlainObject(obj)) {
    return { ok: false, reason: '中身の JSON がオブジェクトではありません' };
  }
  return { ok: true, value: obj };
}

function validateVvObject(obj, label = 'vv') {
  if (!isPlainObject(obj)) {
    return { ok: false, reason: `${label} がオブジェクトではありません` };
  }
  const entries = Object.entries(obj);
  if (entries.length === 0) {
    return { ok: false, reason: `${label} が空です` };
  }
  const cleanVv = Object.create(null);
  for (const [dev, counter] of entries) {
    if (!isHex16(dev)) {
      return { ok: false, reason: `${label} の端末 ID が不正です: ${dev}` };
    }
    if (!Number.isSafeInteger(counter) || counter < 1) {
      return { ok: false, reason: `${label} の値が 1 以上の整数ではありません: ${dev}=${String(counter)}` };
    }
    cleanVv[dev] = counter;
  }
  return { ok: true, vv: cleanVv };
}

function validateMetaPayload(header, payload) {
  if (payload.rev_id !== header.rev_id) {
    return { ok: false, reason: '中身の rev_id がヘッダーと一致しません' };
  }
  if (!isHex32(payload.item_id)) {
    return { ok: false, reason: 'item_id の形式が不正です' };
  }
  if (payload.kind !== 'file' && payload.kind !== 'folder') {
    return { ok: false, reason: `kind が不正です: ${String(payload.kind)}` };
  }
  if (typeof payload.name !== 'string') {
    return { ok: false, reason: 'name が文字列ではありません' };
  }
  if (payload.parent_id !== null && !isHex32(payload.parent_id)) {
    return { ok: false, reason: 'parent_id の形式が不正です' };
  }
  if (typeof payload.deleted !== 'boolean') {
    return { ok: false, reason: 'deleted が真偽値ではありません' };
  }
  if (!Number.isSafeInteger(payload.created_at) || !Number.isSafeInteger(payload.modified_at)) {
    return { ok: false, reason: 'created_at または modified_at が整数ではありません' };
  }
  if (!isHex16(payload.device_id)) {
    return { ok: false, reason: 'device_id の形式が不正です' };
  }
  const vvRes = validateVvObject(payload.vv, 'vv');
  if (!vvRes.ok) {
    return vvRes;
  }
  const cleanVv = vvRes.vv;
  if (!Array.isArray(payload.parents) || !payload.parents.every((p) => isHex32(p))) {
    return { ok: false, reason: 'parents の形式が不正です' };
  }

  if (payload.deleted || payload.kind === 'folder') {
    if (payload.content !== null) {
      return { ok: false, reason: '削除済みまたはフォルダーの content は null でなければなりません' };
    }
  } else {
    if (!isPlainObject(payload.content)) {
      return { ok: false, reason: 'ファイルの content がオブジェクトではありません' };
    }
    const c = payload.content;
    if (typeof c.mime !== 'string') {
      return { ok: false, reason: 'content.mime が文字列ではありません' };
    }
    if (!Number.isSafeInteger(c.size) || c.size < 0) {
      return { ok: false, reason: 'content.size が 0 以上の整数ではありません' };
    }
    if (!isHex64Any(c.sha256)) {
      return { ok: false, reason: 'content.sha256 の形式が不正です' };
    }
    if (!Array.isArray(c.segments)) {
      return { ok: false, reason: 'content.segments が配列ではありません' };
    }
    let segSum = 0;
    for (const seg of c.segments) {
      if (!isPlainObject(seg)) {
        return { ok: false, reason: 'content.segments の要素がオブジェクトではありません' };
      }
      if (!isHex32(seg.id)) {
        return { ok: false, reason: `断片の object_id が不正です: ${String(seg.id)}` };
      }
      if (!Number.isSafeInteger(seg.size) || seg.size < 1 || seg.size > MAX_DATA_SEGMENT_LEN) {
        return { ok: false, reason: `断片の size が範囲外です: ${String(seg.size)}` };
      }
      segSum += seg.size;
    }
    if (c.size === 0 && c.segments.length !== 0) {
      return { ok: false, reason: '空ファイルの segments は空配列でなければなりません' };
    }
    if (segSum !== c.size) {
      return { ok: false, reason: `断片サイズの合計（${segSum}）が content.size（${c.size}）と一致しません` };
    }
  }

  return {
    ok: true,
    meta: {
      rev_id: payload.rev_id,
      item_id: payload.item_id,
      kind: payload.kind,
      name: payload.name,
      parent_id: payload.parent_id,
      deleted: payload.deleted,
      created_at: payload.created_at,
      modified_at: payload.modified_at,
      device_id: payload.device_id,
      vv: cleanVv,
      parents: payload.parents,
      content: payload.content
        ? {
            mime: payload.content.mime,
            size: payload.content.size,
            sha256: payload.content.sha256.toLowerCase(),
            segments: payload.content.segments.map((s) => ({ id: s.id, size: s.size })),
          }
        : null,
    },
  };
}

function validateLinkPayload(payload, expectedEpochId, expectedEpochNo) {
  if (!Number.isSafeInteger(payload.epoch_no) || payload.epoch_no < 2) {
    return { ok: false, reason: `link.enc の epoch_no が不正です: ${String(payload.epoch_no)}` };
  }
  if (expectedEpochNo !== null && payload.epoch_no !== expectedEpochNo) {
    return {
      ok: false,
      reason: `link.enc の epoch_no（${payload.epoch_no}）が鍵ファイルの epoch_no（${expectedEpochNo}）と一致しません`,
    };
  }
  if (!isHex32(payload.prev_epoch_id)) {
    return { ok: false, reason: 'link.enc の prev_epoch_id が不正です' };
  }
  if (payload.prev_epoch_id === expectedEpochId) {
    return { ok: false, reason: 'link.enc の prev_epoch_id が自身の epoch_id と同一です' };
  }
  if (!isHex64Any(payload.prev_vmk)) {
    return { ok: false, reason: 'link.enc の prev_vmk が不正です' };
  }
  if (!isPlainObject(payload.items)) {
    return { ok: false, reason: 'link.enc の items がオブジェクトではありません' };
  }
  const cleanItems = Object.create(null);
  for (const [itemId, vvRaw] of Object.entries(payload.items)) {
    if (!isHex32(itemId)) {
      return { ok: false, reason: `link.enc の items キー item_id が不正です: ${itemId}` };
    }
    const vvRes = validateVvObject(vvRaw, `link.enc の items[${itemId}]`);
    if (!vvRes.ok) {
      return vvRes;
    }
    cleanItems[itemId] = vvRes.vv;
  }
  if (!Number.isSafeInteger(payload.created_at)) {
    return { ok: false, reason: 'link.enc の created_at が不正です' };
  }
  return {
    ok: true,
    link: {
      epoch_no: payload.epoch_no,
      prev_epoch_id: payload.prev_epoch_id,
      prev_vmk: payload.prev_vmk.toLowerCase(),
      items: cleanItems,
      created_at: payload.created_at,
    },
  };
}

/**
 * 版ベクトル vvA が vvB の全端末について以上（>=）か判定する。
 */
export function vvAtLeast(vvA, vvB) {
  for (const [dev, b] of Object.entries(vvB)) {
    const a = vvA[dev] ?? 0;
    if (a < b) return false;
  }
  return true;
}

/**
 * 複数版の vv の端末ごとの最大値を求める。
 */
function mergeVvMax(revs) {
  const maxVv = Object.create(null);
  for (const rev of revs) {
    for (const [dev, val] of Object.entries(rev.vv)) {
      if ((maxVv[dev] ?? 0) < val) {
        maxVv[dev] = val;
      }
    }
  }
  return maxVv;
}

// --- 版ベクトルと分岐解決 ---

/**
 * 版 A の vv が版 B の vv を置き換える（全端末 >= かつ少なくとも 1 端末 >）か判定する。
 */
export function vvDominates(vvA, vvB) {
  let strictlyGreater = false;
  const keys = new Set([...Object.keys(vvA), ...Object.keys(vvB)]);
  for (const dev of keys) {
    const a = vvA[dev] ?? 0;
    const b = vvB[dev] ?? 0;
    if (a < b) return false;
    if (a > b) strictlyGreater = true;
  }
  return strictlyGreater;
}

/**
 * 代表先端の優先順位: 削除でないもの → modified_at が大きいもの → rev_id が大きいもの
 */
function compareRepresentative(a, b) {
  if (a.deleted !== b.deleted) {
    return a.deleted ? 1 : -1;
  }
  if (a.modified_at !== b.modified_at) {
    return b.modified_at - a.modified_at;
  }
  if (a.rev_id === b.rev_id) return 0;
  return a.rev_id > b.rev_id ? -1 : 1;
}

function contentEquivalenceKey(rev) {
  return JSON.stringify([
    rev.kind,
    rev.name,
    rev.parent_id,
    rev.deleted,
    rev.content ? rev.content.sha256 : null,
  ]);
}

function resolveItemStates(revisions) {
  const byItem = new Map();
  for (const rev of revisions) {
    let arr = byItem.get(rev.item_id);
    if (!arr) {
      arr = [];
      byItem.set(rev.item_id, arr);
    }
    arr.push(rev);
  }

  const itemStates = new Map();
  for (const [itemId, itemRevs] of byItem.entries()) {
    // 他の版に置き換えられていない先端を抽出
    const rawTips = itemRevs.filter(
      (cand) => !itemRevs.some((other) => other !== cand && vvDominates(other.vv, cand.vv)),
    );

    // 同一内容の先端を統合（代表のみ残す）
    const equivGroups = new Map();
    for (const tip of rawTips) {
      const sig = contentEquivalenceKey(tip);
      let group = equivGroups.get(sig);
      if (!group) {
        group = [];
        equivGroups.set(sig, group);
      }
      group.push(tip);
    }

    const distinctTips = [];
    for (const group of equivGroups.values()) {
      group.sort(compareRepresentative);
      distinctTips.push(group[0]);
    }
    distinctTips.sort(compareRepresentative);

    const tipIds = new Set(distinctTips.map((t) => t.rev_id));
    const historicalRevs = itemRevs
      .filter((r) => !tipIds.has(r.rev_id))
      .sort(compareRepresentative);

    itemStates.set(itemId, {
      item_id: itemId,
      allRevs: [...itemRevs].sort(compareRepresentative),
      distinctTips,
      representative: distinctTips[0],
      historicalRevs,
      isBranched: distinctTips.length > 1,
    });
  }

  return itemStates;
}

// --- 金庫走査 ---

function walkEncFiles(vaultDir, errors) {
  const found = [];
  function visit(dir, relPrefix) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      errors.push({ path: relPrefix || '.', reason: `フォルダーを読み取れません: ${err.message}` });
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        if (entry.name.endsWith('.enc')) {
          errors.push({ path: relPath, reason: 'シンボリックリンクは安全のためスキップしました' });
        }
        continue;
      }
      if (entry.isDirectory()) {
        visit(fullPath, relPath);
      } else if (entry.isFile() && entry.name.endsWith('.enc')) {
        found.push({ fullPath, relPath });
      }
    }
  }
  visit(vaultDir, '');
  return found;
}

function scanVault(vaultDir) {
  const errors = [];
  const encFiles = walkEncFiles(vaultDir, errors);

  const keyEntries = [];
  const metaEntries = [];
  const dataEntries = [];
  const linkEntries = [];

  for (const f of encFiles) {
    const res = readContainerHeaderOnly(f.fullPath);
    if (!res.ok) {
      errors.push({ path: f.relPath, reason: res.reason });
      continue;
    }
    const { header, bodyLen } = res;
    if (header.type === 'key') {
      const keyCheck = validateKeyHeaderAndBodyLen(header, bodyLen);
      if (!keyCheck.ok) {
        errors.push({ path: f.relPath, reason: keyCheck.reason });
        continue;
      }
      keyEntries.push({ ...f, header });
    } else if (header.type === 'meta') {
      if (!isHex32(header.rev_id)) {
        errors.push({ path: f.relPath, reason: '版ファイルのヘッダー rev_id が不正です' });
        continue;
      }
      metaEntries.push({ ...f, header });
    } else if (header.type === 'data') {
      if (!isHex32(header.object_id)) {
        errors.push({ path: f.relPath, reason: '断片ファイルのヘッダー object_id が不正です' });
        continue;
      }
      dataEntries.push({ ...f, header });
    } else if (header.type === 'link') {
      linkEntries.push({ ...f, header });
    }
  }

  return { keyEntries, metaEntries, dataEntries, linkEntries, errors };
}

// --- 世代・鍵のオープン ---

function openVaultKeys(scan, password, requestedEpochId, errors, warnings) {
  const pwBuf = Buffer.from(password.normalize('NFKC'), 'utf8');
  const openedByEpoch = new Map(); // epoch_id -> { vault_id, epoch_id, epoch_no, vmk, created_at, key_ids, supersedes }
  const openedKeyIds = new Set();
  const supersededKeyIds = new Set();
  const authFailedEntries = [];

  // key_id ごとに候補を集める（同期ソフトによる複製は認証に成功した 1 つを使う）
  const keysById = new Map();
  for (const entry of scan.keyEntries) {
    let arr = keysById.get(entry.header.key_id);
    if (!arr) {
      arr = [];
      keysById.set(entry.header.key_id, arr);
    }
    arr.push(entry);
  }

  try {
    for (const [keyId, candidates] of keysById.entries()) {
      let succeededForKeyId = false;
      const localAuthFailed = [];
      for (const entry of candidates) {
        let buf;
        try {
          buf = fs.readFileSync(entry.fullPath);
        } catch (err) {
          errors.push({ path: entry.relPath, reason: `鍵ファイル読み取り失敗: ${err.message}` });
          continue;
        }
        const parsed = parseContainerBuffer(buf);
        if (!parsed.ok) {
          errors.push({ path: entry.relPath, reason: parsed.reason });
          continue;
        }
        const dec = decryptKeyContainer(parsed, pwBuf);
        if (!dec.ok) {
          if (dec.kind === 'auth_failed') {
            localAuthFailed.push(entry);
          } else {
            errors.push({ path: entry.relPath, reason: dec.reason });
          }
          continue;
        }

        succeededForKeyId = true;
        openedKeyIds.add(keyId);
        for (const s of entry.header.supersedes) {
          supersededKeyIds.add(s);
        }

        const epKey = `${entry.header.vault_id}:${entry.header.epoch_id}`;
        const existing = openedByEpoch.get(epKey);
        if (!existing) {
          openedByEpoch.set(epKey, {
            vault_id: entry.header.vault_id,
            epoch_id: entry.header.epoch_id,
            epoch_no: entry.header.epoch_no,
            vmk: dec.vmk,
            created_at: entry.header.created_at,
            key_ids: new Set([keyId]),
            paths: [entry.relPath],
          });
        } else {
          if (!timingSafeEqual(existing.vmk, dec.vmk)) {
            zeroBuffer(dec.vmk);
            errors.push({
              path: entry.relPath,
              reason: `同一 epoch_id（${entry.header.epoch_id}）に対して異なる VMK を持つ鍵ファイルがあります`,
            });
          } else {
            zeroBuffer(dec.vmk);
            if (existing.epoch_no !== entry.header.epoch_no) {
              warnings.push(
                `同一 epoch_id（${entry.header.epoch_id}）に異なる epoch_no の鍵ファイルがあります（${existing.epoch_no} と ${entry.header.epoch_no}）`,
              );
            }
            existing.key_ids.add(keyId);
            existing.paths.push(entry.relPath);
          }
        }
        break;
      }

      if (!succeededForKeyId) {
        authFailedEntries.push(...localAuthFailed);
      } else if (localAuthFailed.length > 0) {
        for (const bad of localAuthFailed) {
          errors.push({
            path: bad.relPath,
            reason: `同一 key_id（${keyId}）の複製ファイルが認証に失敗しました（破損・改ざんの可能性）`,
          });
        }
      }
    }
  } finally {
    zeroBuffer(pwBuf);
  }

  if (openedByEpoch.size === 0) {
    return {
      ok: false,
      reason:
        scan.keyEntries.length === 0
          ? '有効な鍵ファイルが見つかりません'
          : 'パスワードが違うか、開ける鍵ファイルがありません',
    };
  }

  // 複数 vault_id 混在の警告
  const openedVaultIds = new Set([...openedByEpoch.values()].map((e) => e.vault_id));
  if (openedVaultIds.size > 1) {
    warnings.push(`複数の vault_id の鍵ファイルが開けました: ${[...openedVaultIds].join(', ')}`);
  }

  // 開けた世代に属するのに supersedes にも含まれない認証失敗鍵を報告
  const openedEpochIds = new Set([...openedByEpoch.values()].map((e) => e.epoch_id));
  for (const failed of authFailedEntries) {
    if (
      openedEpochIds.has(failed.header.epoch_id) &&
      !supersededKeyIds.has(failed.header.key_id) &&
      !openedKeyIds.has(failed.header.key_id)
    ) {
      errors.push({
        path: failed.relPath,
        reason: `開けた世代（${failed.header.epoch_id}）の鍵ファイルが認証に失敗しました（supersedes 未記載）`,
      });
    }
  }

  // 対象世代の決定
  const openedList = [...openedByEpoch.values()];
  openedList.sort((a, b) => {
    if (a.epoch_no !== b.epoch_no) return b.epoch_no - a.epoch_no;
    if (a.created_at !== b.created_at) return b.created_at - a.created_at;
    return a.epoch_id > b.epoch_id ? -1 : a.epoch_id < b.epoch_id ? 1 : 0;
  });

  if (requestedEpochId) {
    const directMatches = openedList.filter((e) => e.epoch_id === requestedEpochId);
    if (directMatches.length > 0) {
      return { ok: true, selected: directMatches[0], openedList };
    }
    // 鍵ファイルが直接無い場合は、開けた世代の link.enc を遡って prev_vmk から辿る
    const chained = findEpochViaLinkChain(openedList, scan.linkEntries, requestedEpochId, errors);
    if (chained) {
      return { ok: true, selected: chained, openedList };
    }
    return {
      ok: false,
      reason: `指定された世代（${requestedEpochId}）を開けませんでした`,
    };
  }

  // 最大 epoch_no のタイ検出
  const maxEpochNo = openedList[0].epoch_no;
  const tiedMax = openedList.filter((e) => e.epoch_no === maxEpochNo);
  if (tiedMax.length > 1) {
    warnings.push(
      `最大 epoch_no=${maxEpochNo} を持つ世代が複数あります（${tiedMax.map((e) => e.epoch_id).join(', ')}）。先頭候補 ${tiedMax[0].epoch_id} を選択します（--epoch で明示指定可能）`,
    );
  }

  return { ok: true, selected: openedList[0], openedList };
}

function decryptLinkForEpoch(vaultId, epochId, expectedEpochNo, wk, linkEntries, errors) {
  const candidates = linkEntries.filter(
    (e) => e.header.vault_id === vaultId && e.header.epoch_id === epochId,
  );
  if (candidates.length === 0) {
    return null;
  }
  let validLink = null;
  const candidateErrors = [];
  for (const entry of candidates) {
    let buf;
    try {
      buf = fs.readFileSync(entry.fullPath);
    } catch (err) {
      candidateErrors.push({ path: entry.relPath, reason: `link.enc 読み取り失敗: ${err.message}` });
      continue;
    }
    const parsed = parseContainerBuffer(buf);
    if (!parsed.ok) {
      candidateErrors.push({ path: entry.relPath, reason: parsed.reason });
      continue;
    }
    const dec = decryptEnvelopeContainer(parsed, wk);
    if (!dec.ok) {
      candidateErrors.push({ path: entry.relPath, reason: `link.enc: ${dec.reason}` });
      continue;
    }
    const jsonRes = parsePaddedJson(dec.plaintext);
    if (!jsonRes.ok) {
      candidateErrors.push({ path: entry.relPath, reason: `link.enc: ${jsonRes.reason}` });
      continue;
    }
    const valRes = validateLinkPayload(jsonRes.value, epochId, expectedEpochNo);
    if (!valRes.ok) {
      candidateErrors.push({ path: entry.relPath, reason: valRes.reason });
      continue;
    }
    validLink = valRes.link;
    break;
  }
  for (const e of candidateErrors) {
    errors.push(e);
  }
  return validLink;
}

function findEpochViaLinkChain(openedList, linkEntries, targetEpochId, errors) {
  for (const start of openedList) {
    const visited = new Set([start.epoch_id]);
    let curVaultId = start.vault_id;
    let curEpochId = start.epoch_id;
    let curEpochNo = start.epoch_no;
    let curVmk = Buffer.from(start.vmk);

    while (true) {
      const wk = deriveKey(curVmk, Buffer.from(curEpochId, 'hex'), INFO_DEK_WRAP);
      const localErrors = [];
      const link = decryptLinkForEpoch(curVaultId, curEpochId, curEpochNo, wk, linkEntries, localErrors);
      zeroBuffer(wk);
      if (!link) {
        zeroBuffer(curVmk);
        break;
      }
      const nextEpochId = link.prev_epoch_id;
      if (visited.has(nextEpochId)) {
        zeroBuffer(curVmk);
        break;
      }
      visited.add(nextEpochId);
      const nextVmk = Buffer.from(link.prev_vmk, 'hex');
      zeroBuffer(curVmk);
      if (nextEpochId === targetEpochId) {
        return {
          vault_id: curVaultId,
          epoch_id: nextEpochId,
          epoch_no: link.epoch_no - 1 >= 1 ? link.epoch_no - 1 : null,
          vmk: nextVmk,
          created_at: null,
          key_ids: new Set(),
          paths: [],
          via_link: true,
        };
      }
      curEpochId = nextEpochId;
      curEpochNo = link.epoch_no - 1 >= 1 ? link.epoch_no - 1 : null;
      curVmk = nextVmk;
    }
  }
  return null;
}

// --- 階層と出力パス計画 ---

/**
 * ライブフォルダーの親子グラフを解析し、循環・欠損親・削除親・ファイル親を迷子（_orphans）へ隔離する。
 */
function buildFolderPlan(itemStates) {
  const liveFolders = new Map();
  for (const state of itemStates.values()) {
    const rep = state.representative;
    if (rep.kind === 'folder' && !rep.deleted) {
      liveFolders.set(state.item_id, state);
    }
  }

  // 循環に含まれるフォルダーを特定
  const cycleMembers = new Set();
  for (const startId of liveFolders.keys()) {
    if (cycleMembers.has(startId)) continue;
    const pathIndex = new Map();
    const trail = [];
    let cur = startId;
    while (cur !== null && liveFolders.has(cur)) {
      if (pathIndex.has(cur)) {
        const loopStart = pathIndex.get(cur);
        for (let i = loopStart; i < trail.length; i++) {
          cycleMembers.add(trail[i]);
        }
        break;
      }
      if (cycleMembers.has(cur)) {
        break;
      }
      pathIndex.set(cur, trail.length);
      trail.push(cur);
      cur = liveFolders.get(cur).representative.parent_id;
    }
  }

  // 各ライブフォルダーの実効親と迷子理由を決定（循環メンバーは ORPHAN_ROOT へ切断するため必ず非循環）
  const effectiveParent = new Map(); // folder item_id -> VAULT_ROOT_KEY | ORPHAN_ROOT_KEY | parent folder item_id
  const orphanReason = new Map(); // folder item_id -> string | null

  for (const [fId, state] of liveFolders.entries()) {
    const pid = state.representative.parent_id;
    if (cycleMembers.has(fId)) {
      effectiveParent.set(fId, ORPHAN_ROOT_KEY);
      orphanReason.set(fId, 'cycle');
    } else if (pid === null) {
      effectiveParent.set(fId, VAULT_ROOT_KEY);
      orphanReason.set(fId, null);
    } else if (liveFolders.has(pid)) {
      effectiveParent.set(fId, pid);
      orphanReason.set(fId, null);
    } else {
      effectiveParent.set(fId, ORPHAN_ROOT_KEY);
      orphanReason.set(fId, classifyMissingParent(pid, itemStates));
    }
  }

  // 循環メンバー配下にあるフォルダーも迷子扱いとしてマーク（パスは _orphans/<循環フォルダー>/...）
  const isUnderOrphan = new Map();
  function checkUnderOrphan(fId) {
    if (isUnderOrphan.has(fId)) return isUnderOrphan.get(fId);
    const ep = effectiveParent.get(fId);
    let result = false;
    if (ep === ORPHAN_ROOT_KEY) {
      result = true;
    } else if (ep !== VAULT_ROOT_KEY && ep !== undefined) {
      result = checkUnderOrphan(ep);
    }
    isUnderOrphan.set(fId, result);
    return result;
  }
  for (const fId of liveFolders.keys()) {
    checkUnderOrphan(fId);
  }

  return { liveFolders, cycleMembers, effectiveParent, orphanReason, isUnderOrphan };
}

function classifyMissingParent(parentId, itemStates) {
  const parentState = itemStates.get(parentId);
  if (!parentState) return 'missing_parent';
  if (parentState.representative.deleted) return 'deleted_parent';
  if (parentState.representative.kind !== 'folder') return 'non_folder_parent';
  return 'missing_parent';
}

function resolveRevisionParent(rev, folderPlan, itemStates) {
  if (rev.parent_id === null) {
    return { parentKey: VAULT_ROOT_KEY, isOrphan: false, orphanReason: null };
  }
  if (rev.parent_id === rev.item_id) {
    return { parentKey: ORPHAN_ROOT_KEY, isOrphan: true, orphanReason: 'cycle' };
  }
  if (folderPlan.liveFolders.has(rev.parent_id)) {
    const underOrphan = folderPlan.isUnderOrphan.get(rev.parent_id) === true;
    return {
      parentKey: rev.parent_id,
      isOrphan: underOrphan,
      orphanReason: underOrphan ? 'ancestor_orphan' : null,
    };
  }
  return {
    parentKey: ORPHAN_ROOT_KEY,
    isOrphan: true,
    orphanReason: classifyMissingParent(rev.parent_id, itemStates),
  };
}

/**
 * 同名衝突を大文字小文字無視で回避しつつ、安全な名前を割り当てる。
 */
function createNameAllocator() {
  const usedByDir = new Map(); // dirKey -> Set<lowercaseName>

  function getSet(dirKey) {
    let set = usedByDir.get(dirKey);
    if (!set) {
      set = new Set();
      usedByDir.set(dirKey, set);
    }
    return set;
  }

  function reserveExact(dirKey, exactName) {
    getSet(dirKey).add(exactName.toLowerCase());
  }

  function allocate(dirKey, rawName, { isFile, suffixTag = null }) {
    const used = getSet(dirKey);
    const base = sanitizeName(rawName, 160);
    const { stem, ext } = isFile ? splitStemExt(base) : { stem: base, ext: '' };

    const taggedStem = suffixTag ? `${stem} (${suffixTag})` : stem;
    let candidate = sanitizeName(`${taggedStem}${ext}`, 220);
    if (!used.has(candidate.toLowerCase())) {
      used.add(candidate.toLowerCase());
      return candidate;
    }

    let n = 2;
    while (true) {
      candidate = sanitizeName(`${taggedStem} (${n})${ext}`, 220);
      if (!used.has(candidate.toLowerCase())) {
        used.add(candidate.toLowerCase());
        return candidate;
      }
      n += 1;
    }
  }

  return { reserveExact, allocate };
}

/**
 * 全フォルダーと書き出し対象版の相対パスを決定する（--list でも --out でも共通に使う）。
 */
function buildRecoveryPlan(itemStates, allRevisions) {
  const folderPlan = buildFolderPlan(itemStates);
  const allocator = createNameAllocator();

  // 迷子が 1 つでも存在するか先に判定
  let hasAnyOrphan = false;
  for (const fId of folderPlan.liveFolders.keys()) {
    if (folderPlan.effectiveParent.get(fId) === ORPHAN_ROOT_KEY) {
      hasAnyOrphan = true;
      break;
    }
  }
  if (!hasAnyOrphan) {
    for (const state of itemStates.values()) {
      const revsToCheck = allRevisions ? state.allRevs : state.distinctTips;
      for (const rev of revsToCheck) {
        if (rev.deleted) continue;
        const p = resolveRevisionParent(rev, folderPlan, itemStates);
        if (p.parentKey === ORPHAN_ROOT_KEY) {
          hasAnyOrphan = true;
          break;
        }
      }
      if (hasAnyOrphan) break;
    }
  }

  if (hasAnyOrphan) {
    allocator.reserveExact(VAULT_ROOT_KEY, ORPHAN_DIR_NAME);
  }

  // フォルダーの深さを計算して浅い順にパスを割り当て
  const folderDepth = new Map();
  function getDepth(fId) {
    if (folderDepth.has(fId)) return folderDepth.get(fId);
    const ep = folderPlan.effectiveParent.get(fId);
    const d = ep === VAULT_ROOT_KEY || ep === ORPHAN_ROOT_KEY ? 0 : getDepth(ep) + 1;
    folderDepth.set(fId, d);
    return d;
  }
  const sortedFolderIds = [...folderPlan.liveFolders.keys()].sort((a, b) => {
    const da = getDepth(a);
    const db = getDepth(b);
    if (da !== db) return da - db;
    const na = folderPlan.liveFolders.get(a).representative.name;
    const nb = folderPlan.liveFolders.get(b).representative.name;
    if (na !== nb) return na < nb ? -1 : 1;
    return a < b ? -1 : 1;
  });

  const dirRelPathByKey = new Map();
  dirRelPathByKey.set(VAULT_ROOT_KEY, '');
  dirRelPathByKey.set(ORPHAN_ROOT_KEY, ORPHAN_DIR_NAME);

  const plannedFolders = [];
  if (hasAnyOrphan) {
    plannedFolders.push({
      item_id: null,
      rev_id: null,
      relPath: ORPHAN_DIR_NAME,
      original_name: ORPHAN_DIR_NAME,
      is_orphan_root: true,
      is_orphan: true,
      orphan_reason: 'orphan_container',
      is_branch: false,
    });
  }

  for (const fId of sortedFolderIds) {
    const state = folderPlan.liveFolders.get(fId);
    const rep = state.representative;
    const parentKey = folderPlan.effectiveParent.get(fId);
    const parentRel = dirRelPathByKey.get(parentKey);
    const safeName = allocator.allocate(parentKey, rep.name, { isFile: false });
    const relPath = parentRel ? `${parentRel}/${safeName}` : safeName;
    dirRelPathByKey.set(fId, relPath);
    plannedFolders.push({
      item_id: fId,
      rev_id: rep.rev_id,
      relPath,
      original_name: rep.name,
      is_orphan_root: false,
      is_orphan: folderPlan.isUnderOrphan.get(fId) === true,
      orphan_reason: folderPlan.orphanReason.get(fId) || (folderPlan.isUnderOrphan.get(fId) ? 'ancestor_orphan' : null),
      is_branch: false,
    });
  }

  // 分岐したフォルダーの副先端や、全ファイルの先端・過去版を計画
  const plannedFiles = [];
  const sortedItems = [...itemStates.values()].sort((a, b) => (a.item_id < b.item_id ? -1 : 1));

  for (const state of sortedItems) {
    // 1. 先端（分岐時は全先端）
    for (let idx = 0; idx < state.distinctTips.length; idx++) {
      const tip = state.distinctTips[idx];
      if (tip.deleted) continue;

      if (tip.kind === 'folder') {
        if (idx === 0) continue; // 代表先端は上で割り当て済み
        const pInfo = resolveRevisionParent(tip, folderPlan, itemStates);
        const parentRel = dirRelPathByKey.get(pInfo.parentKey) ?? ORPHAN_DIR_NAME;
        const safeName = allocator.allocate(pInfo.parentKey, tip.name, {
          isFile: false,
          suffixTag: `conflict-${tip.rev_id.slice(0, 8)}`,
        });
        const relPath = parentRel ? `${parentRel}/${safeName}` : safeName;
        plannedFolders.push({
          item_id: tip.item_id,
          rev_id: tip.rev_id,
          relPath,
          original_name: tip.name,
          is_orphan_root: false,
          is_orphan: pInfo.isOrphan,
          orphan_reason: pInfo.orphanReason,
          is_branch: true,
        });
        continue;
      }

      // kind === 'file'
      const pInfo = resolveRevisionParent(tip, folderPlan, itemStates);
      const parentRel = dirRelPathByKey.get(pInfo.parentKey) ?? ORPHAN_DIR_NAME;
      const suffixTag = idx === 0 ? null : `conflict-${tip.rev_id.slice(0, 8)}`;
      const safeName = allocator.allocate(pInfo.parentKey, tip.name, {
        isFile: true,
        suffixTag,
      });
      const relPath = parentRel ? `${parentRel}/${safeName}` : safeName;
      plannedFiles.push({
        item_id: tip.item_id,
        rev_id: tip.rev_id,
        rev: tip,
        relPath,
        original_name: tip.name,
        is_tip: true,
        is_representative: idx === 0,
        is_branch: state.isBranched,
        is_orphan: pInfo.isOrphan,
        orphan_reason: pInfo.orphanReason,
      });
    }

    // 2. --all-revisions 時は先端以外の残存版も書き出す
    if (allRevisions) {
      for (const hist of state.historicalRevs) {
        if (hist.deleted || hist.kind !== 'file') continue;
        const pInfo = resolveRevisionParent(hist, folderPlan, itemStates);
        const parentRel = dirRelPathByKey.get(pInfo.parentKey) ?? ORPHAN_DIR_NAME;
        const safeName = allocator.allocate(pInfo.parentKey, hist.name, {
          isFile: true,
          suffixTag: `rev-${hist.rev_id.slice(0, 8)}`,
        });
        const relPath = parentRel ? `${parentRel}/${safeName}` : safeName;
        plannedFiles.push({
          item_id: hist.item_id,
          rev_id: hist.rev_id,
          rev: hist,
          relPath,
          original_name: hist.name,
          is_tip: false,
          is_representative: false,
          is_branch: false,
          is_orphan: pInfo.isOrphan,
          orphan_reason: pInfo.orphanReason,
        });
      }
    }
  }

  return { folderPlan, dirRelPathByKey, plannedFolders, plannedFiles, hasAnyOrphan };
}

// --- 断片の結合と検証 ---

function assembleAndVerifyFile(content, dataByObjectId, wk, errors) {
  const chunks = [];
  let totalLen = 0;

  for (const seg of content.segments) {
    const candidates = dataByObjectId.get(seg.id);
    if (!candidates || candidates.length === 0) {
      return { ok: false, reason: `断片が見つかりません: ${seg.id}` };
    }

    let decryptedSeg = null;
    const segErrors = [];
    for (const cand of candidates) {
      let buf;
      try {
        buf = fs.readFileSync(cand.fullPath);
      } catch (err) {
        segErrors.push({ path: cand.relPath, reason: `断片読み取り失敗: ${err.message}` });
        continue;
      }
      const parsed = parseContainerBuffer(buf);
      if (!parsed.ok) {
        segErrors.push({ path: cand.relPath, reason: parsed.reason });
        continue;
      }
      if (parsed.header.type !== 'data' || parsed.header.object_id !== seg.id) {
        segErrors.push({ path: cand.relPath, reason: '断片ヘッダーの object_id が一致しません' });
        continue;
      }
      const dec = decryptEnvelopeContainer(parsed, wk);
      if (!dec.ok) {
        segErrors.push({ path: cand.relPath, reason: `断片 ${seg.id}: ${dec.reason}` });
        continue;
      }
      if (dec.plaintext.length < 1 || dec.plaintext.length > MAX_DATA_SEGMENT_LEN) {
        segErrors.push({
          path: cand.relPath,
          reason: `断片 ${seg.id} の長さが仕様範囲外です（${dec.plaintext.length} バイト）`,
        });
        continue;
      }
      if (dec.plaintext.length !== seg.size) {
        segErrors.push({
          path: cand.relPath,
          reason: `断片 ${seg.id} の長さが一致しません（期待 ${seg.size}、実際 ${dec.plaintext.length}）`,
        });
        continue;
      }
      decryptedSeg = dec.plaintext;
      break;
    }

    for (const e of segErrors) {
      errors.push(e);
    }

    if (!decryptedSeg) {
      return { ok: false, reason: `断片 ${seg.id} の復号・検証に失敗しました` };
    }
    chunks.push(decryptedSeg);
    totalLen += decryptedSeg.length;
  }

  const fullData = chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, totalLen);
  if (fullData.length !== content.size) {
    return {
      ok: false,
      reason: `ファイル全体の長さが一致しません（期待 ${content.size}、実際 ${fullData.length}）`,
    };
  }
  const actualHash = createHash('sha256').update(fullData).digest('hex');
  if (actualHash !== content.sha256) {
    return {
      ok: false,
      reason: `SHA-256 が一致しません（期待 ${content.sha256}、実際 ${actualHash}）`,
    };
  }
  return { ok: true, data: fullData, sha256: actualHash };
}

// --- メイン復旧パイプライン ---

export function recoverVault({
  vaultDir,
  mode, // 'list' | 'export'
  outDir = null,
  allRevisions = false,
  requestedEpochId = null,
  password,
}) {
  const errors = [];
  const warnings = [];

  const scan = scanVault(vaultDir);
  errors.push(...scan.errors);

  const keyRes = openVaultKeys(scan, password, requestedEpochId, errors, warnings);
  if (!keyRes.ok) {
    return {
      ok: false,
      exitCode: 2,
      error: keyRes.reason,
      errors,
      warnings,
    };
  }

  const selected = keyRes.selected;
  const vaultId = selected.vault_id;
  const epochId = selected.epoch_id;
  const epochNo = selected.epoch_no;
  const wk = deriveKey(selected.vmk, Buffer.from(epochId, 'hex'), INFO_DEK_WRAP);

  try {
    // 対象世代フォルダー直下に別 vault_id や別 epoch_id のファイルが混入していないか検査
    const epochDirPrefix = `${epochId}/`;
    for (const entry of [...scan.metaEntries, ...scan.dataEntries, ...scan.linkEntries]) {
      if (entry.relPath.startsWith(epochDirPrefix)) {
        if (entry.header.vault_id !== vaultId || entry.header.epoch_id !== epochId) {
          errors.push({
            path: entry.relPath,
            reason: `対象世代フォルダー内に別金庫または別世代のファイルが混入しています（vault_id=${entry.header.vault_id}, epoch_id=${entry.header.epoch_id}）`,
          });
        }
      }
    }

    // 1. link.enc の検証（2 世代目以降）
    const linkInfo = decryptLinkForEpoch(vaultId, epochId, epochNo, wk, scan.linkEntries, errors);
    if (epochNo !== null && epochNo >= 2 && !linkInfo) {
      errors.push({
        path: `${epochId}/link.enc`,
        reason: '2 世代目以降ですが、有効な link.enc が見つかりません',
      });
    }

    // 2. 対象世代の版ファイル（meta）を rev_id ごとに復号・検証
    const metaByRevId = new Map();
    for (const entry of scan.metaEntries) {
      if (entry.header.vault_id !== vaultId || entry.header.epoch_id !== epochId) continue;
      let arr = metaByRevId.get(entry.header.rev_id);
      if (!arr) {
        arr = [];
        metaByRevId.set(entry.header.rev_id, arr);
      }
      arr.push(entry);
    }

    const decryptedRevs = [];
    const decryptedRevIds = new Set();
    for (const [revId, candidates] of metaByRevId.entries()) {
      let validMeta = null;
      const candErrors = [];
      for (const cand of candidates) {
        let buf;
        try {
          buf = fs.readFileSync(cand.fullPath);
        } catch (err) {
          candErrors.push({ path: cand.relPath, reason: `版ファイル読み取り失敗: ${err.message}` });
          continue;
        }
        const parsed = parseContainerBuffer(buf);
        if (!parsed.ok) {
          candErrors.push({ path: cand.relPath, reason: parsed.reason });
          continue;
        }
        if (parsed.header.type !== 'meta' || parsed.header.rev_id !== revId) {
          candErrors.push({ path: cand.relPath, reason: '版ファイルのヘッダー rev_id が一致しません' });
          continue;
        }
        const dec = decryptEnvelopeContainer(parsed, wk);
        if (!dec.ok) {
          candErrors.push({ path: cand.relPath, reason: dec.reason });
          continue;
        }
        const jsonRes = parsePaddedJson(dec.plaintext);
        if (!jsonRes.ok) {
          candErrors.push({ path: cand.relPath, reason: jsonRes.reason });
          continue;
        }
        const valRes = validateMetaPayload(parsed.header, jsonRes.value);
        if (!valRes.ok) {
          candErrors.push({ path: cand.relPath, reason: valRes.reason });
          continue;
        }
        validMeta = valRes.meta;
        break;
      }
      for (const e of candErrors) {
        errors.push(e);
      }
      if (validMeta) {
        decryptedRevs.push(validMeta);
        decryptedRevIds.add(revId);
      }
    }

    // 3. 対象世代の断片ファイル（data）を object_id で索引化
    const dataByObjectId = new Map();
    for (const entry of scan.dataEntries) {
      if (entry.header.vault_id !== vaultId || entry.header.epoch_id !== epochId) continue;
      let arr = dataByObjectId.get(entry.header.object_id);
      if (!arr) {
        arr = [];
        dataByObjectId.set(entry.header.object_id, arr);
      }
      arr.push(entry);
    }

    // 4. 先端・分岐・階層解決
    const itemStates = resolveItemStates(decryptedRevs);

    // link.enc の items（{item_id: vv}）完備性チェック
    if (linkInfo) {
      for (const [reqItemId, reqVv] of Object.entries(linkInfo.items)) {
        const state = itemStates.get(reqItemId);
        if (!state) {
          errors.push({
            path: `${epochId}/link.enc`,
            reason: `link.enc に記載された項目 ${reqItemId} が見つかりません（同期未完了または欠損）`,
          });
          continue;
        }
        const maxVv = mergeVvMax(state.allRevs);
        if (!vvAtLeast(maxVv, reqVv)) {
          errors.push({
            path: `${epochId}/link.enc`,
            reason: `link.enc に記載された項目 ${reqItemId} の版が不足しています（同期未完了または欠損）`,
          });
        }
      }
    }

    const plan = buildRecoveryPlan(itemStates, allRevisions);

    // 統計集計
    let liveFiles = 0;
    let liveFolders = 0;
    let deletedItems = 0;
    let branchedItems = 0;
    let orphanItems = 0;

    const itemList = [];
    const sortedItems = [...itemStates.values()].sort((a, b) => (a.item_id < b.item_id ? -1 : 1));
    for (const state of sortedItems) {
      const rep = state.representative;
      if (state.isBranched) branchedItems += 1;
      if (rep.deleted) {
        deletedItems += 1;
      } else if (rep.kind === 'folder') {
        liveFolders += 1;
      } else {
        liveFiles += 1;
      }

      const repPlanFile = plan.plannedFiles.find(
        (f) => f.item_id === state.item_id && f.rev_id === rep.rev_id,
      );
      const repPlanFolder = plan.plannedFolders.find(
        (f) => f.item_id === state.item_id && f.rev_id === rep.rev_id,
      );
      const isOrphan = repPlanFile
        ? repPlanFile.is_orphan
        : repPlanFolder
          ? repPlanFolder.is_orphan
          : false;
      if (!rep.deleted && isOrphan) orphanItems += 1;

      const repPath = repPlanFile
        ? repPlanFile.relPath
        : repPlanFolder
          ? repPlanFolder.relPath
          : sanitizeName(rep.name);

      // list モードでも参照断片の欠損を事前チェック
      const missingSegments = [];
      for (const tip of state.distinctTips) {
        if (!tip.deleted && tip.content) {
          for (const seg of tip.content.segments) {
            if (!dataByObjectId.has(seg.id)) {
              missingSegments.push(seg.id);
              if (mode === 'list') {
                errors.push({
                  path: `${epochId}/data/${seg.id.slice(0, 2)}/${seg.id}.enc`,
                  reason: `項目 ${repPath}（版 ${tip.rev_id}）の断片 ${seg.id} が見つかりません`,
                });
              }
            }
          }
        }
      }

      itemList.push({
        item_id: state.item_id,
        kind: rep.kind,
        name: rep.name,
        path: repPath,
        deleted: rep.deleted,
        branched: state.isBranched,
        orphan: isOrphan,
        tip_count: state.distinctTips.length,
        revision_count: state.allRevs.length,
        size: rep.content ? rep.content.size : null,
        sha256: rep.content ? rep.content.sha256 : null,
        modified_at: rep.modified_at,
        representative_rev_id: rep.rev_id,
        tips: state.distinctTips.map((t) => ({
          rev_id: t.rev_id,
          name: t.name,
          parent_id: t.parent_id,
          deleted: t.deleted,
          modified_at: t.modified_at,
          size: t.content ? t.content.size : null,
          sha256: t.content ? t.content.sha256 : null,
        })),
        missing_segments: missingSegments,
      });
    }

    if (mode === 'list') {
      const exitCode = errors.length > 0 ? 1 : 0;
      const result = {
        mode: 'list',
        vault_id: vaultId,
        epoch_id: epochId,
        epoch_no: epochNo,
        link: linkInfo
          ? {
              epoch_no: linkInfo.epoch_no,
              prev_epoch_id: linkInfo.prev_epoch_id,
              items_count: Object.keys(linkInfo.items).length,
            }
          : null,
        items: itemList,
        summary: {
          total_items: itemStates.size,
          live_files: liveFiles,
          live_folders: liveFolders,
          deleted_items: deletedItems,
          branched_items: branchedItems,
          orphan_items: orphanItems,
          total_revisions: decryptedRevs.length,
          errors: errors.length,
          warnings: warnings.length,
        },
        errors,
        warnings,
        exit_code: exitCode,
      };
      if (allRevisions) {
        result.revisions = decryptedRevs.map((r) => ({
          item_id: r.item_id,
          rev_id: r.rev_id,
          kind: r.kind,
          name: r.name,
          parent_id: r.parent_id,
          deleted: r.deleted,
          modified_at: r.modified_at,
          size: r.content ? r.content.size : null,
          sha256: r.content ? r.content.sha256 : null,
        }));
      }
      return { ok: true, exitCode, result };
    }

    // --- mode === 'export' ---
    const resolvedOut = path.resolve(outDir);
    fs.mkdirSync(resolvedOut, { recursive: true });

    const createdFolders = [];
    for (const folder of plan.plannedFolders) {
      const destDir = assertInsideDir(resolvedOut, path.join(resolvedOut, ...folder.relPath.split('/')));
      try {
        fs.mkdirSync(destDir, { recursive: true });
        createdFolders.push({
          item_id: folder.item_id,
          rev_id: folder.rev_id,
          path: folder.relPath,
          original_name: folder.original_name,
          is_orphan: folder.is_orphan,
          is_branch: folder.is_branch,
        });
      } catch (err) {
        errors.push({ path: folder.relPath, reason: `フォルダー作成失敗: ${err.message}` });
      }
    }

    const writtenFiles = [];
    const failedRevisions = [];

    for (const fPlan of plan.plannedFiles) {
      const assembled = assembleAndVerifyFile(fPlan.rev.content, dataByObjectId, wk, errors);
      if (!assembled.ok) {
        failedRevisions.push({
          item_id: fPlan.item_id,
          rev_id: fPlan.rev_id,
          path: fPlan.relPath,
          reason: assembled.reason,
        });
        errors.push({ path: fPlan.relPath, reason: `版 ${fPlan.rev_id}: ${assembled.reason}` });
        continue;
      }

      const destPath = assertInsideDir(resolvedOut, path.join(resolvedOut, ...fPlan.relPath.split('/')));
      try {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, assembled.data, { flag: 'wx' });
        writtenFiles.push({
          item_id: fPlan.item_id,
          rev_id: fPlan.rev_id,
          path: fPlan.relPath,
          original_name: fPlan.original_name,
          size: assembled.data.length,
          sha256: assembled.sha256,
          is_tip: fPlan.is_tip,
          is_branch: fPlan.is_branch,
          is_orphan: fPlan.is_orphan,
        });
      } catch (err) {
        failedRevisions.push({
          item_id: fPlan.item_id,
          rev_id: fPlan.rev_id,
          path: fPlan.relPath,
          reason: `ファイル書き出し失敗: ${err.message}`,
        });
        errors.push({ path: fPlan.relPath, reason: `書き出し失敗: ${err.message}` });
      }
    }

    const exitCode = errors.length > 0 || failedRevisions.length > 0 ? 1 : 0;
    return {
      ok: true,
      exitCode,
      result: {
        mode: 'export',
        vault_id: vaultId,
        epoch_id: epochId,
        epoch_no: epochNo,
        out_dir: resolvedOut,
        link: linkInfo
          ? {
              epoch_no: linkInfo.epoch_no,
              prev_epoch_id: linkInfo.prev_epoch_id,
              items_count: Object.keys(linkInfo.items).length,
            }
          : null,
        written_files: writtenFiles,
        created_folders: createdFolders,
        failed_revisions: failedRevisions,
        summary: {
          total_items: itemStates.size,
          live_files: liveFiles,
          live_folders: liveFolders,
          deleted_items: deletedItems,
          branched_items: branchedItems,
          orphan_items: orphanItems,
          total_revisions: decryptedRevs.length,
          written_files: writtenFiles.length,
          created_folders: createdFolders.length,
          failed_revisions: failedRevisions.length,
          errors: errors.length,
          warnings: warnings.length,
        },
        errors,
        warnings,
        exit_code: exitCode,
      },
    };
  } finally {
    zeroBuffer(wk);
    for (const item of keyRes.openedList) {
      zeroBuffer(item.vmk);
    }
    zeroBuffer(selected.vmk);
  }
}

// --- パスワード入力（非表示 TTY / --password-stdin） ---

async function readPasswordFromStdinLine() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let ended = false;
    process.stdin.on('data', (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const joined = Buffer.concat(chunks);
      const nlIdx = joined.indexOf(0x0a);
      if (nlIdx !== -1 && !ended) {
        ended = true;
        process.stdin.pause();
        const lineBuf = joined.subarray(0, nlIdx);
        const line = lineBuf.toString('utf8').replace(/\r$/, '');
        resolve(line);
      }
    });
    process.stdin.on('end', () => {
      if (ended) return;
      ended = true;
      const joined = Buffer.concat(chunks);
      if (joined.length === 0) {
        reject(new Error('標準入力からパスワードを読み取れませんでした（入力が空です）'));
        return;
      }
      resolve(joined.toString('utf8').replace(/\r?\n$/, ''));
    });
    process.stdin.on('error', (err) => {
      if (!ended) {
        ended = true;
        reject(err);
      }
    });
    process.stdin.resume();
  });
}

async function readPasswordHiddenTty() {
  if (!process.stdin.isTTY) {
    throw new Error(
      '対話端末ではありません。パイプ入力でパスワードを渡す場合は --password-stdin を指定してください',
    );
  }
  return new Promise((resolve, reject) => {
    process.stderr.write('パスワード: ');
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    let buf = '';

    if (typeof stdin.setRawMode === 'function') {
      stdin.setRawMode(true);
    }
    stdin.resume();

    function cleanup() {
      stdin.removeListener('data', onData);
      if (typeof stdin.setRawMode === 'function') {
        stdin.setRawMode(Boolean(wasRaw));
      }
      stdin.pause();
    }

    function onData(chunk) {
      const str = chunk.toString('utf8');
      for (const ch of str) {
        if (ch === '\r' || ch === '\n') {
          cleanup();
          process.stderr.write('\n');
          resolve(buf);
          return;
        }
        if (ch === '\u0003') {
          // Ctrl+C
          cleanup();
          process.stderr.write('\n');
          reject(new Error('入力がキャンセルされました'));
          return;
        }
        if (ch === '\u0004') {
          // Ctrl+D
          cleanup();
          process.stderr.write('\n');
          resolve(buf);
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (buf.length > 0) {
            buf = [...buf].slice(0, -1).join('');
          }
        } else {
          buf += ch;
        }
      }
    }

    stdin.on('data', onData);
  });
}

// --- CLI 引数解析と出力表示 ---

function printUsage(stream = process.stderr) {
  stream.write(
    [
      '使い方:',
      '  node kinko-recover.mjs <金庫のフォルダー> --list [オプション]',
      '  node kinko-recover.mjs <金庫のフォルダー> --out <書き出し先> [オプション]',
      '',
      'オプション:',
      '  --list            金庫の中身を一覧表示する',
      '  --out <dir>       復号したファイルを書き出す先（空または未作成のフォルダー）',
      '  --all-revisions   先端だけでなく、残っている全部の版を書き出す',
      '  --epoch <ID>      世代を指定する（既定は、開けた中で最大の epoch_no）',
      '  --password-stdin  標準入力の 1 行目をパスワードにする',
      '  --json            結果を JSON で出す',
      '  --help, -h        この使い方を表示する',
      '',
      '注意: パスワードはコマンド引数や環境変数では受け取りません。',
      '',
    ].join('\n'),
  );
}

function validateOutDirBeforeOpen(vaultDir, outDir) {
  const realVault = resolveRealPathBestEffort(vaultDir);
  const realOut = resolveRealPathBestEffort(outDir);

  if (isSameOrSubPath(realVault, realOut)) {
    return { ok: false, reason: '書き出し先に金庫のフォルダー自体または金庫の中は指定できません' };
  }

  if (fs.existsSync(outDir)) {
    let stat;
    try {
      stat = fs.lstatSync(outDir);
    } catch (err) {
      return { ok: false, reason: `書き出し先を確認できません: ${err.message}` };
    }
    if (!stat.isDirectory()) {
      return { ok: false, reason: '書き出し先がフォルダーではありません' };
    }
    let entries;
    try {
      entries = fs.readdirSync(outDir);
    } catch (err) {
      return { ok: false, reason: `書き出し先を読み取れません: ${err.message}` };
    }
    if (entries.length > 0) {
      return { ok: false, reason: '書き出し先が空ではありません' };
    }
  }
  return { ok: true };
}

function formatHumanReport(res) {
  const lines = [];
  lines.push(`金庫 ID : ${res.vault_id}`);
  lines.push(`世代 ID : ${res.epoch_id} (epoch_no: ${res.epoch_no ?? '不明'})`);
  if (res.link) {
    lines.push(`前世代  : ${res.link.prev_epoch_id} (link.enc 記載項目数: ${res.link.items_count})`);
  }

  if (res.mode === 'list') {
    lines.push('');
    lines.push(`項目一覧（全 ${res.items.length} 件）:`);
    for (const item of res.items) {
      const tags = [];
      tags.push(item.kind === 'folder' ? 'DIR ' : 'FILE');
      if (item.deleted) tags.push('削除済み');
      if (item.branched) tags.push(`分岐:${item.tip_count}先端`);
      if (item.orphan) tags.push('迷子');
      if (item.missing_segments.length > 0) tags.push(`断片欠損:${item.missing_segments.length}`);
      const sizeStr = item.size !== null ? `${item.size} B` : '-';
      lines.push(`  [${tags.join(' / ')}] ${item.path} (${sizeStr}, 版数=${item.revision_count})`);
    }
    lines.push('');
    lines.push(
      `集計: ファイル ${res.summary.live_files} 件 / フォルダー ${res.summary.live_folders} 件 / 削除済み ${res.summary.deleted_items} 件 / 分岐 ${res.summary.branched_items} 件 / 迷子 ${res.summary.orphan_items} 件 / 総版数 ${res.summary.total_revisions} 件`,
    );
  } else {
    lines.push(`書き出し先: ${res.out_dir}`);
    lines.push('');
    lines.push(
      `復旧結果: 書き出し成功 ${res.summary.written_files} ファイル / フォルダー作成 ${res.summary.created_folders} 件 / 失敗 ${res.summary.failed_revisions} 件 / 分岐 ${res.summary.branched_items} 件 / 迷子 ${res.summary.orphan_items} 件 / 削除済み ${res.summary.deleted_items} 件`,
    );
  }

  if (res.warnings.length > 0) {
    lines.push('');
    lines.push(`警告（${res.warnings.length} 件）:`);
    for (const w of res.warnings) {
      lines.push(`  - ${w}`);
    }
  }

  if (res.errors.length > 0) {
    lines.push('');
    lines.push(`エラー・読み飛ばし（${res.errors.length} 件）:`);
    for (const e of res.errors) {
      lines.push(`  - ${e.path}: ${e.reason}`);
    }
  }

  return lines.join('\n') + '\n';
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      args: process.argv.slice(2),
      allowPositionals: true,
      strict: true,
      options: {
        list: { type: 'boolean', default: false },
        out: { type: 'string' },
        'all-revisions': { type: 'boolean', default: false },
        epoch: { type: 'string' },
        'password-stdin': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (err) {
    process.stderr.write(`引数の誤り: ${err.message}\n`);
    printUsage(process.stderr);
    process.exit(2);
  }

  const { values, positionals } = parsed;
  if (values.help) {
    printUsage(process.stdout);
    process.exit(0);
  }

  const jsonMode = Boolean(values.json);
  const failUsage = (message) => {
    if (jsonMode) {
      process.stdout.write(JSON.stringify({ ok: false, exit_code: 2, error: message }, null, 2) + '\n');
    } else {
      process.stderr.write(`エラー: ${message}\n`);
    }
    process.exit(2);
  };

  if (positionals.length !== 1) {
    failUsage('金庫のフォルダーを 1 つ指定してください');
  }
  const vaultDir = positionals[0];

  const hasList = Boolean(values.list);
  const hasOut = values.out !== undefined;
  if (hasList === hasOut) {
    failUsage('--list または --out <書き出し先> のどちらか一方を指定してください');
  }
  if (hasOut && values.out.trim() === '') {
    failUsage('--out に書き出し先のパスを指定してください');
  }

  let requestedEpochId = null;
  if (values.epoch !== undefined) {
    if (!isHex32(values.epoch)) {
      failUsage('--epoch には小文字 16 進 32 文字の世代 ID を指定してください');
    }
    requestedEpochId = values.epoch;
  }

  // 金庫フォルダーの存在確認
  let vaultStat;
  try {
    vaultStat = fs.statSync(vaultDir);
  } catch {
    failUsage(`金庫のフォルダーが見つかりません: ${vaultDir}`);
  }
  if (!vaultStat.isDirectory()) {
    failUsage(`金庫のパスがフォルダーではありません: ${vaultDir}`);
  }

  // 書き出し先の事前検証（パスワード入力前に誤りを弾く）
  if (hasOut) {
    const outCheck = validateOutDirBeforeOpen(vaultDir, values.out);
    if (!outCheck.ok) {
      failUsage(outCheck.reason);
    }
  }

  let password;
  try {
    password = values['password-stdin']
      ? await readPasswordFromStdinLine()
      : await readPasswordHiddenTty();
  } catch (err) {
    failUsage(err.message);
  }

  const outcome = recoverVault({
    vaultDir,
    mode: hasList ? 'list' : 'export',
    outDir: hasOut ? values.out : null,
    allRevisions: Boolean(values['all-revisions']),
    requestedEpochId,
    password,
  });

  if (!outcome.ok) {
    if (jsonMode) {
      process.stdout.write(
        JSON.stringify(
          {
            ok: false,
            exit_code: outcome.exitCode,
            error: outcome.error,
            errors: outcome.errors,
            warnings: outcome.warnings,
          },
          null,
          2,
        ) + '\n',
      );
    } else {
      process.stderr.write(`エラー: ${outcome.error}\n`);
      if (outcome.errors.length > 0) {
        process.stderr.write(`詳細（${outcome.errors.length} 件）:\n`);
        for (const e of outcome.errors) {
          process.stderr.write(`  - ${e.path}: ${e.reason}\n`);
        }
      }
    }
    process.exit(outcome.exitCode);
  }

  // 出力先がパイプだと書き込みが後から終わるため、全部出てから終わる（長い一覧が途中で切れない）
  const report = jsonMode ? JSON.stringify(outcome.result, null, 2) + '\n' : formatHumanReport(outcome.result);
  await new Promise((resolve) => process.stdout.write(report, resolve));
  process.exit(outcome.exitCode);
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  main().catch((err) => {
    process.stderr.write(`予期しないエラー: ${err?.message ?? String(err)}\n`);
    process.exit(2);
  });
}
