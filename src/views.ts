// Obsidian のタブに出す画面。一覧（予備と管理）・1 つの項目・入口のファイル。
import { FileView, ItemView, Platform, Scope, type Menu, type TFile, type ViewStateResult, type WorkspaceLeaf } from 'obsidian';
import type { Id, KinkoUi, UiCommand } from './core/api.ts';
import type KinkoPlugin from './main.ts';
import { mountKinko } from './ui/index.ts';
import { createItemScreen, type ItemScreen, type Target } from './ui/item-view.ts';

export const VAULT_VIEW = 'kinko-vault';
export const ITEM_VIEW = 'kinko-item';
export const ENTRY_VIEW = 'kinko-entry';
export const ENTRY_EXT = 'kinko';

/** 入口のファイルの中身。項目の番号だけで、名前も本文も入れない */
export const entryText = (id: Id): string => JSON.stringify({ kinko: 1, item: id }) + '\n';
export function readEntry(text: string): Id | null {
  try {
    const { kinko, item } = JSON.parse(text) as { kinko?: unknown; item?: unknown };
    return kinko === 1 && typeof item === 'string' && /^[0-9a-f]{32}$/.test(item) ? item : null;
  } catch {
    return null;
  }
}

/** 画面を閉じる。書きかけの保存が終わるまで、ロックを待たせる */
async function leave(plugin: KinkoPlugin, ui: KinkoUi | null): Promise<void> {
  if (!ui) return;
  await ui.flush(true).catch(() => plugin.notice('書きかけを保存できませんでした。'));
  drop(plugin, ui);
}
function drop(plugin: KinkoPlugin, ui: KinkoUi | null): void {
  ui?.destroy();
  if (ui) plugin.screens.delete(ui);
}

/** ノートと同じホットキー。使えない時は Obsidian に渡す */
function hotkeys(view: ItemView, ui: () => KinkoUi | null): void {
  view.scope = new Scope(view.app.scope);
  for (const [key, id] of [['e', 'toggle-mode'], ['s', 'save'], ['f', 'find']] as [string, UiCommand][])
    view.scope.register(['Mod'], key, () => {
      const run = ui()?.commands()[id];
      run?.();
      return run ? false : undefined;
    });
}

/** 金庫の全部を 1 つの画面で見る。絞り込み・ごみ箱・設定と、ファイル一覧に差し込めない時の予備 */
export class KinkoView extends ItemView {
  ui: KinkoUi | null = null;
  private readonly plugin: KinkoPlugin;
  private lockEl: HTMLElement | null = null;
  constructor(leaf: WorkspaceLeaf, plugin: KinkoPlugin) {
    super(leaf);
    this.plugin = plugin;
    this.navigation = true;
    hotkeys(this, () => this.ui);
  }
  override getViewType(): string {
    return VAULT_VIEW;
  }
  /** タブとヘッダーに出る名前。項目名は出さない */
  override getDisplayText(): string {
    return '金庫';
  }
  override getIcon(): string {
    return 'vault';
  }
  /** 「現在のファイル内を検索」。ノートを開いていればその中を、そうでなければ金庫の全部を探す */
  showSearch(): void {
    const run = this.ui?.commands();
    (run?.find ?? run?.search)?.();
  }
  showLock(onLock: (() => void) | null): boolean {
    this.lockEl?.remove();
    // iPhone では、右上のボタンが本体の部品として画面の上に重なる。増やすと題を覆うので、「…」の中に入れる
    if (Platform.isPhone) return true;
    this.lockEl = onLock && this.addAction('lock', '金庫をロック', onLock);
    // ヘッダーを隠す設定の時は、画面側に出してもらう
    return document.body.classList.contains('show-view-header');
  }
  override onPaneMenu(menu: Menu, source: string): void {
    super.onPaneMenu(menu, source);
    if (this.plugin.service.phase() === 'unlocked') this.plugin.fillMenu(menu, [{ title: '金庫をロック', icon: 'lock', run: () => void this.plugin.lock() }]);
  }
  mount(): void {
    drop(this.plugin, this.ui);
    this.contentEl.empty();
    this.contentEl.addClass('kinko-host');
    this.ui = mountKinko(this.contentEl, this.plugin.service, this.plugin.host(this));
    this.plugin.screens.add(this.ui);
  }
  override async onOpen(): Promise<void> {
    this.mount();
  }
  override async onClose(): Promise<void> {
    await leave(this.plugin, this.ui);
    this.ui = null;
  }
}

