// Argon2id（libsodium）。WASM のメモリは解放されないので、画面では使い捨ての Worker で動かす。
import sodium from 'libsodium-wrappers-sumo';
import type { Bytes, Kdf, KdfParams } from './crypto.ts';

export const sodiumKdf: Kdf = async (password: Bytes, salt: Bytes, params: KdfParams): Promise<Bytes> => {
  await sodium.ready;
  const out = sodium.crypto_pwhash(32, password, salt, params.t, params.m_kib * 1024, sodium.crypto_pwhash_ALG_ARGON2ID13);
  return new Uint8Array(out);
};
