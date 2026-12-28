import { FuzzySuggestModal, ItemView, Menu, Notice, Platform, Plugin, Scope, loadPdfJs, setIcon, type App, type FuzzyMatch, type WorkspaceLeaf } from 'obsidian';
import kdfSource from 'kinko:kdf-worker';
import { SecretClipboard } from './clipboard.ts';
import type { KinkoHost, KinkoUi, MenuEntry, UiCommand } from './core/api.ts';
import { browserKdf } from './core/kdf-browser.ts';
import { createKinkoService, type KinkoCore } from './core/service.ts';
import { obsidianEditor } from './obsidian-editor.ts';
import { ObsidianLocalState, ObsidianStorage } from './obsidian-storage.ts';
import { DEFAULTS, KinkoSettingTab, readSettings, type KinkoSettings } from './settings.ts';
import { mountKinko } from './ui/index.ts';

const VIEW = 'kinko-vault';

export default class KinkoPlugin extends Plugin {
  override settings: KinkoSettings = { ...DEFAULTS };
  service!: KinkoCore;
  private readonly clipboard = new SecretClipboard(Platform.isMobile);
  private editor: ReturnType<typeof obsidianEditor> | null = null;
  /** 開いているメニューと選択の窓。ロックで閉じる */
  private readonly popups = new Set<() => void>();
  private lastActivity = Date.now();
  private hiddenAt: number | null = null;
  private refreshTimer: number | null = null;
  private pruneTimer: number | null = null;
  private stopListening: () => void = () => undefined;

