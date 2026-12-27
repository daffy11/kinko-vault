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

export class WorkspaceLeaf {
  view: ItemView | null = null;
  app: FakeApp;
  constructor(app: FakeApp) {
    this.app = app;
  }
  async setViewState(s: { type: string }): Promise<void> {
    this.view = this.app.viewTypes.get(s.type)!(this);
    document.body.append(this.view.contentEl);
    await this.view.onOpen();
  }
}
export class FakeApp {
  adapter = new FakeAdapter();
  vault = Object.assign(new Events(), { adapter: this.adapter });
  viewTypes = new Map<string, (l: WorkspaceLeaf) => ItemView>();
  leaves: WorkspaceLeaf[] = [];
  store = new Map<string, string>();
  setting = { closed: 0, close: () => void this.setting.closed++ };
  workspace = Object.assign(new Events(), {
    onLayoutReady: (cb: () => void) => cb(),
    getLeavesOfType: (t: string) => this.leaves.filter((l) => l.view?.getViewType() === t),
    getLeaf: () => {
      const l = new WorkspaceLeaf(this);
      this.leaves.push(l);
      return l;
    },
    revealLeaf: async () => undefined,
  });
  constructor() {
    this.adapter.onChange = (type, path) => this.vault.trigger(type, { path });
  }
  loadLocalStorage(k: string): unknown {
    return JSON.parse(this.store.get(k) ?? 'null');
  }
  saveLocalStorage(k: string, v: unknown): void {
    this.store.set(k, JSON.stringify(v));
  }
}

export class ItemView {
  contentEl: HTMLElement & { empty(): void; addClass(c: string): void };
  navigation = true;
  leaf: WorkspaceLeaf;
  constructor(leaf: WorkspaceLeaf) {
    this.leaf = leaf;
    const el = document.createElement('div');
    el.style.height = '100vh';
    this.contentEl = Object.assign(el, { empty: () => el.replaceChildren(), addClass: (c: string) => el.classList.add(c) });
  }
  getViewType(): string {
    return '';
  }
  async onOpen(): Promise<void> {}
  async onClose(): Promise<void> {}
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
  addCommand(c: { id: string; callback: () => void }): void {
    this.commands.set(c.id, c.callback);
  }
  registerDomEvent(el: EventTarget, type: string, cb: EventListener, o?: AddEventListenerOptions): void {
    el.addEventListener(type, cb, o);
  }
  registerInterval(): void {}
  registerEvent(): void {}
}
export const notices: string[] = [];
export class Notice {
  constructor(m: string) {
    notices.push(m);
  }
}
/** ファイルの右クリックや長押しで出る表 */
export class Menu {
  items: { title: string; icon: string; click: () => void }[] = [];
  addItem(build: (i: object) => void): this {
    const item = { title: '', icon: '', click: (): void => undefined };
    this.items.push(item);
    const api = {
      setTitle: (t: string) => ((item.title = t), api),
      setIcon: (t: string) => ((item.icon = t), api),
      onClick: (f: () => void) => ((item.click = f), api),
    };
    build(api);
    return this;
  }
}
export class PluginSettingTab {
  containerEl = Object.assign(document.createElement('div'), {
    empty(this: HTMLElement) {
      this.replaceChildren();
    },
  });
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
  addButton(build: (b: object) => void): this {
    const b = document.createElement('button');
    this.el.append(b);
    const api = { setButtonText: (t: string) => ((b.textContent = t), api), setCta: () => api, onClick: (f: () => void) => ((b.onclick = f), api) };
    build(api);
    return this;
  }
}
export const Platform = { isMobile: false, isPhone: false };
export const setIcon = (el: HTMLElement, icon: string): void => {
  el.dataset.icon = icon;
};
export const loadPdfJs = async (): Promise<never> => {
  throw new Error('試験では使わない');
};
export const normalizePath = (p: string): string => p.replace(/[\\/]+/g, '/').replace(/^\/|\/$/g, '').normalize('NFC');
