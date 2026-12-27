/**
 * Kinko Vault 独立復旧 CLI の検証試験（node --test）
 *
 * FORMAT.md のみを読んで独自に書いた暗号化側（TestVaultBuilder）で金庫を生成し、
 * tools/kinko-recover.mjs を子プロセス実行して復旧結果・耐改ざん性・安全化を検証する。
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  argon2Sync,
  createCipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.join(__dirname, 'kinko-recover.mjs');
const FIXTURE_DIR = path.join(__dirname, 'recover-fixture');

// テスト高速化用（仕様の許容下限: m_kib=19456, t=1, p=1, v=19）
const FAST_KDF = { v: 19, m_kib: 19456, t: 1, p: 1 };
const DEFAULT_KDF = { v: 19, m_kib: 65536, t: 3, p: 1 };

// ============================================================
// FORMAT.md 準拠の独立暗号化器（試験用金庫作成器）
// ============================================================

function randHex(bytes) {
  return randomBytes(bytes).toString('hex');
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function hkdf32(ikm, saltHex, infoStr) {
  return Buffer.from(
    hkdfSync('sha256', ikm, Buffer.from(saltHex, 'hex'), Buffer.from(infoStr, 'utf8'), 32),
  );
}

function aesGcmEncrypt(key, plaintext, aad) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([nonce, ct, tag]);
}

function buildContainerHeader(headerObj) {
  const headerBuf = Buffer.from(JSON.stringify(headerObj), 'utf8');
  const prefix = Buffer.alloc(9);
  prefix.write('KNKO', 0, 'ascii');
  prefix[4] = 0x01;
  prefix.writeUInt32BE(headerBuf.length, 5);
  return Buffer.concat([prefix, headerBuf]);
}

function padJson512(obj) {
  const raw = Buffer.from(JSON.stringify(obj), 'utf8');
  const targetLen = Math.max(512, Math.ceil(raw.length / 512) * 512);
  const padded = Buffer.alloc(targetLen, 0x20);
  raw.copy(padded, 0);
  return padded;
}

function vvDominates(vvA, vvB) {
  let gt = false;
  for (const k of new Set([...Object.keys(vvA), ...Object.keys(vvB)])) {
    const a = vvA[k] ?? 0;
    const b = vvB[k] ?? 0;
    if (a < b) return false;
    if (a > b) gt = true;
  }
  return gt;
}

class TestVaultBuilder {
  constructor(vaultDir, { password, kdfParams = FAST_KDF, vaultId = randHex(16) }) {
    this.vaultDir = vaultDir;
    this.vaultId = vaultId;
    this.kdfParams = kdfParams;
    this.epochs = [];
    this.revisionsByEpoch = new Map(); // epoch_id -> revMeta[]
    this.dataBlobsByEpoch = new Map(); // epoch_id -> Map<object_id, Buffer>
    fs.mkdirSync(path.join(vaultDir, 'keys'), { recursive: true });
    this.currentEpoch = this.createInitialEpoch(password);
  }

  createInitialEpoch(password) {
    const epochId = randHex(16);
    const vmk = randomBytes(32);
    const wk = hkdf32(vmk, epochId, 'kinko/v1/dek-wrap');
    const epoch = {
      epoch_id: epochId,
      epoch_no: 1,
      vmk,
      wk,
      key_ids: [],
    };
    this.epochs.push(epoch);
    this.revisionsByEpoch.set(epochId, []);
    this.dataBlobsByEpoch.set(epochId, new Map());
    this.writeKeyFile(epoch, password, [], this.kdfParams);
    return epoch;
  }

  writeKeyFile(epoch, password, supersedes = [], kdfParams = this.kdfParams, createdAt = Date.now()) {
    const keyId = randHex(16);
    const saltHex = randHex(16);
    const header = {
      format_version: 1,
      suite_id: 1,
      type: 'key',
      vault_id: this.vaultId,
      epoch_id: epoch.epoch_id,
      key_id: keyId,
      epoch_no: epoch.epoch_no,
      kdf: 'argon2id',
      kdf_params: { ...kdfParams },
      salt: saltHex,
      created_at: createdAt,
      supersedes,
    };
    const aad = buildContainerHeader(header);
    const pwBuf = Buffer.from(password.normalize('NFKC'), 'utf8');
    const ikm = argon2Sync('argon2id', {
      message: pwBuf,
      nonce: Buffer.from(saltHex, 'hex'),
      passes: kdfParams.t,
      parallelism: kdfParams.p,
      memory: kdfParams.m_kib,
      tagLength: 32,
    });
    const kek = hkdf32(ikm, this.vaultId, 'kinko/v1/kek');
    const mk = hkdf32(epoch.vmk, epoch.epoch_id, 'kinko/v1/key-mac');

    const wrappedVmk = aesGcmEncrypt(kek, epoch.vmk, aad); // 12 + 32 + 16 = 60 bytes
    const prefixAndWrapped = Buffer.concat([aad, wrappedVmk]);
    const mac = createHmac('sha256', mk).update(prefixAndWrapped).digest(); // 32 bytes
    const fileBuf = Buffer.concat([prefixAndWrapped, mac]);

    const keyPath = path.join(this.vaultDir, 'keys', `${keyId}.enc`);
    fs.writeFileSync(keyPath, fileBuf);
    epoch.key_ids.push(keyId);
    return { keyId, filePath: keyPath };
  }

  writeEnvelope(epoch, header, plaintext, relPath) {
    const aad = buildContainerHeader(header);
    const dek = randomBytes(32);
    const wrappedDek = aesGcmEncrypt(epoch.wk, dek, aad); // 60 bytes
    const encPayload = aesGcmEncrypt(dek, plaintext, aad); // 12 + len + 16
    const fileBuf = Buffer.concat([aad, wrappedDek, encPayload]);
    const fullPath = path.join(this.vaultDir, ...relPath.split('/'));
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, fileBuf);
    return fullPath;
  }

  writeDataSegment(epoch, bytes, objectId = randHex(16)) {
    const header = {
      format_version: 1,
      suite_id: 1,
      type: 'data',
      vault_id: this.vaultId,
      epoch_id: epoch.epoch_id,
      object_id: objectId,
    };
    const relPath = `${epoch.epoch_id}/data/${objectId.slice(0, 2)}/${objectId}.enc`;
    const filePath = this.writeEnvelope(epoch, header, bytes, relPath);
    this.dataBlobsByEpoch.get(epoch.epoch_id).set(objectId, Buffer.from(bytes));
    return { objectId, filePath, relPath };
  }

  writeMeta(epoch, metaObj) {
    const header = {
      format_version: 1,
      suite_id: 1,
      type: 'meta',
      vault_id: this.vaultId,
      epoch_id: epoch.epoch_id,
      rev_id: metaObj.rev_id,
    };
    const relPath = `${epoch.epoch_id}/meta/${metaObj.rev_id.slice(0, 2)}/${metaObj.rev_id}.enc`;
    const filePath = this.writeEnvelope(epoch, header, padJson512(metaObj), relPath);
    this.revisionsByEpoch.get(epoch.epoch_id).push(metaObj);
    return { revId: metaObj.rev_id, filePath, relPath, meta: metaObj };
  }

  /**
   * 項目（ファイルまたはフォルダー）の版を追加する。
   * segments: Buffer[]（ファイル時。空配列なら空ファイル）
   */
  addRevision({
    epoch = this.currentEpoch,
    itemId = randHex(16),
    revId = randHex(16),
    kind = 'file',
    name,
    parentId = null,
    deleted = false,
    createdAt = 1700000000000,
    modifiedAt = 1700000000000,
    deviceId = randHex(8),
    vv,
    parents = [],
    mime = 'application/octet-stream',
    segments = [],
    overrideSha256 = null,
    overrideSegmentOrder = null,
  }) {
    let content = null;
    const writtenSegments = [];
    if (kind === 'file' && !deleted) {
      const segMetaList = [];
      const chunks = [];
      for (const chunk of segments) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
        const seg = this.writeDataSegment(epoch, buf);
        writtenSegments.push(seg);
        segMetaList.push({ id: seg.objectId, size: buf.length });
        chunks.push(buf);
      }
      const full = chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks);
      const finalSegments = overrideSegmentOrder
        ? overrideSegmentOrder.map((idx) => segMetaList[idx])
        : segMetaList;
      content = {
        mime,
        size: full.length,
        sha256: overrideSha256 ?? sha256Hex(full),
        segments: finalSegments,
      };
    }

    const meta = {
      rev_id: revId,
      item_id: itemId,
      kind,
      name,
      parent_id: parentId,
      deleted,
      created_at: createdAt,
      modified_at: modifiedAt,
      device_id: deviceId,
      vv: vv ?? { [deviceId]: 1 },
      parents,
      content,
    };
    const res = this.writeMeta(epoch, meta);
    return { ...res, itemId, writtenSegments };
  }

  /**
   * 仕様の「全再暗号化」手順に従い、新世代を作成して全項目の先端を新 DEK で書き直し link.enc・鍵ファイルを生成する。
   */
  reencryptToNewEpoch(password, createdAt = Date.now()) {
    const prev = this.currentEpoch;
    const newEpochId = randHex(16);
    const newVmk = randomBytes(32);
    const newWk = hkdf32(newVmk, newEpochId, 'kinko/v1/dek-wrap');
    const newEpoch = {
      epoch_id: newEpochId,
      epoch_no: prev.epoch_no + 1,
      vmk: newVmk,
      wk: newWk,
      key_ids: [],
    };
    this.epochs.push(newEpoch);
    this.revisionsByEpoch.set(newEpochId, []);
    this.dataBlobsByEpoch.set(newEpochId, new Map());

    const prevRevs = this.revisionsByEpoch.get(prev.epoch_id);
    const prevData = this.dataBlobsByEpoch.get(prev.epoch_id);

    // 項目ごとに先端を抽出
    const byItem = new Map();
    for (const r of prevRevs) {
      if (!byItem.has(r.item_id)) byItem.set(r.item_id, []);
      byItem.get(r.item_id).push(r);
    }

    const linkItems = {};
    const copiedObjects = new Set();

    // 断片 → 版 の順で書き直す
    const tipsToWrite = [];
    for (const [itemId, revs] of byItem.entries()) {
      const tips = revs.filter((c) => !revs.some((o) => o !== c && vvDominates(o.vv, c.vv)));
      const maxVv = {};
      for (const tip of tips) {
        for (const [dev, val] of Object.entries(tip.vv)) {
          if ((maxVv[dev] ?? 0) < val) maxVv[dev] = val;
        }
        tipsToWrite.push(tip);
      }
      linkItems[itemId] = maxVv;
    }

    // 1. 断片を新 DEK で再暗号化（object_id は不変）
    for (const tip of tipsToWrite) {
      if (tip.content) {
        for (const seg of tip.content.segments) {
          if (!copiedObjects.has(seg.id)) {
            const rawBytes = prevData.get(seg.id);
            this.writeDataSegment(newEpoch, rawBytes, seg.id);
            copiedObjects.add(seg.id);
          }
        }
      }
    }

    // 2. 版を新 DEK で再暗号化（rev_id / item_id / vv は不変）
    for (const tip of tipsToWrite) {
      this.writeMeta(newEpoch, tip);
    }

    // 3. link.enc を書く
    const linkHeader = {
      format_version: 1,
      suite_id: 1,
      type: 'link',
      vault_id: this.vaultId,
      epoch_id: newEpochId,
    };
    const linkPayload = {
      epoch_no: newEpoch.epoch_no,
      prev_epoch_id: prev.epoch_id,
      prev_vmk: prev.vmk.toString('hex'),
      items: linkItems,
      created_at: createdAt,
    };
    const linkPath = this.writeEnvelope(
      newEpoch,
      linkHeader,
      padJson512(linkPayload),
      `${newEpochId}/link.enc`,
    );

    // 4. 鍵ファイルを最後に書いて有効化
    const keyRes = this.writeKeyFile(newEpoch, password, [], this.kdfParams, createdAt);
    this.currentEpoch = newEpoch;
    return { epoch: newEpoch, linkPath, keyRes, linkPayload };
  }
}

