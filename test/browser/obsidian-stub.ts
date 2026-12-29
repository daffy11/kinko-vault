// 試験用の obsidian の代役。main.ts が使う物だけを、メモリ上のファイルで動かす。
type Fn = (...a: never[]) => unknown;

export class FakeAdapter {
  files = new Map<string, ArrayBuffer>();
  dirs = new Set<string>();
  onChange: (type: string, path: string) => void = () => undefined;
  failWrites = false;
  async exists(p: string): Promise<boolean> {
    return this.files.has(p) || this.dirs.has(p);
  }
  async list(dir: string): Promise<{ files: string[]; folders: string[] }> {
    if (!this.dirs.has(dir)) throw new Error('ENOENT ' + dir);
    const direct = (p: string): boolean => p.startsWith(dir + '/') && !p.slice(dir.length + 1).includes('/');
    return { files: [...this.files.keys()].filter(direct), folders: [...this.dirs].filter(direct) };
  }
  async readBinary(p: string): Promise<ArrayBuffer> {
    const f = this.files.get(p);
    if (!f) throw new Error('ENOENT ' + p);
    return f.slice(0);
  }
  async writeBinary(p: string, data: ArrayBuffer): Promise<void> {
    if (this.failWrites) throw new Error('ENOSPC');
    if (!this.dirs.has(p.slice(0, p.lastIndexOf('/')))) throw new Error('ENOENT 親フォルダーが無い ' + p);
    if (!(data instanceof ArrayBuffer)) throw new Error('ArrayBuffer ではない');
    this.files.set(p, data.slice(0));
    this.onChange('create', p);
  }
  async mkdir(p: string): Promise<void> {
    this.dirs.add(p);
  }
  async remove(p: string): Promise<void> {
    this.files.delete(p);
    this.onChange('delete', p);
  }
  async rmdir(p: string): Promise<void> {
    for (const d of [...this.dirs]) if (d === p || d.startsWith(p + '/')) this.dirs.delete(d);
  }
}

class Events {
  private readonly map = new Map<string, Fn[]>();
  on(name: string, cb: Fn): object {
    this.map.set(name, [...(this.map.get(name) ?? []), cb]);
    return {};
  }
  trigger(name: string, ...args: unknown[]): void {
    for (const cb of this.map.get(name) ?? []) (cb as (...a: unknown[]) => unknown)(...args);
  }
}

interface ElOptions {
  cls?: string;
  text?: string;
}
const make = (tag: string, o: ElOptions = {}): HTMLElement => {
  const el = document.createElement(tag);
  if (o.cls) el.className = o.cls;
  if (o.text) el.textContent = o.text;
  return el;
};
// Obsidian が、画面の部品の全部に足している操作のうち、使う物だけ
Object.assign(globalThis, { createDiv: (o?: ElOptions) => make('div', o) });
Object.assign(HTMLElement.prototype, {
  createDiv(this: HTMLElement, o?: ElOptions) {
    return this.appendChild(make('div', o));
  },
  createSpan(this: HTMLElement, o?: ElOptions) {
    return this.appendChild(make('span', o));
  },
  addClass(this: HTMLElement, ...c: string[]) {
    this.classList.add(...c);
  },
  toggleClass(this: HTMLElement, c: string, on: boolean) {
    this.classList.toggle(c, on);
  },
  setText(this: HTMLElement, t: string) {
    this.textContent = t;
  },
  empty(this: HTMLElement) {
    this.replaceChildren();
  },
  hide(this: HTMLElement) {
    this.style.display = 'none';
  },
});

