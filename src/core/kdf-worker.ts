// 単独で束ねる入口。Worker の中では 1 回だけ計算し、呼び出し側が Worker ごと捨てる。
// Worker を作れない環境では <script> として読まれ、関数だけを公開する。
import type { Bytes, KdfParams } from './crypto.ts';
import { sodiumKdf } from './kdf.ts';

export interface KdfRequest {
  password: Bytes;
  salt: Bytes;
  params: KdfParams;
}
const g = globalThis as unknown as {
  document?: unknown;
  kinkoKdf?: typeof sodiumKdf;
  onmessage: ((ev: MessageEvent<KdfRequest>) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
};
if (g.document) g.kinkoKdf = sodiumKdf;
else
  g.onmessage = (ev) => {
    const { password, salt, params } = ev.data;
    sodiumKdf(password, salt, params)
      .then(
        (key) => g.postMessage({ key }, [key.buffer]),
        () => g.postMessage({ error: true }),
      )
      .finally(() => password.fill(0));
  };
