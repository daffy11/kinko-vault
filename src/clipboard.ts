/**
 * コピーした値を、時間が過ぎた時とロックした時に消す。
 * iPhone では、ほかのアプリの間は動けず、指で触れた直後しか書き込めないため、戻ってから試みるだけになる。
 */
export class SecretClipboard {
  private value: string | null = null;
  private timer: number | null = null;
  private readonly retry = (): void => void this.clear();

  async copy(text: string, seconds: number): Promise<void> {
    await navigator.clipboard.writeText(text);
    this.value = text;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = seconds > 0 ? window.setTimeout(() => void this.clear(), seconds * 1000) : null;
  }

  async clear(): Promise<void> {
    if (this.value === null) return;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    window.removeEventListener('pointerdown', this.retry, true);
    try {
      // 後から別の物をコピーしていたら、それは消さない
      const now = await navigator.clipboard.readText().catch(() => null);
      if (now === null || now === this.value) await navigator.clipboard.writeText('');
      this.value = null;
    } catch {
      window.addEventListener('pointerdown', this.retry, { capture: true, once: true });
    }
  }
}