export class WorkspaceLeaf {
  view: ItemView | null = null;
  app: FakeApp;
  tabHeaderInnerTitleEl = make('div');
  constructor(app: FakeApp) {
    this.app = app;
    document.body.append(this.tabHeaderInnerTitleEl);
  }
  getViewState(): { type: string; state: object } {
    return { type: this.view?.getViewType() ?? 'empty', state: this.view?.getState() ?? {} };
  }
  private working = false;
  /** 本物と同じく、前の切り替えが済むまでの指定は、黙って捨てる */
  async setViewState(s: { type: string; state?: object }): Promise<void> {
    if (this.working) return;
    this.working = true;
    try {
      await this.change(s);
    } finally {
      this.working = false;
    }
  }
  private async change(s: { type: string; state?: object }): Promise<void> {
    if (this.view?.getViewType() !== s.type) {
      const old = this.view;
      await old?.onClose();
      old?.containerEl.remove();
      this.view = this.app.viewTypes.get(s.type)?.(this) ?? null;
      if (!this.view) return;
      document.body.append(this.view.containerEl);
      this.view.titleEl.textContent = this.tabHeaderInnerTitleEl.textContent = this.view.getDisplayText();
      await this.view.onOpen();
    }
    if (s.state) await this.view!.setState(s.state, {});
  }
}
export interface TFile {
  path: string;
}
export class FakeApp {
  adapter = new FakeAdapter();
  /** 普段のノート。金庫の外にある物 */
  notes = new Map<string, string>();
  vault = Object.assign(new Events(), {
    adapter: this.adapter,
    getAbstractFileByPath: (path: string) => (this.notes.has(path) ? { path } : null),
    create: async (path: string, text: string) => (this.stats.set(path, Date.now()), void this.notes.set(path, text)),
    getFiles: () => [...this.notes.keys()].map((path) => ({ path, extension: path.slice(path.lastIndexOf('.') + 1), stat: { mtime: this.stats.get(path) ?? 0 } })),
    read: async (f: TFile) => this.notes.get(f.path)!,
  });
  stats = new Map<string, number>();
  fileManager = { getNewFileParent: () => ({ path: '/' }), trashFile: async (f: { path: string }) => void this.notes.delete(f.path) };
  viewTypes = new Map<string, (l: WorkspaceLeaf) => ItemView>();
  /** 本体の、プラグインの無効化。片付け（onunload）より先に、そのプラグインのタブを待たずに閉じる */
  disable(plugin: { onunload(): void }): void {
    for (const l of this.leaves.filter((l) => l.view?.getViewType().startsWith('kinko'))) {
      l.view!.containerEl.remove();
      void l.view!.onClose();
      this.leaves.splice(this.leaves.indexOf(l), 1);
    }
    plugin.onunload();
  }
  leaves: WorkspaceLeaf[] = [];
  active: WorkspaceLeaf | null = null;
  private static count = 0;
  /** 本物と同じく、ブラウザーの localStorage に「Vault の番号-名前」で置く */
  appId = `fake${FakeApp.count++}`;
  store = new Map<string, string>();
  scope = {};
  setting = { closed: 0, close: () => void this.setting.closed++ };
  internalPlugins = { getPluginById: (id: string): object | null => (this.switcher && id === 'switcher' ? { instance: this.switcher } : null) };
  switcher: { QuickSwitcherModal: typeof QuickSwitcherModal; activeModal: QuickSwitcherModal | null } | null = null;
  commands = { executeCommandById: (id: string) => void (id === 'switcher:open' && this.switcher && new this.switcher.QuickSwitcherModal(this).open()) };
  workspace = Object.assign(new Events(), {
    layoutReady: true,
    leftSplit: { collapse: () => undefined },
    pageSnapshots: undefined as PageSnapshots | undefined,
    onLayoutReady: (cb: () => void) => cb(),
    getLeavesOfType: (t: string) => this.leaves.filter((l) => l.view?.getViewType() === t),
    iterateAllLeaves: (cb: (l: WorkspaceLeaf) => void) => this.leaves.forEach(cb),
    getLeaf: (fresh: boolean | 'tab') => {
      const now = this.active;
      if (!fresh && now && !now.view?.sidebar) return now;
      const l = new WorkspaceLeaf(this);
      this.leaves.push(l);
      return l;
    },
    revealLeaf: async (l: WorkspaceLeaf) => this.workspace.setActiveLeaf(l),
    // スマホの本体は、タブを離れる時に、見えていた画面の写しを取る
    setActiveLeaf: (l: WorkspaceLeaf) => {
      if (this.active === l) return;
      if (this.active) this.workspace.pageSnapshots?.snapshotTab(this.active);
      this.active = l;
      this.workspace.trigger('active-leaf-change', l);
    },
    getActiveViewOfType: (type: new (...a: never[]) => ItemView) => (this.active?.view instanceof type ? this.active.view : null),
    requestSaveLayout: () => undefined,
  });
  constructor() {
    this.adapter.onChange = (type, path) => this.vault.trigger(type, { path });
  }
  loadLocalStorage(k: string): unknown {
    return JSON.parse(this.store.get(k) ?? 'null');
  }
  saveLocalStorage(k: string, v: unknown): void {
    const text = v ? JSON.stringify(v) : null;
    if (text) this.store.set(k, text);
    else this.store.delete(k);
    if (text) localStorage.setItem(`${this.appId}-${k}`, text);
    else localStorage.removeItem(`${this.appId}-${k}`);
  }
  /** ファイル一覧・標準の検索・クイックスイッチャー・画面の写しを、本体 1.16 と同じ口の形で足す */
  async addBuiltIns(): Promise<void> {
    this.viewTypes.set('file-explorer', (l) => new FileExplorerView(l));
    this.viewTypes.set('search', (l) => new SearchView(l));
    for (const type of ['file-explorer', 'search']) {
      const l = new WorkspaceLeaf(this);
      this.leaves.push(l);
      await l.setViewState({ type });
    }
    this.switcher = { QuickSwitcherModal, activeModal: null };
    this.workspace.pageSnapshots = new PageSnapshots();
  }
}

