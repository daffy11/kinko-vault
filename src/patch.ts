/**
 * obj の key の関数を差し替える。make は元の関数を受け取り、代わりの物を返す。戻り値を呼ぶと元に戻す。
 * 後から別のプラグインが重ねて差し替えていたら、それは消さずに残し、こちらの分だけを素通しにする。
 */
export function patch<T extends object, K extends keyof T>(obj: T, key: K, make: (base: T[K]) => T[K]): () => void {
  type Fn = (...args: unknown[]) => unknown;
  const own = Object.getOwnPropertyDescriptor(obj, key);
  const base = obj[key];
  const mine = make(base);
  let on = true;
  const shell = function (this: unknown, ...args: unknown[]) {
    return ((on ? mine : base) as Fn | undefined)?.apply(this, args);
  } as T[K];
  obj[key] = shell;
  return () => {
    on = false;
    if (obj[key] !== shell) return;
    if (own) Object.defineProperty(obj, key, own);
    else delete obj[key];
  };
}
