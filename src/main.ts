import { ItemView, Notice, Platform, Plugin, loadPdfJs, setIcon, type WorkspaceLeaf } from 'obsidian';
import kdfSource from 'kinko:kdf-worker';
import { SecretClipboard } from './clipboard.ts';
import type { KinkoHost, KinkoUi } from './core/api.ts';
import { browserKdf } from './core/kdf-browser.ts';
import { createKinkoService, type KinkoCore } from './core/service.ts';
import { ObsidianLocalState, ObsidianStorage } from './obsidian-storage.ts';
import { DEFAULTS, KinkoSettingTab, type KinkoSettings } from './settings.ts';
import { mountKinko } from './ui/index.ts';

const VIEW = 'kinko-vault';

export default class KinkoPlugin extends Plugin {
  override settings: KinkoSettings = { ...DEFAULTS };
  service!: KinkoCore;
  private readonly clipboard = new SecretClipboard();
  private lastActivity = Date.now();
  private hiddenAt: number | null = null;
  private refreshTimer: number | null = null;
  private pruneTimer: number | null = null;
  private stopListening: () => void = () => undefined;

  override async onload(): Promise<void> {
    this.settings = { ...DEFAULTS, ...((await this.loadData()) as Partial<KinkoSettings> | null) };
    await this.openService();
    this.registerView(VIEW, (leaf) => new KinkoView(leaf, this));
    this.addSettingTab(new KinkoSettingTab(this.app, this));
    this.addRibbonIcon('vault', '金庫を開く', () => void this.activate());
    this.addCommand({ id: 'open', name: '金庫を開く', callback: () => void this.activate() });
    this.addCommand({ id: 'lock', name: '金庫をロックする', callback: () => void this.lock() });

    const active = (): void => {
      this.lastActivity = Date.now();
    };
    for (const type of ['pointerdown', 'keydown', 'wheel', 'touchmove'] as const) this.registerDomEvent(document, type, active, { passive: true, capture: true });
    this.registerDomEvent(document, 'visibilitychange', () => (document.hidden ? this.onHide() : this.onShow()));
    this.registerInterval(window.setInterval(() => this.checkTimers(), 5000));

    // ファイル一覧の長押し（右クリック）と、ノートの「︙」から開く。選んだファイルには触れない
    this.registerEvent(
      this.app.workspace.on('file-menu', (menu) => {
        menu.addItem((i) => i.setTitle('金庫を開く').setIcon('vault').onClick(() => void this.activate()));
      }),
    );

    // 同期で届いたファイルを拾う（iPhone では通知が来ないので、戻った時にも読み直す）
    const touched = (path: string): void => {
      if (path.startsWith(this.settings.folder + '/')) this.refreshSoon();
    };
    this.app.workspace.onLayoutReady(() => {
      this.refreshSoon();
      this.registerEvent(this.app.vault.on('create', (f) => touched(f.path)));
      this.registerEvent(this.app.vault.on('modify', (f) => touched(f.path)));
      this.registerEvent(this.app.vault.on('delete', (f) => touched(f.path)));
      this.registerEvent(this.app.vault.on('rename', (f, old) => (touched(f.path), touched(old))));
    });
  }

  override onunload(): void {
    for (const t of [this.refreshTimer, this.pruneTimer]) if (t !== null) window.clearTimeout(t);
    this.stopListening();
    this.service.lock();
    void this.clipboard.clear();
  }

  notice(message: string): void {
    new Notice(message);
  }

  private async openService(): Promise<void> {
    const { folder } = this.settings;
    this.stopListening();
    this.service = await createKinkoService({
      storage: new ObsidianStorage(this.app, folder),
      local: new ObsidianLocalState(this.app, folder),
      kdf: browserKdf(kdfSource),
    });
    this.stopListening = this.service.on((ev) => {
      if (ev.type === 'progress') this.lastActivity = Date.now(); // 長い処理の途中でロックしない
      if (ev.type !== 'phase') return;
      this.lastActivity = Date.now();
      if (this.pruneTimer !== null) window.clearTimeout(this.pruneTimer);
      this.pruneTimer = null;
      if (ev.phase === 'unlocked')
        this.pruneTimer = window.setTimeout(() => void this.service.prune({ retentionDays: this.settings.retentionDays }).catch(() => undefined), 20_000);
      else void this.clipboard.clear();
    });
  }

  async changeFolder(folder: string): Promise<boolean> {
    if (folder === this.settings.folder) return false;
    if (!(await this.lock())) return false;
    this.settings.folder = folder;
    await this.saveData(this.settings);
    await this.openService();
    for (const v of this.views()) v.mount();
    return true;
  }

  private views(): KinkoView[] {
    return this.app.workspace.getLeavesOfType(VIEW).flatMap((l) => (l.view instanceof KinkoView ? [l.view] : []));
  }