/** 1 つの項目を見せる枠。項目の画面と、入口のファイルの画面が、同じ物を使う */
export class ItemPane {
  ui: ItemScreen | null = null;
  private readonly view: ItemView;
  private readonly plugin: KinkoPlugin;
  /** 題を、タブとヘッダーに出すか。入口のファイルは、ファイルの名前のままにする */
  private readonly titled: boolean;
  private modeEl: HTMLElement | null = null;
  private modeShown: string | null = null;
  private last: Target | null = null;

  constructor(view: ItemView, plugin: KinkoPlugin, titled: boolean) {
    this.view = view;
    this.plugin = plugin;
    this.titled = titled;
    hotkeys(view, () => this.ui);
  }
  mount(): void {
    drop(this.plugin, this.ui);
    this.view.contentEl.empty();
    this.view.contentEl.addClass('kinko-host');
    this.ui = createItemScreen(this.view.contentEl, this.plugin.service, this.plugin.host(null), {
      unlock: () => void this.plugin.unlock(),
      open: (id) => void this.plugin.openItem(id),
      openTag: (tag) => void this.plugin.openVault('search', tag),
      exportItem: (id) => this.plugin.exportItem(id),
      changed: () => this.paint(),
    });
    this.plugin.screens.add(this.ui);
    if (this.last) void this.show(this.last);
  }
  async show(target: Target | null, edit = false): Promise<void> {
    this.last = target;
    await this.ui?.show(target, edit);
  }
  itemId(): Id | null {
    return this.ui?.itemId() ?? null;
  }
  /**
   * 題と、閲覧・編集のボタンを合わせる。題は画面の部品にだけ書く。getDisplayText で返すと、
   * 窓の題と、画面の配置のファイル（workspace.json）に平文で残る。
   */
  paint(): void {
    if (!this.ui) return;
    const id = this.ui.itemId();
    if (id && this.last && !('id' in this.last)) {
      this.last = { id };
      this.view.app.workspace.requestSaveLayout();
    }
    if (this.titled) {
      const name = this.ui.title() || this.view.getDisplayText();
      const { titleEl } = this.view as ItemView & { titleEl?: HTMLElement };
      const { tabHeaderInnerTitleEl: tabEl } = this.view.leaf as WorkspaceLeaf & { tabHeaderInnerTitleEl?: HTMLElement };
      for (const el of [titleEl, tabEl]) if (el && el.textContent !== name) el.setText(name);
    }
    const mode = Platform.isPhone ? null : this.ui.mode();
    if (mode === this.modeShown) return;
    this.modeShown = mode;
    this.modeEl?.remove();
    this.modeEl = mode && this.view.addAction(mode === 'read' ? 'pencil' : 'book-open', mode === 'read' ? '編集する' : '閲覧する', () => this.ui?.commands()['toggle-mode']?.());
  }
  menu(menu: Menu): void {
    const { service } = this.plugin;
    if (service.phase() !== 'unlocked') return this.plugin.fillMenu(menu, [{ title: '金庫のロックを解除', icon: 'lock-open', run: () => void this.plugin.unlock() }]);
    const run = this.ui?.commands() ?? {};
    const mode = this.ui?.mode();
    const id = this.itemId();
    const item = id ? service.item(id) : null;
    this.plugin.fillMenu(menu, [
      ...(mode ? [{ title: mode === 'read' ? '編集する' : '閲覧する', icon: mode === 'read' ? 'pencil' : 'book-open', run: () => run['toggle-mode']?.() }] : []),
      ...(run.find ? [{ title: 'ページ内を検索', icon: 'text-search', run: () => run.find?.() }] : []),
      ...(run['insert-secret'] ? [{ title: '秘密の値の欄を入れる', icon: 'key-round', run: () => run['insert-secret']?.() }] : []),
      ...(item ? this.plugin.itemEntries(item) : []),
      'line',
      { title: '金庫をロック', icon: 'lock', run: () => void this.plugin.lock() },
    ]);
  }
  async close(): Promise<void> {
    await leave(this.plugin, this.ui);
    this.ui = null;
    this.modeEl?.remove();
    this.modeEl = this.modeShown = null;
  }
}

