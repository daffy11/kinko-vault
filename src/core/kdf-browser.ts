// 画面側の鍵導出。source は kdf-worker.ts を束ねた文字列。
import { KinkoError, type Bytes, type Kdf } from './crypto.ts';

const failed = (): KinkoError =>
  new KinkoError('io', '鍵の計算に失敗しました。メモリが足りない可能性があります。ほかのアプリを閉じて、もう一度試してください。');

export function browserKdf(source: string): Kdf {
  return async (password, salt, params) => {
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    try {
      let worker: Worker;
      try {
        worker = new Worker(url);
      } catch {
        return await onPage(url, password, salt, params);
      }
      try {
        const answer = await new Promise<{ key: Bytes } | 'no-worker' | 'failed'>((done) => {
          worker.onmessage = (ev: MessageEvent<{ key?: Bytes }>) => done(ev.data.key ? { key: ev.data.key } : 'failed');
          worker.onerror = (ev) => {
            ev.preventDefault();
            done('no-worker');
          };
          worker.postMessage({ password, salt, params });
        });
        if (answer === 'failed') throw failed();
        if (answer === 'no-worker') return await onPage(url, password, salt, params);
        return answer.key;
      } finally {
        worker.terminate(); // WASM のメモリごと捨てる
      }
    } finally {
      URL.revokeObjectURL(url);
    }
  };
}

const onPage = async (url: string, ...args: Parameters<Kdf>): Promise<Bytes> => {
  const g = globalThis as unknown as { kinkoKdf?: Kdf };
  if (!g.kinkoKdf)
    await new Promise<void>((ok, ng) => {
      const s = document.createElement('script');
      s.src = url;
      s.onload = () => ok();
      s.onerror = () => ng(failed());
      document.head.append(s);
      s.remove();
    });
  if (!g.kinkoKdf) throw failed();
  try {
    return await g.kinkoKdf(...args);
  } catch {
    throw failed();
  }
};