export class ItemView {
  containerEl = make('div');
  titleEl = make('div', { cls: 'view-header-title' });
  contentEl = make('div', { cls: 'view-content' });
  navigation = true;
  /** サイドバーに置く画面 */
  sidebar = false;
  app: FakeApp;
  leaf: WorkspaceLeaf;
  scope: Scope | null = null;
  constructor(leaf: WorkspaceLeaf) {
    this.leaf = leaf;
    this.app = leaf.app;
    this.contentEl.style.height = '100vh';
    this.containerEl.append(this.titleEl, this.contentEl);
  }
  getViewType(): string {
    return '';
  }
  getDisplayText(): string {
    return '';
  }
  addAction(icon: string, title: string, click: () => void): HTMLElement {
    const b = document.createElement('button');
    b.className = 'view-action';
    b.setAttribute('aria-label', title);
    b.dataset['icon'] = icon;
    b.onclick = click;
    document.body.append(b);
    return b;
  }
  getState(): Record<string, unknown> {
    return {};
  }
  async setState(_state: unknown, _result: object): Promise<void> {}
  onPaneMenu(): void {}
  async onOpen(): Promise<void> {}
  async onClose(): Promise<void> {}
}
export class FileView extends ItemView {
  file: TFile | null = null;
  override getDisplayText(): string {
    return this.file?.path ?? '';
  }
  override getState(): Record<string, unknown> {
    return { file: this.file?.path };
  }
  override async setState(state: { file: string }): Promise<void> {
    if (this.file) await this.onUnloadFile(this.file);
    this.file = { path: (state as { file: string }).file };
    await this.onLoadFile(this.file);
  }
  async onLoadFile(_file: TFile): Promise<void> {}
  async onUnloadFile(_file: TFile): Promise<void> {}
}
class FileExplorerView extends ItemView {
  override sidebar = true;
  navFileContainerEl = this.contentEl.appendChild(make('div', { cls: 'nav-files-container' }));
  tree = { infinityScroll: { compute: () => undefined, invalidateAll: () => undefined } };
  fileItems = Object.fromEntries(['Kinko', '普段のノート.md'].map((name) => [name, { el: this.navFileContainerEl.appendChild(make('div', { cls: 'nav-item', text: name })) }]));
  sortOrder = 'alphabetical';
  override getViewType(): string {
    return 'file-explorer';
  }
  setSortOrder(order: string): void {
    this.sortOrder = order;
  }
}
class SearchView extends ItemView {
  override sidebar = true;
  input = this.contentEl.appendChild(document.createElement('input'));
  dom = { el: this.contentEl.appendChild(make('div')), emptyResults: () => undefined };
  searchComponent = { getValue: () => this.input.value };
  requestSaveSearch = (): void => this.app.saveLocalStorage('recent-searches', [this.input.value]);
  override getViewType(): string {
    return 'search';
  }
  override getState(): Record<string, unknown> {
    return { query: this.input.value };
  }
  setQuery(query: string): void {
    this.type(query);
  }
  /** 本体は、打つたびに、結果を空にして探し直し、しばらくして履歴へ残す */
  type(query: string): void {
    this.input.value = query;
    this.dom.emptyResults();
    this.requestSaveSearch();
  }
}
class PageSnapshots {
  /** 端末のキャッシュに、平文で書かれた物 */
  disk = new Map<WorkspaceLeaf, string>();
  historySnapshots = new WeakMap<WorkspaceLeaf, unknown>();
  snapshotTab(l: WorkspaceLeaf): void {
    this.disk.set(l, l.view?.containerEl.outerHTML ?? '');
  }
  take(l: WorkspaceLeaf): string {
    return l.view?.containerEl.outerHTML ?? '';
  }
  dropTabSnapshot(l: WorkspaceLeaf): void {
    this.disk.delete(l);
  }
}