  override async onload(): Promise<void> {
    this.settings = readSettings(await this.loadData());
    await this.openService();
    this.registerView(VIEW, (leaf) => new KinkoView(leaf, this));
    this.addSettingTab(new KinkoSettingTab(this.app, this));
    this.addRibbonIcon('vault', '金庫を開く', () => void this.activate());
    this.addCommand({ id: 'open', name: '金庫を開く', callback: () => void this.activate() });
    this.addCommand({ id: 'lock', name: '金庫をロックする', callback: () => void this.lock() });
    const commands: [UiCommand, string, string][] = [
      ['new-note', '新規ノート', 'file-plus'],
      ['add-photo', '写真を追加', 'image-plus'],
      ['search', '金庫の中を探す', 'search'],
      ['toggle-mode', '編集と閲覧を切り替える', 'book-open'],
      ['insert-secret', '秘密の値の欄を入れる', 'key-round'],
    ];
    for (const [id, name, icon] of commands)
      this.addCommand({
        id,
        name,
        icon,
        checkCallback: (checking) => {
          const run = this.app.workspace.getActiveViewOfType(KinkoView)?.ui?.commands()[id];
          if (run && !checking) run();
          return !!run;
        },
      });
    this.registerEvent(this.app.workspace.on('quit', (tasks) => tasks.add(async () => void (await this.lock(true)))));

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
    // 更新や無効化で書きかけを失わないよう、保存を始めてからロックする
    const { service } = this;
    void this.saveAll(true)
      .catch(() => undefined)
      .finally(() => service.lock());
    this.closePopups();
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

  private async saveAll(orStash: boolean): Promise<void> {
    await Promise.all(this.views().map((v) => v.ui?.flush(orStash)));
  }
  /**
   * 編集中の内容を保存してからロックする。ロックできなければ false。
   * auto（自動ロックと終了）の時は、保存できなくても、書きかけを暗号化してこの端末に残し、必ずロックする。
   */
  async lock(auto = false): Promise<boolean> {
    if (this.service.phase() !== 'unlocked') return true;
    try {
      await this.saveAll(auto);
    } catch {
      this.notice(auto ? '書きかけを保存できず、この端末にも残せないため、ロックしていません。空き容量を確かめてください。' : '書きかけを保存できないため、ロックしていません。空き容量などを確かめてください。');
      return false;
    }
    this.service.lock();
    return true;
  }

  private closePopups(): void {
    for (const close of [...this.popups]) close();
    this.popups.clear();
  }

  /** Obsidian の編集部品が使えない理由。使えるなら null */
  editorProblem(): string | null {
    this.editor ??= obsidianEditor(this.app, (ev, entries) => this.menu(ev, entries));
    return typeof this.editor === 'string' ? this.editor : null;
  }

  private menu(at: MouseEvent | HTMLElement, entries: MenuEntry[]): void {
    const menu = new Menu();
    // 項目名を OS のメニューに渡さず、ロックした時にすぐ閉じられるようにする
    menu.setUseNativeMenu(false);
    for (const e of entries) {
      if (e === 'line') menu.addSeparator();
      else
        menu.addItem((i) => {
          i.setTitle(e.title).setIcon(e.icon).setDisabled(!!e.disabled);
          if (e.checked !== undefined) i.setChecked(e.checked);
          if (e.tone === 'danger') i.setWarning(true);
          if (e.run) i.onClick(e.run);
        });
    }
    const close = (): void => void menu.hide();
    this.popups.add(close);
    menu.onHide(() => this.popups.delete(close));
    if (at instanceof MouseEvent) menu.showAtMouseEvent(at);
    else {
      const r = at.getBoundingClientRect();
      menu.showAtPosition({ x: r.right, y: r.bottom, left: true, overlap: true }, at.ownerDocument);
    }
  }

  private cover(on: boolean): void {
    for (const v of this.views()) v.ui?.cover(on);
  }
  private onHide(): void {
    this.cover(true);
    this.hiddenAt = Date.now();
    if (this.service.phase() !== 'unlocked') return;
    if (this.settings.hideSeconds === 0) void this.lock(true);
    else for (const v of this.views()) v.ui?.flush().catch(() => undefined);
  }
  private onShow(): void {
    // 背面では時計が止まることがあるので、戻った時に経過時間で決める
    const due = this.hiddenAt !== null && Date.now() - this.hiddenAt >= this.settings.hideSeconds * 1000;
    this.hiddenAt = null;
    void (async () => {
      if (due) await this.lock(true);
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
    void this.lock(true);
  }

  private refreshSoon(): void {
    if (this.refreshTimer !== null) window.clearTimeout(this.refreshTimer);
    this.refreshTimer = window.setTimeout(() => {
      this.refreshTimer = null;
      void this.service.refresh().catch(() => undefined);
    }, 1500);
  }

  host(view: KinkoView): KinkoHost {
    return {
      mobile: Platform.isMobile,
      notice: (m) => this.notice(m),
      settings: () => this.settings,
      copySecret: (text) => this.clipboard.copy(text, this.settings.clipboardSeconds),
      menu: (at, entries) => this.menu(at, entries),
      pick: (placeholder, options) =>
        new Promise((done) => {
          const modal = new PickModal(this.app, placeholder, options, (value) => {
            this.popups.delete(close);
            done(value);
          });
          const close = (): void => modal.close();
          this.popups.add(close);
          modal.open();
        }),
      closePopups: () => this.closePopups(),
      showLock: (onLock) => view.showLock(onLock),
      createEditor: (parent, options) => {
        if (!this.settings.nativeEditor || this.editorProblem() !== null || typeof this.editor !== 'function') return null;
        try {
          return this.editor(parent, options);
        } catch (e) {
          // 途中で合わなくなった時も、自前の編集欄で書けるようにする
          this.editor = e instanceof Error ? e.message : String(e);
          return null;
        }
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

/** 打って絞り込む選択。フォルダーの移動先など */
class PickModal<T> extends FuzzySuggestModal<{ label: string; icon: string; value: T }> {
  private readonly options: { label: string; icon: string; value: T }[];
  private readonly done: (value: T | undefined) => void;
  private chosen = false;
  constructor(app: App, placeholder: string, options: { label: string; icon: string; value: T }[], done: (value: T | undefined) => void) {
    super(app);
    this.options = options;
    this.done = done;
    this.limit = 200;
    this.setPlaceholder(placeholder);
  }
  override getItems(): { label: string; icon: string; value: T }[] {
    return this.options;
  }
  override getItemText(item: { label: string }): string {
    return item.label;
  }
  override renderSuggestion(match: FuzzyMatch<{ label: string; icon: string; value: T }>, el: HTMLElement): void {
    const row = el.createDiv({ cls: 'kinko-pick' });
    setIcon(row.createSpan({ cls: 'kinko-pick-ico' }), match.item.icon);
    super.renderSuggestion(match, row.createSpan());
  }
  override onChooseItem(item: { value: T }): void {
    this.chosen = true;
    this.done(item.value);
  }
  override onClose(): void {
    super.onClose();
    // 選んだ時も、先に閉じてから onChooseItem が呼ばれる
    window.setTimeout(() => {
      if (!this.chosen) this.done(undefined);
      this.contentEl.empty();
    });
  }
}

class KinkoView extends ItemView {
  ui: KinkoUi | null = null;
  private readonly plugin: KinkoPlugin;
  private lockEl: HTMLElement | null = null;
  constructor(leaf: WorkspaceLeaf, plugin: KinkoPlugin) {
    super(leaf);
    this.plugin = plugin;
    this.navigation = true;
    this.scope = new Scope(this.app.scope);
    for (const [key, id] of [['e', 'toggle-mode'], ['s', 'save']] as [string, UiCommand][])
      this.scope.register(['Mod'], key, () => {
        const run = this.ui?.commands()[id];
        run?.();
        return run ? false : undefined;
      });
  }
  override getViewType(): string {
    return VIEW;
  }
  /** タブとヘッダーに出る名前。項目名は出さない */
  override getDisplayText(): string {
    return '金庫';
  }
  override getIcon(): string {
    return 'vault';
  }
  /** 金庫を見ている時の「現在のファイル内を検索」は、金庫の検索欄へ移る */
  showSearch(): void {
    this.ui?.commands().search?.();
  }
  showLock(onLock: (() => void) | null): boolean {
    this.lockEl?.remove();
    this.lockEl = onLock && this.addAction('lock', '金庫をロック', onLock);
    // ヘッダーを隠す設定の時は、画面側に出してもらう
    return document.body.classList.contains('show-view-header') || Platform.isPhone;
  }
  mount(): void {
    this.ui?.destroy();
    this.contentEl.empty();
    this.contentEl.addClass('kinko-host');
    this.ui = mountKinko(this.contentEl, this.plugin.service, this.plugin.host(this));
  }
  override async onOpen(): Promise<void> {
    this.mount();
  }
  override async onClose(): Promise<void> {
    await this.ui?.flush(true).catch(() => this.plugin.notice('書きかけを保存できませんでした。'));
    this.ui?.destroy();
    this.ui = null;
  }
}
