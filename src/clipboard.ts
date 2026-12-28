import type { CopyEnd } from './core/api.ts';

interface NativeClipboard {
  readText(): string;
  writeText(text: string): void;
  clear(): void;
}

/**
 * コピーした値を、時間が過ぎた時とロックした時に消す。
 *
 * PC は Electron のクリップボードを使うので、ほかのアプリを見ている間でも消せる。
 * iPhone では、指で触れた直後しか書き込めず、中身を確かめると許可の窓が出る。そのため、ほかのアプリへ移るか、
 * 別の物をコピーした後は、何が入っているか分からないので触れない（後からコピーした物を消さない）。
 */
export class SecretClipboard {
  private readonly mobile: boolean;
  private readonly native: NativeClipboard | null;
  private held: { text: string; end(result: CopyEnd): void } | null = null;
  private timer: number | null = null;
  private readonly forget = (): void => this.finish('changed');
  private readonly onHide = (): void => {
    if (document.hidden) this.forget();
  };
  private readonly retry = (): void => void this.clear();

  constructor(mobile: boolean) {
    this.mobile = mobile;
    let native: NativeClipboard | undefined;
    if (!mobile)
      try {
        native = (window as unknown as { require?(id: string): { clipboard?: NativeClipboard } }).require?.('electron').clipboard;
      } catch {
        // ブラウザーの書き方で続ける
      }
    this.native = native && typeof native.readText === 'function' ? native : null;
  }

  /** 戻り値の seconds は、自動で消すまでの秒数。スマホは約束できないので 0 */
  async copy(text: string, seconds: number): Promise<{ seconds: number; end: Promise<CopyEnd> }> {
    if (this.native) this.native.writeText(text);
    else await navigator.clipboard.writeText(text);
    this.finish('changed');
    const end = new Promise<CopyEnd>((done) => (this.held = { text, end: done }));
    if (seconds > 0) this.timer = window.setTimeout(() => void this.clear(), seconds * 1000);
    if (this.mobile) {
      document.addEventListener('visibilitychange', this.onHide);
      for (const type of ['copy', 'cut']) document.addEventListener(type, this.forget);
    }
    return { seconds: this.mobile ? 0 : seconds, end };
  }

  async clear(): Promise<void> {
    const { held } = this;
    if (!held) return;
    window.removeEventListener('pointerdown', this.retry, true);
    if (this.native) {
      // 後から別の物をコピーしていたら、それは消さない
      if (this.native.readText() !== held.text) return this.finish('changed');
      this.native.clear();
      return this.finish(this.native.readText() === held.text ? 'failed' : 'cleared');
    }
    try {
      const now = this.mobile ? held.text : await navigator.clipboard.readText().catch(() => held.text);
      if (now === held.text) await navigator.clipboard.writeText('');
      if (this.held === held) this.finish(now === held.text ? 'cleared' : 'changed');
    } catch {
      // 指で触れた直後なら書き込める
      if (this.held === held) window.addEventListener('pointerdown', this.retry, { capture: true, once: true });
    }
  }

  private finish(result: CopyEnd): void {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    window.removeEventListener('pointerdown', this.retry, true);
    document.removeEventListener('visibilitychange', this.onHide);
    for (const type of ['copy', 'cut']) document.removeEventListener(type, this.forget);
    this.held?.end(result);
    this.held = null;
  }
}