export const Keymap = { isModEvent: (ev?: MouseEvent | KeyboardEvent): boolean => !!ev?.ctrlKey };
export const prepareFuzzySearch = (query: string) => (text: string): { score: number; matches: [number, number][] } | null => {
  const at = text.toLowerCase().indexOf(query.toLowerCase());
  return at < 0 ? null : { score: -at, matches: [[at, at + query.length]] };
};
export class Modal {
  app: FakeApp;
  containerEl = make('div', { cls: 'modal-container' });
  modalEl = this.containerEl.appendChild(make('div', { cls: 'modal' }));
  titleEl = this.modalEl.appendChild(make('div', { cls: 'modal-title' }));
  contentEl = this.modalEl.appendChild(make('div', { cls: 'modal-content' }));
  constructor(app: FakeApp) {
    this.app = app;
  }
  setTitle(t: string): this {
    this.titleEl.textContent = t;
    return this;
  }
  open(): void {
    document.body.append(this.containerEl);
    this.onOpen();
  }
  close(): void {
    if (!this.containerEl.isConnected) return;
    this.containerEl.remove();
    this.onClose();
  }
  onOpen(): void {}
  onClose(): void {}
}
const describePromptRow = Symbol('describePromptRow');
interface NoteRow {
  type: 'file';
  path: string;
  match: { score: number; matches: [number, number][] };
}
class NoteSuggest extends Modal {
  limit = 20;
  inputEl = this.modalEl.appendChild(document.createElement('input'));
  getSuggestions(query: string): NoteRow[] {
    return [...this.app.notes.keys()].flatMap((path) => ((match) => (match ? [{ type: 'file' as const, path, match }] : []))(prepareFuzzySearch(query)(path)));
  }
}
export class QuickSwitcherModal extends NoteSuggest {
  chosen: NoteRow | null = null;
  override onOpen(): void {
    this.app.switcher!.activeModal = this;
  }
  override onClose(): void {
    this.app.switcher!.activeModal = null;
  }
  onChooseSuggestion(row: NoteRow): void {
    this.chosen = row;
  }
  [describePromptRow](row: NoteRow): { title: string } {
    return { title: row.path };
  }
  /** 候補を、画面に出る文にする */
  async rows(query: string): Promise<{ title: string; note?: string }[]> {
    this.inputEl.value = query;
    return (await this.getSuggestions(query)).map((r) => this[describePromptRow](r));
  }
}
export class Plugin {
  app: FakeApp;
  data: unknown = null;
  commands = new Map<string, () => void>();
  ribbon: { icon: string; title: string; click: () => void }[] = [];
  tabs: PluginSettingTab[] = [];
  constructor(app: FakeApp) {
    this.app = app;
  }
  async loadData(): Promise<unknown> {
    return this.data;
  }
  async saveData(d: unknown): Promise<void> {
    this.data = structuredClone(d);
  }
  registerView(t: string, f: (l: WorkspaceLeaf) => ItemView): void {
    this.app.viewTypes.set(t, f);
  }
  addSettingTab(tab: PluginSettingTab): void {
    this.tabs.push(tab);
  }
  addRibbonIcon(icon: string, title: string, click: () => void): void {
    this.ribbon.push({ icon, title, click });
  }
  addCommand(c: { id: string; callback?: () => void; checkCallback?: (checking: boolean) => boolean }): void {
    this.commands.set(c.id, c.callback ?? (() => c.checkCallback!(true) && c.checkCallback!(false)));
  }
  registerDomEvent(el: EventTarget, type: string, cb: EventListener, o?: AddEventListenerOptions): void {
    el.addEventListener(type, cb, o);
  }
  registerInterval(): void {}
  registerEvent(): void {}
  register(): void {}
  extensions: string[] = [];
  registerExtensions(e: string[]): void {
    this.extensions.push(...e);
  }
}
export const notices: string[] = [];
export class Notice {
  constructor(m: string) {
    notices.push(m);
  }
}
/** 登録したショートカットを、試験から直接呼ぶ */
export class Scope {
  keys = new Map<string, () => unknown>();
  register(modifiers: string[], key: string, run: () => unknown): void {
    this.keys.set([...modifiers, key].join('+'), run);
  }
}
interface Item {
  title: string;
  icon: string;
  click?: () => void;
  disabled: boolean;
}
/** ファイルの右クリックや、金庫の操作で出る表。開いている物は menus に入る */
export const menus: Menu[] = [];
export class Menu {
  items: Item[] = [];
  native = true;
  private hidden: () => void = () => undefined;
  setUseNativeMenu(on: boolean): this {
    this.native = on;
    return this;
  }
  addSeparator(): this {
    return this;
  }
  addItem(build: (i: object) => void): this {
    const item: Item = { title: '', icon: '', disabled: false };
    this.items.push(item);
    const api = {
      setTitle: (t: string) => ((item.title = t), api),
      setIcon: (t: string) => ((item.icon = t), api),
      setDisabled: (d: boolean) => ((item.disabled = d), api),
      setChecked: () => api,
      setWarning: () => api,
      setIsLabel: () => api,
      onClick: (f: () => void) => ((item.click = f), api),
    };
    build(api);
    return this;
  }
  onHide(f: () => void): void {
    this.hidden = f;
  }
  showAtPosition(): this {
    menus.push(this);
    return this;
  }
  showAtMouseEvent(): this {
    return this.showAtPosition();
  }
  hide(): this {
    menus.splice(menus.indexOf(this), 1);
    this.hidden();
    return this;
  }
  pick(title: string): void {
    const item = this.items.find((i) => i.title.startsWith(title));
    if (!item?.click) throw new Error(`${title} が無い: ${this.items.map((i) => i.title).join()}`);
    this.hide();
    item.click();
  }
}
export class Component {
  load(): void {}
  unload(): void {}
}
export class EditorSuggest {}
/** 開いている選択の窓 */
export const pickers: FuzzySuggestModal[] = [];
export class FuzzySuggestModal extends Modal {
  limit = 100;
  setPlaceholder(): void {}
  getItems(): unknown[] {
    return [];
  }
  getItemText(_: unknown): string {
    return '';
  }
  onChooseItem(_: unknown): void {}
  override onOpen(): void {
    pickers.push(this);
  }
  override onClose(): void {
    pickers.splice(pickers.indexOf(this), 1);
  }
  choose(label: string): void {
    const item = this.getItems().find((i) => this.getItemText(i) === label);
    if (!item) throw new Error(`${label} が無い: ${this.getItems().map((i) => this.getItemText(i)).join()}`);
    this.close();
    this.onChooseItem(item);
  }
}
export const MarkdownPreviewRenderer = { postProcessors: [] as Fn[], unregisterPostProcessor: (): void => undefined };
export const MarkdownPreviewView = { postProcess: (): void => undefined };
export const setTooltip = (el: HTMLElement, text: string): void => el.setAttribute('aria-label', text);
export class PluginSettingTab {
  containerEl = make('div');
  app: FakeApp;
  constructor(app: FakeApp) {
    this.app = app;
  }
}
export class Setting {
  private readonly el = document.createElement('div');
  constructor(parent: HTMLElement) {
    parent.append(this.el);
  }
  setName(t: string): this {
    this.el.append(t);
    return this;
  }
  setDesc(t: string): this {
    this.el.append(t);
    return this;
  }
  addText(build: (t: object) => void): this {
    const inputEl = document.createElement('input');
    this.el.append(inputEl);
    const api = { inputEl, setValue: (v: string) => ((inputEl.value = v), api), onChange: () => api };
    build(api);
    return this;
  }
  addToggle(build: (t: object) => void): this {
    const api = { setValue: () => api, setDisabled: () => api, onChange: () => api };
    build(api);
    return this;
  }
  addButton(build: (b: object) => void): this {
    const b = document.createElement('button');
    this.el.append(b);
    const api = { setButtonText: (t: string) => ((b.textContent = t), api), setCta: () => api, onClick: (f: () => void) => ((b.onclick = f), api) };
    build(api);
    return this;
  }
}
export const Platform = { isMobile: false, isPhone: false, isDesktopApp: true };
/** PC の本体へ送った物。画面の写しも、ここを通る */
const sent: unknown[][] = [];
Object.assign(window, { electron: { sent, ipcRenderer: { send: (...args: unknown[]) => void sent.push(args) } } });
export const setIcon = (el: HTMLElement, icon: string): void => {
  el.dataset.icon = icon;
};
export const loadPdfJs = async (): Promise<never> => {
  throw new Error('試験では使わない');
};
export const normalizePath = (p: string): string => p.replace(/[\\/]+/g, '/').replace(/^\/|\/$/g, '').normalize('NFC');