// ============================================================
// CLI 実行ヘルパー
// ============================================================

function runCli(args, { stdin = null } = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    input: stdin ?? undefined,
    encoding: 'utf8',
    timeout: 30000,
  });
}

function makeTempDir(prefix = 'kinko-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function listAllFilesRecursive(rootDir) {
  const out = [];
  function walk(dir, rel) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walk(full, r);
      } else {
        out.push({ rel: r, full, sha256: sha256Hex(fs.readFileSync(full)) });
      }
    }
  }
  if (fs.existsSync(rootDir)) walk(rootDir, '');
  return out.sort((a, b) => (a.rel < b.rel ? -1 : 1));
}

function snapshotDir(rootDir) {
  return listAllFilesRecursive(rootDir).map((f) => `${f.rel}:${f.sha256}`);
}

// ============================================================
// 試験ケース
// ============================================================

test('基本復旧: 階層・日本語名・空ファイル・多断片・分岐・削除・--all-revisions・NFKC パスワード・非書き込み保証', () => {
  const tmp = makeTempDir();
  try {
    const vaultDir = path.join(tmp, 'vault');
    const outDir = path.join(tmp, 'out');
    const outAllDir = path.join(tmp, 'out-all');
    const devA = 'aaaaaaaaaaaaaaaa';
    const devB = 'bbbbbbbbbbbbbbbb';

    // 全角パスワードで作成し、半角 NFKC 等価パスワードで復号できることも検証
    const b = new TestVaultBuilder(vaultDir, { password: 'Ｐａｓｓ１２３！' });

    // 階層フォルダー
    const dirProj = b.addRevision({
      kind: 'folder',
      name: 'プロジェクト',
      deviceId: devA,
      vv: { [devA]: 1 },
    });
    const dirSub = b.addRevision({
      kind: 'folder',
      name: '設計書',
      parentId: dirProj.itemId,
      deviceId: devA,
      vv: { [devA]: 1 },
    });

    // 日本語ファイル（2 版あり: rev1 -> rev2）
    const noteItemId = randHex(16);
    const v1Bytes = Buffer.from('# 初版\nこんにちは世界\n', 'utf8');
    const v2Bytes = Buffer.from('# 第2版\n更新された日本語ノート\n', 'utf8');
    const noteRev1 = b.addRevision({
      itemId: noteItemId,
      kind: 'file',
      name: '議事録.md',
      parentId: dirSub.itemId,
      deviceId: devA,
      vv: { [devA]: 1 },
      modifiedAt: 1700000001000,
      mime: 'text/markdown',
      segments: [v1Bytes],
    });
    b.addRevision({
      itemId: noteItemId,
      kind: 'file',
      name: '議事録.md',
      parentId: dirSub.itemId,
      deviceId: devA,
      vv: { [devA]: 2 },
      parents: [noteRev1.revId],
      modifiedAt: 1700000002000,
      mime: 'text/markdown',
      segments: [v2Bytes],
    });

    // 空ファイル
    b.addRevision({
      kind: 'file',
      name: 'empty.txt',
      deviceId: devA,
      vv: { [devA]: 1 },
      mime: 'text/plain',
      segments: [],
    });

    // 3 断片ファイル
    const seg1 = randomBytes(70000);
    const seg2 = randomBytes(65536);
    const seg3 = randomBytes(12345);
    const multiFull = Buffer.concat([seg1, seg2, seg3]);
    b.addRevision({
      kind: 'file',
      name: 'multi.bin',
      deviceId: devA,
      vv: { [devA]: 1 },
      segments: [seg1, seg2, seg3],
    });

    // 分岐した項目（端末 A と端末 B が独立編集）
    const branchItemId = randHex(16);
    const branchBase = b.addRevision({
      itemId: branchItemId,
      kind: 'file',
      name: 'conflict.md',
      deviceId: devA,
      vv: { [devA]: 1 },
      modifiedAt: 1700000001000,
      segments: [Buffer.from('base', 'utf8')],
    });
    const branchABytes = Buffer.from('端末Aの変更', 'utf8');
    const branchBBytes = Buffer.from('端末Bの変更（新しい）', 'utf8');
    b.addRevision({
      itemId: branchItemId,
      kind: 'file',
      name: 'conflict.md',
      deviceId: devA,
      vv: { [devA]: 2 },
      parents: [branchBase.revId],
      modifiedAt: 1700000002000,
      segments: [branchABytes],
    });
    b.addRevision({
      itemId: branchItemId,
      kind: 'file',
      name: 'conflict.md',
      deviceId: devB,
      vv: { [devA]: 1, [devB]: 1 },
      parents: [branchBase.revId],
      modifiedAt: 1700000003000,
      segments: [branchBBytes],
    });

    // 同一内容の 2 先端（分岐扱いせず 1 つにまとまる）
    const sameItemId = randHex(16);
    const sameBytes = Buffer.from('identical-content', 'utf8');
    b.addRevision({
      itemId: sameItemId,
      kind: 'file',
      name: 'same.txt',
      deviceId: devA,
      vv: { [devA]: 1 },
      modifiedAt: 1700000001000,
      segments: [sameBytes],
    });
    b.addRevision({
      itemId: sameItemId,
      kind: 'file',
      name: 'same.txt',
      deviceId: devB,
      vv: { [devB]: 1 },
      modifiedAt: 1700000002000,
      segments: [sameBytes],
    });

    // 削除済み項目（過去版あり）
    const delItemId = randHex(16);
    const delOldBytes = Buffer.from('削除前の内容', 'utf8');
    const delRev1 = b.addRevision({
      itemId: delItemId,
      kind: 'file',
      name: 'gone.md',
      deviceId: devA,
      vv: { [devA]: 1 },
      modifiedAt: 1700000001000,
      segments: [delOldBytes],
    });
    b.addRevision({
      itemId: delItemId,
      kind: 'file',
      name: 'gone.md',
      deleted: true,
      deviceId: devA,
      vv: { [devA]: 2 },
      parents: [delRev1.revId],
      modifiedAt: 1700000002000,
    });

    // 同名ファイル（大文字小文字違い含む）
    const dup1Bytes = Buffer.from('dup-one', 'utf8');
    const dup2Bytes = Buffer.from('dup-two', 'utf8');
    b.addRevision({
      kind: 'file',
      name: 'Dup.md',
      deviceId: devA,
      vv: { [devA]: 1 },
      segments: [dup1Bytes],
    });
    b.addRevision({
      kind: 'file',
      name: 'dup.md',
      deviceId: devA,
      vv: { [devA]: 1 },
      segments: [dup2Bytes],
    });

    const beforeSnap = snapshotDir(vaultDir);

    // 1. --list --json（NFKC 等価の半角パスワードで開く）
    const listRes = runCli([vaultDir, '--list', '--password-stdin', '--json'], {
      stdin: 'Pass123!\n',
    });
    assert.equal(listRes.status, 0, listRes.stderr);
    const listJson = JSON.parse(listRes.stdout);
    assert.equal(listJson.summary.branched_items, 1);
    assert.equal(listJson.summary.deleted_items, 1);
    assert.equal(listJson.summary.errors, 0);

    // 2. --out --json（先端のみ）
    const outRes = runCli([vaultDir, '--out', outDir, '--password-stdin', '--json'], {
      stdin: 'Pass123!\n',
    });
    assert.equal(outRes.status, 0, outRes.stderr);
    const outJson = JSON.parse(outRes.stdout);
    assert.equal(outJson.summary.errors, 0);

    const exported = listAllFilesRecursive(outDir);
    const byRel = new Map(exported.map((f) => [f.rel, f.sha256]));

    assert.equal(byRel.get('プロジェクト/設計書/議事録.md'), sha256Hex(v2Bytes));
    assert.equal(byRel.get('empty.txt'), sha256Hex(Buffer.alloc(0)));
    assert.equal(byRel.get('multi.bin'), sha256Hex(multiFull));
    // 分岐: 新しい modified_at（端末B）が代表として conflict.md、端末A が conflict-<rev8> 付きで書き出される
    assert.equal(byRel.get('conflict.md'), sha256Hex(branchBBytes));
    const conflictExtra = exported.filter((f) => f.rel.startsWith('conflict (conflict-'));
    assert.equal(conflictExtra.length, 1);
    assert.equal(conflictExtra[0].sha256, sha256Hex(branchABytes));
    // 同一内容の 2 先端は 1 ファイルのみ
    const sameFiles = exported.filter((f) => f.rel.startsWith('same'));
    assert.equal(sameFiles.length, 1);
    assert.equal(sameFiles[0].sha256, sha256Hex(sameBytes));
    // 削除済み項目は通常 --out に出ない
    assert.equal(exported.filter((f) => f.rel.startsWith('gone')).length, 0);
    // 同名ファイルは番号付きで両方出る
    const dupHashes = exported
      .filter((f) => f.rel.toLowerCase().startsWith('dup'))
      .map((f) => f.sha256)
      .sort();
    assert.deepEqual(dupHashes, [sha256Hex(dup1Bytes), sha256Hex(dup2Bytes)].sort());

    // 3. --out --all-revisions（過去版と削除前版も復旧される）
    const allRes = runCli(
      [vaultDir, '--out', outAllDir, '--all-revisions', '--password-stdin', '--json'],
      { stdin: 'Pass123!\n' },
    );
    assert.equal(allRes.status, 0, allRes.stderr);
    const allHashes = new Set(listAllFilesRecursive(outAllDir).map((f) => f.sha256));
    assert.ok(allHashes.has(sha256Hex(v1Bytes)), '議事録の初版が書き出されること');
    assert.ok(allHashes.has(sha256Hex(v2Bytes)), '議事録の第2版が書き出されること');
    assert.ok(allHashes.has(sha256Hex(delOldBytes)), '削除済み項目の削除前版が書き出されること');

    // 金庫フォルダーには一切書き込まれていないこと
    assert.deepEqual(snapshotDir(vaultDir), beforeSnap);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('2 世代目（link.enc の items 検証・--epoch 切替・鍵ファイル無し前世代の link 経由オープン・パスワード変更 supersedes）', () => {
  const tmp = makeTempDir();
  try {
    const vaultDir = path.join(tmp, 'vault');
    const devA = '1111111111111111';
    const b = new TestVaultBuilder(vaultDir, { password: 'old-password' });
    const epoch1Id = b.currentEpoch.epoch_id;
    const oldKeyId = b.currentEpoch.key_ids[0];

    const item1 = randHex(16);
    const e1Bytes = Buffer.from('epoch1-data', 'utf8');
    const r1 = b.addRevision({
      itemId: item1,
      kind: 'file',
      name: 'note.md',
      deviceId: devA,
      vv: { [devA]: 1 },
      segments: [e1Bytes],
    });

    // パスワード変更（同一 epoch_id・VMK で supersedes に旧 key_id を記載）
    b.writeKeyFile(b.currentEpoch, 'new-password', [oldKeyId]);

    // 全再暗号化で 2 世代目へ（link.enc は {item_id: vv} 形式）
    const { epoch: epoch2 } = b.reencryptToNewEpoch('new-password');

    // 2 世代目上でさらに更新を追加
    const e2Bytes = Buffer.from('epoch2-updated', 'utf8');
    b.addRevision({
      epoch: epoch2,
      itemId: item1,
      kind: 'file',
      name: 'note.md',
      deviceId: devA,
      vv: { [devA]: 2 },
      parents: [r1.revId],
      segments: [e2Bytes],
    });

    // 既定は最大 epoch_no（2 世代目）を開く（旧パスワード鍵は supersedes 済みなのでエラー 0）
    const out2 = path.join(tmp, 'out2');
    const res2 = runCli([vaultDir, '--out', out2, '--password-stdin', '--json'], {
      stdin: 'new-password\n',
    });
    assert.equal(res2.status, 0, res2.stderr);
    const json2 = JSON.parse(res2.stdout);
    assert.equal(json2.epoch_id, epoch2.epoch_id);
    assert.equal(json2.epoch_no, 2);
    assert.equal(json2.link.prev_epoch_id, epoch1Id);
    assert.equal(sha256Hex(fs.readFileSync(path.join(out2, 'note.md'))), sha256Hex(e2Bytes));

    // --epoch で 1 世代目を直接開く
    const out1 = path.join(tmp, 'out1');
    const res1 = runCli(
      [vaultDir, '--out', out1, '--epoch', epoch1Id, '--password-stdin', '--json'],
      { stdin: 'new-password\n' },
    );
    assert.equal(res1.status, 0, res1.stderr);
    assert.equal(sha256Hex(fs.readFileSync(path.join(out1, 'note.md'))), sha256Hex(e1Bytes));

    // 1 世代目の鍵ファイルを全部消しても、2 世代目の link.enc（prev_vmk）経由で --epoch <epoch1> を開ける
    for (const kId of b.epochs[0].key_ids) {
      fs.unlinkSync(path.join(vaultDir, 'keys', `${kId}.enc`));
    }
    const out1ViaLink = path.join(tmp, 'out1-via-link');
    const res1Link = runCli(
      [vaultDir, '--out', out1ViaLink, '--epoch', epoch1Id, '--password-stdin', '--json'],
      { stdin: 'new-password\n' },
    );
    assert.equal(res1Link.status, 0, res1Link.stderr);
    assert.equal(sha256Hex(fs.readFileSync(path.join(out1ViaLink, 'note.md'))), sha256Hex(e1Bytes));

    // 同期ソフトによるリネーム（ヘッダー ID が正しければ読める）
    const metaDir2 = path.join(vaultDir, epoch2.epoch_id, 'meta');
    const firstSub = fs.readdirSync(metaDir2)[0];
    const firstMetaFile = fs.readdirSync(path.join(metaDir2, firstSub))[0];
    fs.renameSync(
      path.join(metaDir2, firstSub, firstMetaFile),
      path.join(metaDir2, firstSub, `renamed (sync conflict copy).enc`),
    );
    const outRenamed = path.join(tmp, 'out-renamed');
    const resRenamed = runCli([vaultDir, '--out', outRenamed, '--password-stdin', '--json'], {
      stdin: 'new-password\n',
    });
    assert.equal(resRenamed.status, 0, resRenamed.stderr);
    assert.equal(sha256Hex(fs.readFileSync(path.join(outRenamed, 'note.md'))), sha256Hex(e2Bytes));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('名前の安全化（悪意ある name 全種）と親の循環・欠損親・削除親・ファイル親の迷子隔離', () => {
  const tmp = makeTempDir();
  try {
    const vaultDir = path.join(tmp, 'vault');
    const outDir = path.join(tmp, 'out');
    const devA = '2222222222222222';
    const b = new TestVaultBuilder(vaultDir, { password: 'pw' });

    const evilNames = [
      '../../x',
      'CON',
      'con.txt',
      'NUL.md',
      'a/b',
      'a\\b',
      'ctrl\x00\x07\n\r\tname.txt',
      'C:evil',
      'trailing...',
      'space. ',
      '.',
      '..',
    ];
    const expectedByHash = new Map();
    for (let i = 0; i < evilNames.length; i++) {
      const payload = Buffer.from(`evil-payload-${i}:${evilNames[i]}`, 'utf8');
      expectedByHash.set(sha256Hex(payload), evilNames[i]);
      b.addRevision({
        kind: 'file',
        name: evilNames[i],
        deviceId: devA,
        vv: { [devA]: 1 },
        segments: [payload],
      });
    }

    // 親の循環: 2 フォルダー循環（cycA <-> cycB）＋その配下のファイル
    const cycA = randHex(16);
    const cycB = randHex(16);
    b.addRevision({
      itemId: cycA,
      kind: 'folder',
      name: 'CycleA',
      parentId: cycB,
      deviceId: devA,
      vv: { [devA]: 1 },
    });
    b.addRevision({
      itemId: cycB,
      kind: 'folder',
      name: 'CycleB',
      parentId: cycA,
      deviceId: devA,
      vv: { [devA]: 1 },
    });
    const inCycleBytes = Buffer.from('inside-cycle', 'utf8');
    b.addRevision({
      kind: 'file',
      name: 'in-cycle.md',
      parentId: cycA,
      deviceId: devA,
      vv: { [devA]: 1 },
      segments: [inCycleBytes],
    });

    // 自己循環フォルダー（selfDir -> selfDir）と自己循環ファイル
    const selfDir = randHex(16);
    b.addRevision({
      itemId: selfDir,
      kind: 'folder',
      name: 'SelfLoop',
      parentId: selfDir,
      deviceId: devA,
      vv: { [devA]: 1 },
    });
    const selfFileId = randHex(16);
    const selfFileBytes = Buffer.from('self-parent-file', 'utf8');
    b.addRevision({
      itemId: selfFileId,
      kind: 'file',
      name: 'self-file.md',
      parentId: selfFileId,
      deviceId: devA,
      vv: { [devA]: 1 },
      segments: [selfFileBytes],
    });

    // 削除済み親フォルダー配下のファイル
    const delDir = b.addRevision({
      kind: 'folder',
      name: 'DeletedDir',
      deleted: true,
      deviceId: devA,
      vv: { [devA]: 1 },
    });
    const orphanDelBytes = Buffer.from('child-of-deleted-dir', 'utf8');
    b.addRevision({
      kind: 'file',
      name: 'under-deleted.md',
      parentId: delDir.itemId,
      deviceId: devA,
      vv: { [devA]: 1 },
      segments: [orphanDelBytes],
    });

    // 存在しない親 ID 配下のファイル
    const orphanMissingBytes = Buffer.from('missing-parent-file', 'utf8');
    b.addRevision({
      kind: 'file',
      name: 'missing-parent.md',
      parentId: randHex(16),
      deviceId: devA,
      vv: { [devA]: 1 },
      segments: [orphanMissingBytes],
    });

    // ファイル項目を親に持つ項目
    const regularFile = b.addRevision({
      kind: 'file',
      name: 'plain.txt',
      deviceId: devA,
      vv: { [devA]: 1 },
      segments: [Buffer.from('plain', 'utf8')],
    });
    const childOfFileBytes = Buffer.from('child-of-file', 'utf8');
    b.addRevision({
      kind: 'file',
      name: 'under-file.md',
      parentId: regularFile.itemId,
      deviceId: devA,
      vv: { [devA]: 1 },
      segments: [childOfFileBytes],
    });

    const res = runCli([vaultDir, '--out', outDir, '--password-stdin', '--json'], {
      stdin: 'pw\n',
    });
    assert.equal(res.status, 0, res.stderr);

    // tmp 直下に脱出ファイルが作られていないこと
    const tmpChildren = fs.readdirSync(tmp).sort();
    assert.deepEqual(tmpChildren, ['out', 'vault']);

    const exported = listAllFilesRecursive(outDir);
    const exportedHashes = new Set(exported.map((f) => f.sha256));

    // すべての悪意ある name のファイルが outDir 内に安全に書き出されていること
    for (const [hash, origName] of expectedByHash.entries()) {
      assert.ok(exportedHashes.has(hash), `悪意ある名前 "${origName}" の内容が復旧されていること`);
    }
    // すべての書き出しパスが禁止文字・予約名・末尾ドットを持たないこと
    for (const f of exported) {
      const resolved = path.resolve(f.full);
      assert.ok(resolved.startsWith(path.resolve(outDir) + path.sep));
      for (const seg of f.rel.split('/')) {
        assert.notEqual(seg, '.');
        assert.notEqual(seg, '..');
        assert.ok(!/[<>:"|?*\x00-\x1f]/.test(seg), `禁止文字が残っていないこと: ${seg}`);
        assert.ok(!/[\s.]$/.test(seg), `末尾空白・ピリオドが残っていないこと: ${seg}`);
        assert.ok(!/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(seg), `予約名でないこと: ${seg}`);
      }
    }

    // 循環・迷子ファイルがすべて _orphans 配下に安全に書き出されていること
    const byHash = new Map(exported.map((f) => [f.sha256, f.rel]));
    for (const [label, buf] of [
      ['循環配下', inCycleBytes],
      ['自己循環ファイル', selfFileBytes],
      ['削除親配下', orphanDelBytes],
      ['欠損親配下', orphanMissingBytes],
      ['ファイル親配下', childOfFileBytes],
    ]) {
      const rel = byHash.get(sha256Hex(buf));
      assert.ok(rel && rel.startsWith('_orphans/'), `${label} が _orphans 配下にあること: ${rel}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('改ざん検知: ヘッダー 1 バイト・本体 1 バイト・末尾切り詰め・別ファイル入れ替え・断片順入れ替え・異常 KDF・違うパスワード', () => {
  const tmp = makeTempDir();
  try {
    const devA = '3333333333333333';

    function makeBaseVault(subName) {
      const vDir = path.join(tmp, subName);
      const b = new TestVaultBuilder(vDir, { password: 'correct-password' });
      const goodBytes = Buffer.from('untouched-good-file', 'utf8');
      const segA = Buffer.from('AAAA-segment-1-content-1234567890', 'utf8');
      const segB = Buffer.from('BBBB-segment-2-content-0987654321', 'utf8');
      const goodRev = b.addRevision({
        kind: 'file',
        name: 'good.txt',
        deviceId: devA,
        vv: { [devA]: 1 },
        segments: [goodBytes],
      });
      const targetRev = b.addRevision({
        kind: 'file',
        name: 'target.txt',
        deviceId: devA,
        vv: { [devA]: 1 },
        segments: [segA, segB],
      });
      return { vDir, b, goodBytes, segA, segB, goodRev, targetRev };
    }

    // 1. 違うパスワード -> 終了コード 2、書き出し先を作らない
    {
      const { vDir } = makeBaseVault('t-wrong-pw');
      const outDir = path.join(tmp, 'out-wrong-pw');
      const res = runCli([vDir, '--out', outDir, '--password-stdin', '--json'], {
        stdin: 'wrong-password\n',
      });
      assert.equal(res.status, 2);
      assert.equal(fs.existsSync(outDir), false);
    }

    // 2. ヘッダー 1 バイト改ざん（data ファイルのヘッダー内 1 バイト反転）-> target は書き出されず good のみ成功、終了コード 1
    {
      const { vDir, goodBytes, targetRev } = makeBaseVault('t-hdr-flip');
      const segFile = targetRev.writtenSegments[0].filePath;
      const buf = fs.readFileSync(segFile);
      buf[15] ^= 0x01; // ヘッダー JSON 内を 1 バイト改ざん
      fs.writeFileSync(segFile, buf);

      const outDir = path.join(tmp, 'out-hdr-flip');
      const res = runCli([vDir, '--out', outDir, '--password-stdin', '--json'], {
        stdin: 'correct-password\n',
      });
      assert.equal(res.status, 1);
      assert.equal(fs.existsSync(path.join(outDir, 'target.txt')), false);
      assert.equal(sha256Hex(fs.readFileSync(path.join(outDir, 'good.txt'))), sha256Hex(goodBytes));
    }

    // 3. 本体 1 バイト改ざん（data ファイル本体末尾付近の 1 バイト反転）-> target は書き出されず終了コード 1
    {
      const { vDir, goodBytes, targetRev } = makeBaseVault('t-body-flip');
      const segFile = targetRev.writtenSegments[1].filePath;
      const buf = fs.readFileSync(segFile);
      buf[buf.length - 5] ^= 0x01;
      fs.writeFileSync(segFile, buf);

      const outDir = path.join(tmp, 'out-body-flip');
      const res = runCli([vDir, '--out', outDir, '--password-stdin', '--json'], {
        stdin: 'correct-password\n',
      });
      assert.equal(res.status, 1);
      assert.equal(fs.existsSync(path.join(outDir, 'target.txt')), false);
      assert.equal(sha256Hex(fs.readFileSync(path.join(outDir, 'good.txt'))), sha256Hex(goodBytes));
    }

    // 4. 鍵ファイル HMAC 1 バイト改ざん -> 終了コード 2
    {
      const { vDir, b } = makeBaseVault('t-key-hmac');
      const keyFile = path.join(vDir, 'keys', `${b.currentEpoch.key_ids[0]}.enc`);
      const buf = fs.readFileSync(keyFile);
      buf[buf.length - 1] ^= 0x80; // 末尾 HMAC を 1 ビット改ざん
      fs.writeFileSync(keyFile, buf);

      const outDir = path.join(tmp, 'out-key-hmac');
      const res = runCli([vDir, '--out', outDir, '--password-stdin', '--json'], {
        stdin: 'correct-password\n',
      });
      assert.equal(res.status, 2);
      assert.equal(fs.existsSync(outDir), false);
    }

    // 5. 末尾の切り詰め（meta ファイルと data ファイル）-> 誤った内容を書き出さず終了コード 1
    {
      const { vDir, goodBytes, targetRev } = makeBaseVault('t-truncate');
      const segFile = targetRev.writtenSegments[0].filePath;
      const buf = fs.readFileSync(segFile);
      fs.writeFileSync(segFile, buf.subarray(0, buf.length - 10));

      const outDir = path.join(tmp, 'out-truncate');
      const res = runCli([vDir, '--out', outDir, '--password-stdin', '--json'], {
        stdin: 'correct-password\n',
      });
      assert.equal(res.status, 1);
      assert.equal(fs.existsSync(path.join(outDir, 'target.txt')), false);
      assert.equal(sha256Hex(fs.readFileSync(path.join(outDir, 'good.txt'))), sha256Hex(goodBytes));
    }

    // 6. 別ファイルとの入れ替え:
    // (6a) seg1.enc を seg2.enc のコピーで上書き -> object_id が違うため seg1 欠損となり誤出力しない
    {
      const { vDir, goodBytes, targetRev } = makeBaseVault('t-swap-copy');
      fs.copyFileSync(targetRev.writtenSegments[1].filePath, targetRev.writtenSegments[0].filePath);

      const outDir = path.join(tmp, 'out-swap-copy');
      const res = runCli([vDir, '--out', outDir, '--password-stdin', '--json'], {
        stdin: 'correct-password\n',
      });
      assert.equal(res.status, 1);
      assert.equal(fs.existsSync(path.join(outDir, 'target.txt')), false);
      assert.equal(sha256Hex(fs.readFileSync(path.join(outDir, 'good.txt'))), sha256Hex(goodBytes));
    }

    // (6b) 2 つの data ファイルの本体だけ入れ替え（ヘッダー維持）-> AAD 不一致で両方拒否、誤出力なし
    {
      const { vDir, goodBytes, targetRev } = makeBaseVault('t-swap-body');
      const f1 = targetRev.writtenSegments[0].filePath;
      const f2 = targetRev.writtenSegments[1].filePath;
      const b1 = fs.readFileSync(f1);
      const b2 = fs.readFileSync(f2);
      const h1 = 9 + b1.readUInt32BE(5);
      const h2 = 9 + b2.readUInt32BE(5);
      fs.writeFileSync(f1, Buffer.concat([b1.subarray(0, h1), b2.subarray(h2)]));
      fs.writeFileSync(f2, Buffer.concat([b2.subarray(0, h2), b1.subarray(h1)]));

      const outDir = path.join(tmp, 'out-swap-body');
      const res = runCli([vDir, '--out', outDir, '--password-stdin', '--json'], {
        stdin: 'correct-password\n',
      });
      assert.equal(res.status, 1);
      assert.equal(fs.existsSync(path.join(outDir, 'target.txt')), false);
      assert.equal(sha256Hex(fs.readFileSync(path.join(outDir, 'good.txt'))), sha256Hex(goodBytes));
    }

    // (6c) 2 つの data ファイルのファイル名を相互入れ替え -> ヘッダーの object_id が真なので正しい内容のまま復旧（誤内容を出さない）
    {
      const { vDir, segA, segB, targetRev } = makeBaseVault('t-swap-rename');
      const f1 = targetRev.writtenSegments[0].filePath;
      const f2 = targetRev.writtenSegments[1].filePath;
      const b1 = fs.readFileSync(f1);
      const b2 = fs.readFileSync(f2);
      fs.writeFileSync(f1, b2);
      fs.writeFileSync(f2, b1);

      const outDir = path.join(tmp, 'out-swap-rename');
      const res = runCli([vDir, '--out', outDir, '--password-stdin', '--json'], {
        stdin: 'correct-password\n',
      });
      assert.equal(res.status, 0);
      assert.equal(
        sha256Hex(fs.readFileSync(path.join(outDir, 'target.txt'))),
        sha256Hex(Buffer.concat([segA, segB])),
      );
    }

    // 7. 断片の順番の入れ替え（meta の segments 順を逆にしつつ sha256 は元のまま）-> SHA-256 不一致で書き出さない
    {
      const vDir = path.join(tmp, 't-seg-reorder');
      const b = new TestVaultBuilder(vDir, { password: 'correct-password' });
      const seg1 = Buffer.from('FIRST-CHUNK-111111', 'utf8');
      const seg2 = Buffer.from('SECOND-CHUNK-22222', 'utf8');
      b.addRevision({
        kind: 'file',
        name: 'reordered.txt',
        deviceId: devA,
        vv: { [devA]: 1 },
        segments: [seg1, seg2],
        overrideSegmentOrder: [1, 0],
        overrideSha256: sha256Hex(Buffer.concat([seg1, seg2])),
      });

      const outDir = path.join(tmp, 'out-seg-reorder');
      const res = runCli([vDir, '--out', outDir, '--password-stdin', '--json'], {
        stdin: 'correct-password\n',
      });
      assert.equal(res.status, 1);
      assert.equal(fs.existsSync(path.join(outDir, 'reordered.txt')), false);
      const json = JSON.parse(res.stdout);
      assert.ok(json.errors.some((e) => e.reason.includes('SHA-256')));
    }

    // 8. 異常な KDF 値（KDF 実行前に即時拒否されること: m_kib 過大/過小、t 範囲外、p != 1、v != 19）
    const badKdfCases = [
      { label: 'm_kib過大', kdf: { v: 19, m_kib: 999999999, t: 3, p: 1 } },
      { label: 'm_kib過小', kdf: { v: 19, m_kib: 1024, t: 3, p: 1 } },
      { label: 't=0', kdf: { v: 19, m_kib: 19456, t: 0, p: 1 } },
      { label: 't=17', kdf: { v: 19, m_kib: 19456, t: 17, p: 1 } },
      { label: 'p=2', kdf: { v: 19, m_kib: 19456, t: 1, p: 2 } },
      { label: 'v=18', kdf: { v: 18, m_kib: 19456, t: 1, p: 1 } },
    ];
    for (const tc of badKdfCases) {
      const vDir = path.join(tmp, `t-kdf-${tc.label}`);
      fs.mkdirSync(path.join(vDir, 'keys'), { recursive: true });
      const keyId = randHex(16);
      const header = {
        format_version: 1,
        suite_id: 1,
        type: 'key',
        vault_id: randHex(16),
        epoch_id: randHex(16),
        key_id: keyId,
        epoch_no: 1,
        kdf: 'argon2id',
        kdf_params: tc.kdf,
        salt: randHex(16),
        created_at: Date.now(),
        supersedes: [],
      };
      const fakeKeyBuf = Buffer.concat([buildContainerHeader(header), randomBytes(92)]);
      fs.writeFileSync(path.join(vDir, 'keys', `${keyId}.enc`), fakeKeyBuf);

      const started = Date.now();
      const res = runCli([vDir, '--list', '--password-stdin', '--json'], { stdin: 'pw\n' });
      const elapsed = Date.now() - started;
      assert.equal(res.status, 2, `${tc.label} は終了コード 2 で拒否されること`);
      assert.ok(elapsed < 5000, `${tc.label} が KDF 実行前に即時拒否されること (${elapsed}ms)`);
      const json = JSON.parse(res.stdout);
      assert.ok(json.errors.some((e) => e.reason.includes('範囲外')));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI ガード: 書き出し先が非空・金庫の中・パスワード引数禁止・非TTYエラー・link.enc 項目欠損検知', () => {
  const tmp = makeTempDir();
  try {
    const vaultDir = path.join(tmp, 'vault');
    const b = new TestVaultBuilder(vaultDir, { password: 'pw' });
    const devA = '4444444444444444';
    const itemA = b.addRevision({
      kind: 'file',
      name: 'a.txt',
      deviceId: devA,
      vv: { [devA]: 1 },
      segments: [Buffer.from('hello', 'utf8')],
    });
    b.addRevision({
      kind: 'file',
      name: 'b.txt',
      deviceId: devA,
      vv: { [devA]: 1 },
      segments: [Buffer.from('world', 'utf8')],
    });

    // 非空フォルダーへ書き出そうとしたら終了コード 2
    const nonEmpty = path.join(tmp, 'non-empty');
    fs.mkdirSync(nonEmpty);
    fs.writeFileSync(path.join(nonEmpty, 'existing.txt'), 'keep');
    assert.equal(
      runCli([vaultDir, '--out', nonEmpty, '--password-stdin'], { stdin: 'pw\n' }).status,
      2,
    );

    // 金庫の中へ書き出そうとしたら終了コード 2
    assert.equal(
      runCli([vaultDir, '--out', path.join(vaultDir, 'sub-out'), '--password-stdin'], {
        stdin: 'pw\n',
      }).status,
      2,
    );
    // 金庫フォルダー自体へ書き出そうとしたら終了コード 2
    assert.equal(
      runCli([vaultDir, '--out', vaultDir, '--password-stdin'], { stdin: 'pw\n' }).status,
      2,
    );

    // パスワードをコマンド引数で渡そうとしたら終了コード 2
    assert.equal(runCli([vaultDir, '--list', '--password', 'pw']).status, 2);

    // 非 TTY で --password-stdin なしなら終了コード 2
    assert.equal(runCli([vaultDir, '--list'], { stdin: 'pw\n' }).status, 2);

    // 2 世代目で link.enc に載っている項目の meta が欠損していたら終了コード 1 で警告
    const { epoch: ep2 } = b.reencryptToNewEpoch('pw');
    const metaA = path.join(
      vaultDir,
      ep2.epoch_id,
      'meta',
      itemA.revId.slice(0, 2),
      `${itemA.revId}.enc`,
    );
    fs.unlinkSync(metaA);
    const outMissing = path.join(tmp, 'out-missing');
    const missRes = runCli([vaultDir, '--out', outMissing, '--password-stdin', '--json'], {
      stdin: 'pw\n',
    });
    assert.equal(missRes.status, 1);
    const missJson = JSON.parse(missRes.stdout);
    assert.ok(missJson.errors.some((e) => e.reason.includes(itemA.itemId)));
    // 残りの b.txt は復旧されていること
    assert.equal(fs.readFileSync(path.join(outMissing, 'b.txt'), 'utf8'), 'world');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('相互検証フィクスチャ（tools/recover-fixture）の復旧一致とサイズ上限検証', () => {
  const expectedPath = path.join(FIXTURE_DIR, 'expected.json');
  const vaultDir = path.join(FIXTURE_DIR, 'vault');
  assert.ok(fs.existsSync(expectedPath), 'tools/recover-fixture/expected.json が存在すること');
  assert.ok(fs.existsSync(vaultDir), 'tools/recover-fixture/vault が存在すること');

  // 全体で 12 MB 以下
  let totalBytes = 0;
  function sumSize(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) sumSize(p);
      else totalBytes += fs.statSync(p).size;
    }
  }
  sumSize(FIXTURE_DIR);
  assert.ok(totalBytes <= 12 * 1024 * 1024, `フィクスチャ全体が 12 MB 以下であること（実際 ${totalBytes} B）`);

  const expected = JSON.parse(fs.readFileSync(expectedPath, 'utf8'));
  const tmp = makeTempDir('kinko-fixture-check-');
  try {
    const outDir = path.join(tmp, 'out');
    const res = runCli([vaultDir, '--out', outDir, '--password-stdin', '--json'], {
      stdin: `${expected.password}\n`,
    });
    assert.equal(res.status, 0, res.stderr);
    const json = JSON.parse(res.stdout);
    assert.equal(json.vault_id, expected.vault_id);
    assert.equal(json.epoch_id, expected.latest_epoch_id);
    assert.equal(json.epoch_no, 2);
    assert.equal(json.summary.errors, 0);

    const exported = listAllFilesRecursive(outDir);
    const actualByPath = new Map(exported.map((f) => [f.rel, f.sha256]));

    for (const item of expected.items) {
      if (item.deleted || item.kind === 'folder') continue;
      if (item.branches) {
        // 分岐項目は全先端の SHA-256 が書き出されていること
        const allExportedHashes = new Set(exported.map((f) => f.sha256));
        for (const br of item.branches) {
          assert.ok(
            allExportedHashes.has(br.sha256),
            `分岐先端 ${br.rev_id} (${item.path}) の内容が一致すること`,
          );
        }
      } else {
        assert.equal(actualByPath.get(item.path), item.sha256, `${item.path} の SHA-256 が一致すること`);
      }
    }

    // 削除済み項目は書き出されていないこと
    for (const item of expected.items.filter((i) => i.deleted)) {
      assert.equal(actualByPath.has(item.path), false, `削除済み項目 ${item.path} は書き出されないこと`);
    }

    // 1 世代目も --epoch で開けること
    const outEpoch1 = path.join(tmp, 'out-epoch1');
    const res1 = runCli(
      [vaultDir, '--out', outEpoch1, '--epoch', expected.epoch1_id, '--password-stdin', '--json'],
      { stdin: `${expected.password}\n` },
    );
    assert.equal(res1.status, 0, res1.stderr);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('追加分岐仕様: 同一端末の乱数 device_id 分岐・生存/削除分岐・人間向け日本語表示', () => {
  const tmp = makeTempDir();
  try {
    const vaultDir = path.join(tmp, 'vault');
    const outDir = path.join(tmp, 'out');
    const b = new TestVaultBuilder(vaultDir, { password: 'pw' });
    const devA = '5555555555555555';
    const randDev = '6666666666666666';

    // 同一端末の 2 画面編集: base {devA:1} -> win1 {devA:2} と win2 {devA:1, randDev:1}
    const itemId = randHex(16);
    const base = b.addRevision({
      itemId,
      kind: 'file',
      name: 'same-dev.md',
      deviceId: devA,
      vv: { [devA]: 1 },
      modifiedAt: 1700000001000,
      segments: [Buffer.from('base', 'utf8')],
    });
    const win1Bytes = Buffer.from('window-1-edit', 'utf8');
    const win2Bytes = Buffer.from('window-2-edit-with-random-dev', 'utf8');
    b.addRevision({
      itemId,
      kind: 'file',
      name: 'same-dev.md',
      deviceId: devA,
      vv: { [devA]: 2 },
      parents: [base.revId],
      modifiedAt: 1700000002000,
      segments: [win1Bytes],
    });
    b.addRevision({
      itemId,
      kind: 'file',
      name: 'same-dev.md',
      deviceId: devA,
      vv: { [devA]: 1, [randDev]: 1 },
      parents: [base.revId],
      modifiedAt: 1700000003000,
      segments: [win2Bytes],
    });

    // 生存先端と削除先端の分岐（削除側の方が modified_at が新しくても生存側が代表になる）
    const liveDelItemId = randHex(16);
    const liveBytes = Buffer.from('still-alive', 'utf8');
    b.addRevision({
      itemId: liveDelItemId,
      kind: 'file',
      name: 'live-vs-del.md',
      deviceId: devA,
      vv: { [devA]: 2 },
      modifiedAt: 1700000001000,
      segments: [liveBytes],
    });
    b.addRevision({
      itemId: liveDelItemId,
      kind: 'file',
      name: 'live-vs-del.md',
      deleted: true,
      deviceId: randDev,
      vv: { [randDev]: 1 },
      modifiedAt: 1700000009000,
    });

    // 人間向け --list 表示の確認
    const listText = runCli([vaultDir, '--list', '--password-stdin'], { stdin: 'pw\n' });
    assert.equal(listText.status, 0, listText.stderr);
    assert.ok(listText.stdout.includes('項目一覧'));
    assert.ok(listText.stdout.includes('分岐:2先端'));

    // 人間向け --out 表示と書き出し内容の確認
    const outText = runCli([vaultDir, '--out', outDir, '--password-stdin'], { stdin: 'pw\n' });
    assert.equal(outText.status, 0, outText.stderr);
    assert.ok(outText.stdout.includes('復旧結果'));

    const exported = listAllFilesRecursive(outDir);
    const hashes = new Set(exported.map((f) => f.sha256));
    assert.ok(hashes.has(sha256Hex(win1Bytes)));
    assert.ok(hashes.has(sha256Hex(win2Bytes)));
    // 生存/削除分岐は生存側だけ 1 ファイル書き出される（削除先端で空ファイルを作らない）
    const liveVsDelFiles = exported.filter((f) => f.rel.startsWith('live-vs-del'));
    assert.equal(liveVsDelFiles.length, 1);
    assert.equal(liveVsDelFiles[0].rel, 'live-vs-del.md');
    assert.equal(liveVsDelFiles[0].sha256, sha256Hex(liveBytes));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('追加改ざん・耐障害性: meta/link.enc 改ざん・rev_id 不一致・別金庫混入・同一 ID 破損複製混在', () => {
  const tmp = makeTempDir();
  try {
    const devA = '7777777777777777';

    // 1. meta 本体 1 バイト改ざん & ヘッダー 1 バイト改ざん -> 残りの正常ファイルは復旧し終了コード 1
    {
      const vDir = path.join(tmp, 't-meta-tamper');
      const b = new TestVaultBuilder(vDir, { password: 'pw' });
      const okBytes = Buffer.from('ok-file', 'utf8');
      b.addRevision({
        kind: 'file',
        name: 'ok.txt',
        deviceId: devA,
        vv: { [devA]: 1 },
        segments: [okBytes],
      });
      const bad1 = b.addRevision({
        kind: 'file',
        name: 'bad-body.txt',
        deviceId: devA,
        vv: { [devA]: 1 },
        segments: [Buffer.from('bad1', 'utf8')],
      });
      const bad2 = b.addRevision({
        kind: 'file',
        name: 'bad-hdr.txt',
        deviceId: devA,
        vv: { [devA]: 1 },
        segments: [Buffer.from('bad2', 'utf8')],
      });
      const b1 = fs.readFileSync(bad1.filePath);
      b1[b1.length - 3] ^= 0x01;
      fs.writeFileSync(bad1.filePath, b1);

      const b2 = fs.readFileSync(bad2.filePath);
      b2[12] ^= 0x01;
      fs.writeFileSync(bad2.filePath, b2);

      const outDir = path.join(tmp, 'out-meta-tamper');
      const res = runCli([vDir, '--out', outDir, '--password-stdin', '--json'], { stdin: 'pw\n' });
      assert.equal(res.status, 1);
      assert.equal(fs.readFileSync(path.join(outDir, 'ok.txt'), 'utf8'), 'ok-file');
      assert.equal(fs.existsSync(path.join(outDir, 'bad-body.txt')), false);
      assert.equal(fs.existsSync(path.join(outDir, 'bad-hdr.txt')), false);
    }

    // 2. meta ヘッダーの rev_id と中身の rev_id が不一致 -> 拒否して書き出さない
    {
      const vDir = path.join(tmp, 't-revid-mismatch');
      const b = new TestVaultBuilder(vDir, { password: 'pw' });
      const ep = b.currentEpoch;
      const fakeHeaderRevId = randHex(16);
      const bodyRevId = randHex(16);
      const seg = b.writeDataSegment(ep, Buffer.from('mismatch-payload', 'utf8'));
      const metaObj = {
        rev_id: bodyRevId,
        item_id: randHex(16),
        kind: 'file',
        name: 'mismatch.txt',
        parent_id: null,
        deleted: false,
        created_at: 1700000000000,
        modified_at: 1700000000000,
        device_id: devA,
        vv: { [devA]: 1 },
        parents: [],
        content: {
          mime: 'text/plain',
          size: 16,
          sha256: sha256Hex(Buffer.from('mismatch-payload', 'utf8')),
          segments: [{ id: seg.objectId, size: 16 }],
        },
      };
      b.writeEnvelope(
        ep,
        {
          format_version: 1,
          suite_id: 1,
          type: 'meta',
          vault_id: b.vaultId,
          epoch_id: ep.epoch_id,
          rev_id: fakeHeaderRevId,
        },
        padJson512(metaObj),
        `${ep.epoch_id}/meta/${fakeHeaderRevId.slice(0, 2)}/${fakeHeaderRevId}.enc`,
      );

      const outDir = path.join(tmp, 'out-revid-mismatch');
      const res = runCli([vDir, '--out', outDir, '--password-stdin', '--json'], { stdin: 'pw\n' });
      assert.equal(res.status, 1);
      assert.equal(fs.existsSync(path.join(outDir, 'mismatch.txt')), false);
      const json = JSON.parse(res.stdout);
      assert.ok(json.errors.some((e) => e.reason.includes('rev_id')));
    }

    // 3. link.enc 1 バイト改ざん & 別金庫ファイル混入 -> 検知して終了コード 1（正常ファイルは復旧）
    {
      const vDir = path.join(tmp, 't-link-foreign');
      const foreignDir = path.join(tmp, 't-foreign-src');
      const b = new TestVaultBuilder(vDir, { password: 'pw' });
      const foreign = new TestVaultBuilder(foreignDir, { password: 'pw' });
      b.addRevision({
        kind: 'file',
        name: 'keep.txt',
        deviceId: devA,
        vv: { [devA]: 1 },
        segments: [Buffer.from('keep-me', 'utf8')],
      });
      const { epoch: ep2, linkPath } = b.reencryptToNewEpoch('pw');
      const linkBuf = fs.readFileSync(linkPath);
      linkBuf[linkBuf.length - 1] ^= 0x01;
      fs.writeFileSync(linkPath, linkBuf);

      const fRev = foreign.addRevision({
        kind: 'file',
        name: 'foreign.txt',
        deviceId: devA,
        vv: { [devA]: 1 },
        segments: [Buffer.from('foreign', 'utf8')],
      });
      fs.copyFileSync(
        fRev.filePath,
        path.join(vDir, ep2.epoch_id, 'meta', fRev.revId.slice(0, 2) + '_foreign.enc'),
      );

      const outDir = path.join(tmp, 'out-link-foreign');
      const res = runCli([vDir, '--out', outDir, '--password-stdin', '--json'], { stdin: 'pw\n' });
      assert.equal(res.status, 1);
      assert.equal(fs.readFileSync(path.join(outDir, 'keep.txt'), 'utf8'), 'keep-me');
      assert.equal(fs.existsSync(path.join(outDir, 'foreign.txt')), false);
      const json = JSON.parse(res.stdout);
      assert.ok(json.errors.some((e) => e.reason.includes('link.enc')));
      assert.ok(json.errors.some((e) => e.reason.includes('別金庫')));
    }

    // 4. 同一 ID のファイルが 2 つあり片方が破損・片方が正常 -> 正常な 1 つで復旧しつつ破損を報告（終了コード 1）
    {
      const vDir = path.join(tmp, 't-dup-corrupt');
      const b = new TestVaultBuilder(vDir, { password: 'pw' });
      const payload = Buffer.from('recovered-from-valid-duplicate', 'utf8');
      const rev = b.addRevision({
        kind: 'file',
        name: 'resilient.txt',
        deviceId: devA,
        vv: { [devA]: 1 },
        segments: [payload],
      });
      // 先にソートされる名前（スペース付き）で破損コピーを置く
      const segPath = rev.writtenSegments[0].filePath;
      const corruptBuf = Buffer.from(fs.readFileSync(segPath));
      corruptBuf[corruptBuf.length - 2] ^= 0xff;
      const corruptPath = segPath.replace(/\.enc$/, ' (corrupt).enc');
      fs.writeFileSync(corruptPath, corruptBuf);

      const outDir = path.join(tmp, 'out-dup-corrupt');
      const res = runCli([vDir, '--out', outDir, '--password-stdin', '--json'], { stdin: 'pw\n' });
      assert.equal(res.status, 1);
      assert.equal(fs.readFileSync(path.join(outDir, 'resilient.txt'), 'utf8'), payload.toString('utf8'));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

export { DEFAULT_KDF, TestVaultBuilder };

test('長い日本語名: macOS・Linux の上限 255 バイトに収め、文字の途中で切らず、拡張子を残す', () => {
  const script = `
    Object.defineProperty(process, 'platform', { value: process.env.AS });
    const { sanitizeName } = await import(process.env.CLI_URL);
    process.stdout.write(JSON.stringify(['契約書'.repeat(80) + '.pdf', '🔑'.repeat(120)].map((n) => sanitizeName(n, 220))));
  `;
  const run = (as) => {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, AS: as, CLI_URL: new URL('./kinko-recover.mjs', import.meta.url).href },
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  for (const name of run('linux')) assert.ok(Buffer.byteLength(name) <= 220 && name.isWellFormed(), name);
  assert.ok(run('linux')[0].endsWith('.pdf'));
  assert.ok(run('win32')[0].length > 150, 'Windows では短く切りすぎない');
});