/** 金庫の項目 1 つを、普段のノートと同じタブで開く。覚えるのは項目の番号だけ */
export class KinkoItemView extends ItemView {
  readonly pane: ItemPane;
  constructor(leaf: WorkspaceLeaf, plugin: KinkoPlugin) {
    super(leaf);
    this.navigation = true;
    this.pane = new ItemPane(this, plugin, true);
  }
  override getViewType(): string {
    return ITEM_VIEW;
  }
  override getDisplayText(): string {
    return '金庫';
  }
  override getIcon(): string {
    return 'lock';
  }
  override getState(): Record<string, unknown> {
    const id = this.pane.itemId();
    return { ...super.getState(), ...(id && { id }) };
  }
  /** 「現在のファイル内を検索」 */
  showSearch(): void {
    this.pane.ui?.commands().find?.();
  }
  override async setState(state: unknown, result: ViewStateResult): Promise<void> {
    await super.setState(state, result);
    const id = (state as { id?: unknown } | null)?.id;
    if (typeof id !== 'string') return;
    const before = this.pane.itemId();
    if (before && before !== id) (result as ViewStateResult & { history?: boolean }).history = true;
    await this.pane.show({ id });
  }
  override onPaneMenu(menu: Menu, source: string): void {
    this.pane.menu(menu);
    super.onPaneMenu(menu, source);
  }
  override async onOpen(): Promise<void> {
    this.pane.mount();
  }
  override async onClose(): Promise<void> {
    await this.pane.close();
  }
}

/** 普段のフォルダーに置く、入口のファイル。中身は番号だけで、開くと金庫の中の項目を見せる */
export class EntryView extends FileView {
  readonly pane: ItemPane;
  private readonly plugin: KinkoPlugin;
  constructor(leaf: WorkspaceLeaf, plugin: KinkoPlugin) {
    super(leaf);
    this.plugin = plugin;
    this.navigation = true;
    this.pane = new ItemPane(this, plugin, false);
  }
  override getViewType(): string {
    return ENTRY_VIEW;
  }
  override getIcon(): string {
    return 'lock';
  }
  showSearch(): void {
    this.pane.ui?.commands().find?.();
  }
  override canAcceptExtension(extension: string): boolean {
    return extension === ENTRY_EXT;
  }
  override async onOpen(): Promise<void> {
    await super.onOpen();
    this.pane.mount();
  }
  override async onLoadFile(file: TFile): Promise<void> {
    await super.onLoadFile(file);
    const id = readEntry(await this.app.vault.read(file));
    if (this.file !== file) return;
    if (!id) this.plugin.notice('この入口のファイルは壊れています。金庫の中のノートは、そのまま残っています。');
    await this.pane.show(id ? { id } : null);
    // 起動の時に開き直された分では、解除の窓を出さない
    if (id && this.app.workspace.layoutReady && this.plugin.service.phase() === 'locked') void this.plugin.unlock();
  }
  override async onUnloadFile(file: TFile): Promise<void> {
    await this.pane.show(null);
    await super.onUnloadFile(file);
  }
  override onPaneMenu(menu: Menu, source: string): void {
    this.pane.menu(menu);
    menu.addSeparator();
    menu.addItem((i) => i.setTitle('ここから下は、入口のファイルの操作').setIsLabel(true));
    super.onPaneMenu(menu, source);
  }
  override async onClose(): Promise<void> {
    await super.onClose();
    await this.pane.close();
  }
}