  async activate(): Promise<void> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW)[0];
    if (!leaf) {
      leaf = workspace.getLeaf(true);
      await leaf.setViewState({ type: VIEW, active: true });
    }
    await workspace.revealLeaf(leaf);
  }

  /** 編集中の内容を保存してからロックする。保存できなければロックせず、false を返す。 */
  async lock(): Promise<boolean> {
    if (this.service.phase() !== 'unlocked') return true;
    try {
      await Promise.all(this.views().map((v) => v.ui?.flush()));
    } catch {
      this.notice('編集中の内容を保存できないため、ロックを中止しました。空き容量などを確認してください。');
      return false;
    }
    this.service.lock();
    return true;
  }

  private cover(on: boolean): void {
    for (const v of this.views()) v.ui?.cover(on);
  }
  private onHide(): void {
    this.cover(true);
    this.hiddenAt = Date.now();
    if (this.service.phase() !== 'unlocked') return;
    if (this.settings.hideSeconds === 0) void this.lock();
    else for (const v of this.views()) v.ui?.flush().catch(() => undefined);
  }
  private onShow(): void {
    // 背面では時計が止まることがあるので、戻った時に経過時間で決める
    const due = this.hiddenAt !== null && Date.now() - this.hiddenAt >= this.settings.hideSeconds * 1000;
    this.hiddenAt = null;
    void (async () => {
      if (due) await this.lock();
      this.cover(false);
      this.refreshSoon();
    })();
  }
  private checkTimers(): void {
    if (this.service.phase() !== 'unlocked') return;
    const now = Date.now();
    const hidden = this.hiddenAt !== null && now - this.hiddenAt >= this.settings.hideSeconds * 1000;
    if (!hidden && now - this.lastActivity < this.settings.idleMinutes * 60_000) return;
    this.lastActivity = now; // 保存できずロックを中止した時に、知らせを出し続けない
    void this.lock();
  }

  private refreshSoon(): void {
    if (this.refreshTimer !== null) window.clearTimeout(this.refreshTimer);
    this.refreshTimer = window.setTimeout(() => {
      this.refreshTimer = null;
      void this.service.refresh().catch(() => undefined);
    }, 1500);
  }

  host(): KinkoHost {
    return {
      mobile: Platform.isMobile,
      notice: (m) => this.notice(m),
      copySecret: async (text) => {
        await this.clipboard.copy(text, this.settings.clipboardSeconds);
        return Platform.isMobile ? 0 : this.settings.clipboardSeconds;
      },
      exportFile: async (name, mime, data) => {
        const file = new File([data as Uint8Array<ArrayBuffer>], name, { type: mime });
        if (Platform.isMobile && navigator.canShare?.({ files: [file] })) {
          await navigator.share({ files: [file] }).catch((e: unknown) => {
            if (!(e instanceof DOMException && e.name === 'AbortError')) throw e;
          });
          return;
        }
        const url = URL.createObjectURL(file);
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        a.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      },
      openExternal: (url) => {
        if (/^(https?|mailto):/i.test(url)) window.open(url);
      },
      loadPdfJs: async () => {
        const pdfjs = (await loadPdfJs()) as { getDocument(p: object): unknown };
        // 文字を埋め込んでいない日本語 PDF のための表。場所は Obsidian 自身の PDF 表示と同じ
        const lib = '/lib/pdfjs/';
        const assets = { cMapUrl: `${lib}cmaps/`, cMapPacked: true, standardFontDataUrl: `${lib}standard_fonts/`, wasmUrl: `${lib}wasm/`, iccUrl: `${lib}iccs/` };
        return { getDocument: (p: object) => pdfjs.getDocument({ ...assets, ...p }) };
      },
      setIcon: (el, icon) => setIcon(el, icon),
    };
  }
}

class KinkoView extends ItemView {
  ui: KinkoUi | null = null;
  private readonly plugin: KinkoPlugin;
  constructor(leaf: WorkspaceLeaf, plugin: KinkoPlugin) {
    super(leaf);
    this.plugin = plugin;
    this.navigation = true;
  }
  override getViewType(): string {
    return VIEW;
  }
  override getDisplayText(): string {
    return '金庫';
  }
  override getIcon(): string {
    return 'vault';
  }
  mount(): void {
    this.ui?.destroy();
    this.contentEl.empty();
    this.contentEl.addClass('kinko-host');
    this.ui = mountKinko(this.contentEl, this.plugin.service, this.plugin.host());
  }
  override async onOpen(): Promise<void> {
    this.mount();
  }
  override async onClose(): Promise<void> {
    await this.ui?.flush().catch(() => this.plugin.notice('編集中の内容を保存できませんでした。'));
    this.ui?.destroy();
    this.ui = null;
  }
}
