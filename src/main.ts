import { FuzzySuggestModal, Keymap, Menu, Modal, Notice, Platform, Plugin, loadPdfJs, setIcon, type App, type FuzzyMatch, type MenuItem, type WorkspaceLeaf } from 'obsidian';
import kdfSource from 'kinko:kdf-worker';
import { SecretClipboard } from './clipboard.ts';
import type { Id, ItemInfo, KinkoHost, KinkoUi, MenuEntry, UiCommand } from './core/api.ts';
import { browserKdf } from './core/kdf-browser.ts';
import { createKinkoService, type KinkoCore } from './core/service.ts';
import { Entries, ENTRY_VIEW } from './entries.ts';
import { obsidianEditor, releaseRendering } from './obsidian-editor.ts';
import { explorerTree, type Explorer } from './obsidian-explorer.ts';
import { extendSearch, type GlobalSearch } from './obsidian-search.ts';
import { guardSnapshots, type SnapshotGuard } from './obsidian-snapshots.ts';
import { ObsidianLocalState, ObsidianStorage } from './obsidian-storage.ts';
import { extendSwitcher, type Extension } from './obsidian-switcher.ts';
import { DEFAULTS, KinkoSettingTab, readSettings, type KinkoSettings } from './settings.ts';
import { createActions, type Actions, type Later, type NoteActs } from './ui/actions.ts';
import { mountAuthView } from './ui/auth-view.ts';
import { safeName } from './ui/files.ts';
import { createModalController } from './ui/modal.ts';
import { mountSearchSection } from './ui/search-section.ts';
import { mountTree, type TreeState } from './ui/tree.ts';
import type { Target } from './ui/item-view.ts';
import { displayName, lockNote, wipeEl } from './ui/types.ts';
import { ENTRY_EXT, EntryView, ITEM_VIEW, KinkoItemView, KinkoView, VAULT_VIEW, type ItemPane } from './views.ts';

export default class KinkoPlugin extends Plugin {
  override settings: KinkoSettings = { ...DEFAULTS };
  service!: KinkoCore;
  private readonly clipboard = new SecretClipboard(Platform.isMobile);
  private editor: ReturnType<typeof obsidianEditor> | null = null;
  /** 開いているメニューと選択の窓。ロックで閉じる */
  private readonly popups = new Set<() => void>();
  /** 開いている画面の全部。タブが閉じられても、書きかけの保存が終わるまでは残る */
  readonly screens = new Set<KinkoUi>();
  private lastActivity = Date.now();
  private hiddenAt: number | null = null;
  private refreshTimer: number | null = null;
  private pruneTimer: number | null = null;
  private stopListening: () => void = () => undefined;
  /** 金庫のロックと解除のたびに増える。前の世代の非同期処理は、結果を捨てる */
  private generation = 0;
  private actions!: Actions;
  private explorer: Explorer | null = null;
  private search: GlobalSearch | null = null;
  private switcher: Extension | null = null;
  private snapshots: SnapshotGuard | null = null;
  /** サイドバーの木の開き方。項目の番号だけで、名前は持たない */
  private readonly treeState: TreeState = { open: true, expanded: new Set() };
  private readonly entries = new Entries(this.app, () => this.service, (m) => this.notice(m));
  private readonly local = new ObsidianLocalState(this.app, () => this.settings.folder);
  private unlocking: Promise<boolean> | null = null;
  /** 出ている解除の窓を、すぐ片付ける */
  private dropUnlock: (() => void) | null = null;
  /** タブごとの、項目を開く操作の番号 */
  private readonly turns = new WeakMap<WorkspaceLeaf, number>();

  override async onload(): Promise<void> {
    this.settings = readSettings(await this.loadData());
    // 鍵の画面の「表示」を押すと、打ちかけのパスワードも普通の字の欄になる
    const typed = (): boolean => [...document.querySelectorAll<HTMLInputElement>('.kinko-root input')].some((i) => i.value !== '');
    this.snapshots = guardSnapshots(this.app, () => this.service?.phase() === 'unlocked' || typed() || !!this.search?.secret());
    await this.openService();
    this.registerView(VAULT_VIEW, (leaf) => new KinkoView(leaf, this));
    this.registerView(ITEM_VIEW, (leaf) => new KinkoItemView(leaf, this));
    this.registerView(ENTRY_VIEW, (leaf) => new EntryView(leaf, this));
    this.registerExtensions([ENTRY_EXT], ENTRY_VIEW);
    this.addSettingTab(new KinkoSettingTab(this.app, this));
    this.addRibbonIcon('vault', '金庫を開く', () => void this.activate());
    this.addCommand({ id: 'open', name: '金庫を開く', callback: () => void this.activate() });
    this.addCommand({ id: 'lock', name: '金庫をロックする', callback: () => void this.lock() });
    this.addCommand({ id: 'browse', name: '金庫の一覧の画面を開く', callback: () => void this.openVault() });
    // どこからでも使える。ロック中なら、先に解除の窓を出す
    const anywhere: [UiCommand, string, string, () => void][] = [
      ['new-note', '新規ノート', 'file-plus', () => void this.newNote(null)],
      ['add-photo', '写真を追加', 'image-plus', () => void this.whenUnlocked(() => this.actions.chooseFiles(null, 'image/*'))],
      ['search', '金庫の中を探す', 'search', () => void this.openVault('search')],
    ];
    for (const [id, name, icon, otherwise] of anywhere) this.addCommand({ id, name, icon, callback: () => (this.activeUi()?.commands()[id] ?? otherwise)() });
    this.addCommand({ id: 'from-template', name: 'ひな形から作る', icon: 'layout-template', callback: () => void this.whenUnlocked(() => void this.actions.fromTemplate(null)) });
    const here: [UiCommand, string, string][] = [
      ['find', 'ページ内を検索', 'text-search'],
      ['toggle-mode', '編集と閲覧を切り替える', 'book-open'],
      ['insert-secret', '秘密の値の欄を入れる', 'key-round'],
      ['make-password', 'パスワードを作る', 'dices'],
    ];
    for (const [id, name, icon] of here)
      this.addCommand({
        id,
        name,
        icon,
        checkCallback: (checking) => {
          const run = this.activeUi()?.commands()[id];
          if (run && !checking) run();
          return !!run;
        },
      });
    this.registerEvent(this.app.workspace.on('quit', (tasks) => tasks.add(async () => void (await this.lock(true)))));

    const active = (): void => this.touch();
    // タブを別の窓に出している時は、その窓での操作も数え、全部の窓が見えなくなった時だけ「離れた」とみなす
    const docs = new Set<Document>();
    const watch = (doc: Document): void => {
      if (docs.has(doc)) return;
      docs.add(doc);
      for (const type of ['pointerdown', 'keydown', 'wheel', 'touchmove'] as const) this.registerDomEvent(doc, type, active, { passive: true, capture: true });
      this.registerDomEvent(doc, 'visibilitychange', seen);
    };
    const seen = (): void => {
      const hidden = [...docs].every((d) => d.hidden);
      if (hidden === (this.hiddenAt !== null)) return;
      if (hidden) this.onHide();
      else this.onShow();
    };
    watch(document);
    // スマホのサイドバーは別の画面だが、アプリの表と裏は本体の画面で分かる
    if (!Platform.isMobile) this.app.workspace.onLayoutReady(() => this.app.workspace.iterateAllLeaves((l) => watch(l.view.containerEl.ownerDocument)));
    if (!Platform.isMobile) this.registerEvent(this.app.workspace.on('window-open', (win) => watch(win.doc)));
    this.registerEvent(this.app.workspace.on('window-close', (win) => (docs.delete(win.doc), seen())));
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
      this.attach();
      // 前の版が残した写しを消す。本体が、保存してある写しを読み込み終わった後にも、もう一度消す
      this.snapshots?.forget();
      this.register(((t) => () => window.clearTimeout(t))(window.setTimeout(() => this.snapshots?.forget(), 5000)));
      const { workspace } = this.app;
      this.registerEvent(workspace.on('layout-change', () => (this.attach(), this.repaint())));
      this.registerEvent(workspace.on('active-leaf-change', () => this.onLeafChange()));
      // 暗号ファイルのフォルダーは、金庫を作った時や同期で、後から現れる
      this.registerEvent(this.app.vault.on('create', (f) => f.path === this.settings.folder && window.setTimeout(() => this.explorer?.sync())));
      this.registerEvent(this.app.vault.on('create', (f) => touched(f.path)));
      this.registerEvent(this.app.vault.on('modify', (f) => touched(f.path)));
      this.registerEvent(this.app.vault.on('delete', (f) => touched(f.path)));
      this.registerEvent(this.app.vault.on('rename', (f, old) => ('children' in f && this.followFolder(f.path, old), touched(f.path), touched(old))));
    });
  }

  override onunload(): void {
    this.detachAll();
    this.snapshots?.restore();
    releaseRendering();
    this.actions.picker.remove();
    for (const t of [this.refreshTimer, this.pruneTimer]) if (t !== null) window.clearTimeout(t);
    this.stopListening();
    // 更新や無効化で書きかけを失わないよう、保存を待ってからロックする。無効化では、本体が先にタブを閉じている
    const { service } = this;
    // 鍵の計算の途中で外された時も、開いたまま残さない
    this.dropUnlock?.();
    service.on((ev) => void (ev.type === 'phase' && ev.phase === 'unlocked' && queueMicrotask(() => service.lock())));
    void this.saveAll(true)
      .catch(() => undefined)
      .finally(() => service.lock());
    this.closePopups();
    this.entries.stop();
    void this.clipboard.clear();
  }

  notice(message: string): void {
    new Notice(message);
  }

  private async openService(): Promise<void> {
    const folder = (): string => this.settings.folder;
    this.stopListening();
    this.detachAll();
    this.service = await createKinkoService({
      storage: new ObsidianStorage(this.app, folder),
      local: this.local,
      kdf: browserKdf(kdfSource),
    });
    this.makeActions();
    this.stopListening = this.service.on((ev) => {
      // 利用者が始めた長い処理の途中では、ロックしない。同期で届いた物を読むだけの時は、数えない
      if (ev.type === 'progress' && ev.byUser) this.lastActivity = Date.now();
      if (ev.type === 'drafts' && !this.views().length) this.tellDrafts(ev);
      if (ev.type !== 'progress') this.explorer?.refresh();
      if (ev.type === 'items' || (ev.type === 'phase' && ev.phase === 'unlocked')) this.entries.soon();
      if (ev.type !== 'phase') return;
      if (ev.phase !== 'unlocked') this.entries.stop();
      this.generation++;
      if (ev.phase !== 'unlocked') this.closePopups();
      this.lastActivity = Date.now();
      if (this.pruneTimer !== null) window.clearTimeout(this.pruneTimer);
      this.pruneTimer = null;
      if (ev.phase === 'unlocked')
        this.pruneTimer = window.setTimeout(() => this.service.clockSteady() && void this.service.prune({ retentionDays: this.settings.retentionDays }).catch(() => undefined), 20_000);
      else void this.clipboard.clear();
    });
  }

  /** 金庫のフォルダーか、その親の名前や場所が、Obsidian の中で変わった。設定も合わせ、開いたまま続ける */
  private followFolder(now: string, old: string): void {
    const { folder } = this.settings;
    if (folder !== old && !folder.startsWith(old + '/')) return;
    const { vaultId } = this.local.load() ?? {};
    this.settings.folder = now + folder.slice(old.length);
    // 端末の記録は、フォルダーの名前で置いてある
    if (vaultId) this.local.adopt(vaultId);
    void this.saveData(this.settings);
    this.explorer?.sync();
    this.notice(`金庫のフォルダーが「${this.settings.folder}」に変わったため、金庫の設定も合わせました。`);
  }
  async changeFolder(folder: string): Promise<boolean> {
    if (folder === this.settings.folder) return false;
    // 金庫のフォルダーは一覧から隠す。普段のファイルが入った所を選ぶと、それも見えなくなる
    const { adapter } = this.app.vault;
    if (await adapter.exists(folder)) {
      const { files, folders } = await adapter.list(folder);
      // OS が勝手に作る物は、数えない
      const others = files.filter((f) => !/(?:^|\/)(?:\.[^/]*|desktop\.ini|Thumbs\.db|Icon\s?)$/i.test(f));
      if (others.length || folders.some((f) => !/^(?:keys|[0-9a-f]{32})(?: .*)?$/.test(f.slice(f.lastIndexOf('/') + 1)))) {
        this.notice(`「${folder}」には、金庫の物でないファイルかフォルダーがあります。空のフォルダーか、金庫のフォルダーを選んでください。`);
        return false;
      }
    }
    if (!(await this.lock())) return false;
    this.settings.folder = folder;
    await this.saveData(this.settings);
    await this.openService();
    for (const v of this.views()) v.mount();
    for (const p of this.panes()) p.mount();
    this.attach();
    return true;
  }

  // ---- 画面をたどる ----

  private views(): KinkoView[] {
    return this.app.workspace.getLeavesOfType(VAULT_VIEW).flatMap((l) => (l.view instanceof KinkoView ? [l.view] : []));
  }
  private itemLeaves(): [WorkspaceLeaf, ItemPane][] {
    const { workspace } = this.app;
    return [...workspace.getLeavesOfType(ITEM_VIEW), ...workspace.getLeavesOfType(ENTRY_VIEW)].flatMap((l) => (l.view instanceof KinkoItemView || l.view instanceof EntryView ? [[l, l.view.pane]] : []));
  }
  private panes(): ItemPane[] {
    return this.itemLeaves().map(([, p]) => p);
  }
  private activePane(): ItemPane | null {
    const { workspace } = this.app;
    return (workspace.getActiveViewOfType(KinkoItemView) ?? workspace.getActiveViewOfType(EntryView))?.pane ?? null;
  }
  private activeUi(): KinkoUi | null {
    return this.app.workspace.getActiveViewOfType(KinkoView)?.ui ?? this.activePane()?.ui ?? null;
  }
  /** 本体は、配置が変わるたびにタブの題を書き直す。金庫の題を付け直す */
  private repaint(): void {
    for (const p of this.panes()) p.paint();
  }
  private onLeafChange(): void {
    this.attach();
    this.repaint();
    const now = this.activeUi();
    // 離れたタブの書きかけは、待たずに保存する。同じノートを別の所で開いても、古い内容から書き始めない
    for (const ui of this.screens) if (ui !== now) void ui.flush().catch(() => undefined);
    this.explorer?.select(this.activePane()?.itemId() ?? null);
  }

  // ---- 開く ----

  /** サイドバーの金庫を開く。差し込めない版では、一覧の画面を開く */
  async activate(): Promise<void> {
    if (!this.settings.sidebar || !(await this.explorer?.reveal())) return this.openVault();
    this.treeState.open = true;
    this.explorer?.refresh();
    await this.unlock();
  }
  /** 一覧の画面を開く。command は、開いた後に行う操作 */
  async openVault(command?: UiCommand, tag?: string): Promise<void> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VAULT_VIEW)[0];
    if (!leaf) {
      leaf = workspace.getLeaf(true);
      await leaf.setViewState({ type: VAULT_VIEW, active: true });
    }
    await workspace.revealLeaf(leaf);
    if (!command || !(await this.unlock())) return;
    const ui = leaf.view instanceof KinkoView ? leaf.view.ui : null;
    if (tag) ui?.findTag?.(tag);
    else ui?.commands()[command]?.();
  }
  /** 項目を、普段のノートと同じように開く。もう開いているタブがあれば、そこへ移る */
  async openItem(id: Id, how: { newTab?: boolean; edit?: boolean; show?: 'merge' | 'history' } = {}): Promise<void> {
    const { workspace } = this.app;
    if (!(await this.unlock())) return;
    const open = this.itemLeaves().find(([, p]) => p.itemId() === id);
    await this.show(open?.[0] ?? workspace.getLeaf(how.newTab ? 'tab' : false), { id, ...(how.show && { show: how.show }) }, !!how.edit, !!open);
  }
  async newNote(parentId: Id | null, name = ''): Promise<void> {
    if (!(await this.unlock())) return;
    await this.show(this.app.workspace.getLeaf(false), { parentId, name }, true, false);
  }
  /** open は、そのタブで、もう同じ項目を見せているか */
  private async show(leaf: WorkspaceLeaf, target: Target, edit: boolean, open: boolean): Promise<void> {
    const { workspace } = this.app;
    const id = 'id' in target ? target.id : null;
    // 続けて押した時は、最後の 1 つだけを通す
    const turn = (this.turns.get(leaf) ?? 0) + 1;
    this.turns.set(leaf, turn);
    const late = (): boolean => this.turns.get(leaf) !== turn;
    // 本体は、前の切り替えが済むまでの指定を、黙って捨てる。通るまで出し直す
    for (let n = 0; !open && n < 100; n++) {
      await leaf.setViewState({ type: ITEM_VIEW, active: true, state: id ? { id } : {} });
      if (late()) return;
      if (leaf.view instanceof KinkoItemView && (!id || leaf.view.pane.itemId() === id)) break;
      await new Promise((done) => window.setTimeout(done, 30));
      if (late()) return;
    }
    await workspace.revealLeaf(leaf);
    if (late()) return;
    workspace.setActiveLeaf(leaf, { focus: true });
    if (Platform.isMobile) workspace.leftSplit.collapse();
    const { view } = leaf;
    const pane = view instanceof KinkoItemView || view instanceof EntryView ? view.pane : null;
    pane?.show(target, edit);
    this.explorer?.select(pane?.itemId() ?? null);
  }

  // ---- 解除 ----

  /** 解除されていなければ、小さな窓を出して待つ。解除できたら true。押した流れの中で呼ぶと、iPhone でもキーボードが出る */
  unlock(): Promise<boolean> {
    const phase = this.service.phase();
    if (phase === 'unlocked') return Promise.resolve(true);
    this.unlocking ??= new Promise<boolean>((done) => {
      const { modal, body } = sheetModal(this.app, phase === 'absent' ? '金庫を作る' : '金庫を開く');
      const { service } = this;
      modal.modalEl.addClass('kinko-unlock');
      modal.modalEl.toggleClass('mod-create', phase === 'absent');
      // iPhone は、閉じる動きが終わるまで onClose を呼ばない。解除した時は、動きを待たずに続ける
      let over = false;
      const finish = (): void => {
        if (over) return;
        over = true;
        stop();
        // 計算の途中で閉じた時は、後から開いたままにしない
        if (service.phase() !== 'unlocked') auth?.cancel();
        auth?.destroy();
        this.unlocking = this.dropUnlock = null;
        done(service.phase() === 'unlocked');
      };
      this.dropUnlock = () => (modal.containerEl.hide(), modal.close(), finish());
      const stop = service.on((ev) => {
        if (ev.type !== 'phase') return;
        modal.containerEl.addClass('kinko-is-leaving');
        modal.close();
        finish();
      });
      modal.onClose = finish;
      modal.open();
      const auth = mountAuthView(body, phase, service, this.host(null), () => 0, true);
      if (this.snapshots?.problem) body.createDiv({ cls: 'kinko-callout kinko-callout-warn', text: this.snapshots.problem });
    });
    return this.unlocking;
  }
  private async whenUnlocked(run: () => void): Promise<void> {
    if (await this.unlock()) run();
  }
  private tellDrafts({ saved, left }: { saved: number; left: number }): void {
    if (saved) this.notice(`前回保存できなかった書きかけを ${saved} 件、保存しました。`);
    if (left) this.notice(`保存できていない書きかけが、この端末に ${left} 件残っています。次に開いた時に、もう一度試します。`);
  }

  // ---- 項目の操作 ----

  private makeActions(): void {
    this.actions?.picker.remove();
    const host = this.host(null);
    this.actions = createActions(
      this.service,
      host,
      createModalController(host),
      {
        open: (id, edit) => void this.openItem(id, { edit: !!edit }),
        newNote: (into) => void this.newNote(into),
        openMerge: (id) => void this.openItem(id, { show: 'merge' }),
        openHistory: (id) => void this.openItem(id, { show: 'history' }),
        save: () => this.saveAll(false),
        removed: () => {
          for (const [leaf, pane] of this.itemLeaves()) {
            const id = pane.itemId();
            if (id && !this.service.item(id)) void leaf.setViewState({ type: 'empty' });
          }
        },
        ...(!Platform.isPhone && { openTab: (id) => void this.openItem(id, { newTab: true }) }),
        putEntry: (item) => void this.createEntry(item),
      },
      () => this.generation,
    );
    // 押した流れの中で開くには、画面のどこかに置いてある必要がある
    document.body.append(this.actions.picker);
  }
  hereEntries(item: ItemInfo | null, note: NoteActs | null, later?: Later): MenuEntry[] {
    return this.actions.hereEntries(item, note, later);
  }
  /** 「…」の最後の 1 行。ロック中は、同じ場所が解除になる */
  lockEntry(): MenuEntry {
    const phase = this.service.phase();
    if (phase === 'unlocked') return { title: '金庫をロック', icon: 'lock', run: () => void this.lock() };
    return { title: phase === 'locked' ? '金庫のロックを解除' : '金庫を作る', icon: 'lock-open', run: () => void this.unlock() };
  }
  /** 項目を開いた時の形。普段のノートの設定に合わせる */
  settingsOpenIn(): 'read' | 'edit' {
    return (this.app.vault as unknown as { getConfig?(key: string): unknown }).getConfig?.('defaultViewMode') === 'preview' ? 'read' : 'edit';
  }
  exportItem(id: Id): void {
    const item = this.service.item(id);
    if (item) void this.actions.exportItem(item);
  }
  /** 普段のフォルダーに、項目を開くだけの小さなファイルを置く。名前だけは、同期先でも見える */
  private async createEntry(item: ItemInfo): Promise<void> {
    const gen = this.generation;
    const name = await createModalController(this.host(null)).prompt({
      title: 'ファイル一覧に入口を置く',
      label: '入口の名前',
      initialValue: displayName(item),
      note: 'この名前だけは暗号化されず、同期先でもロック中でも見えます。見られて困る時は、別の名前にしてください。中身は金庫の中に残ります。',
      confirmLabel: '入口を置く',
    });
    const stem = safeName(name ?? '');
    if (!stem || gen !== this.generation) return;
    const at = this.app.fileManager.getNewFileParent('').path;
    try {
      await this.entries.put(at === '/' ? '' : at, stem, item.id);
      this.notice(`「${at === '/' ? 'Vault の最上位' : at}」に入口を置きました。普段のファイルと同じように、移したり消したりできます。入口を消しても、金庫の中のノートは残ります。`);
    } catch {
      this.notice('入口を置けませんでした。');
    }
  }

  // ---- いつもの画面への差し込み ----

  /** 差し込みを、いまの画面の並びに合わせる。何度呼んでもよい */
  private attach(): void {
    if (!this.app.workspace.layoutReady) return;
    if (this.settings.sidebar) {
      this.explorer ??= explorerTree(
        this.app,
        () => this.settings.folder,
        (box, view) => {
          this.dressBox(box);
          return mountTree(box, this.service, this.host(null), this.treeState, {
            open: (id, ev) => void this.openItem(id, { newTab: !!Keymap.isModEvent(ev) }),
            itemMenu: (item, at) => this.menu(at, this.actions.itemEntries(item)),
            rootMenu: (at) => this.menu(at, this.rootEntries()),
            addMenu: (at) => this.menu(at, this.actions.addEntries(null)),
            unlock: () => {
              this.treeState.open = true;
              void this.unlock();
            },
            lock: () => void this.lock(),
            importFiles: (into, files) => void this.actions.takeFiles(into, files),
            move: (id, to) => void this.actions.move(id, to),
            ...view,
          });
        },
      );
      this.explorer.sync();
    }
    if (this.settings.search) {
      this.search ??= extendSearch(
        this.app,
        () => this.service.phase() === 'unlocked',
        (box) => {
          this.dressBox(box);
          return mountSearchSection(box, this.service, this.host(null), {
            open: (id, ev) => void this.openItem(id, { newTab: !!Keymap.isModEvent(ev) }),
            unlock: () => void this.unlock(),
          });
        },
      );
      this.search.sync();
    }
    if (this.settings.search)
      this.switcher ??= extendSwitcher(this.app, {
        service: () => this.service,
        enabled: () => this.settings.search,
        open: (id, newTab) => void this.openItem(id, { newTab }),
        unlock: () => this.unlock(),
        popup: (close) => {
          this.popups.add(close);
          return () => this.popups.delete(close);
        },
      });
  }
  private dressBox(box: HTMLElement): void {
    box.toggleClass('kinko-is-mobile', Platform.isMobile);
    // iPhone のサイドバーは別の画面にあり、そこでの操作は、本体の画面の見張りに届かない
    for (const type of ['pointerdown', 'wheel', 'touchmove'] as const) box.addEventListener(type, () => this.touch(), { passive: true });
  }
  private detachAll(): void {
    this.explorer?.destroy();
    this.search?.destroy();
    this.switcher?.restore();
    this.explorer = this.search = this.switcher = null;
  }
  /** 設定で、差し込みの有無を変えた時 */
  reattach(): void {
    this.detachAll();
    this.attach();
  }
  /** いつもの画面に差し込めない理由。使えるなら null */
  integrationProblem(part: 'sidebar' | 'search'): string | null {
    return part === 'sidebar' ? (this.explorer?.problem() ?? null) : (this.search?.problem() ?? this.switcher?.problem ?? null);
  }
  snapshotProblem(): string | null {
    return this.snapshots?.problem ?? null;
  }
  private rootEntries(): MenuEntry[] {
    const phase = this.service.phase();
    if (phase !== 'unlocked') return [{ title: phase === 'locked' ? '金庫のロックを解除' : '金庫を作る', icon: 'lock-open', run: () => void this.unlock() }];
    const count = this.service.warnings().length;
    return [
      ...this.actions.addEntries(null),
      'line',
      { title: '一覧の画面で開く（絞り込み・タグ）', icon: 'list-filter', run: () => void this.openVault() },
      { title: 'ごみ箱', icon: 'trash-2', run: () => void this.openVault('trash') },
      { title: count ? `金庫の設定（警告 ${count} 件）` : '金庫の設定', icon: count ? 'alert-triangle' : 'settings', ...(count && { tone: 'warn' as const }), run: () => void this.openVault('settings') },
      { title: '同期を読み直す', icon: 'refresh-cw', run: () => void this.actions.change(() => this.service.refresh(), '同期の最新の状態を読みました。', '読み直せませんでした。') },
      'line',
      { title: lockNote(this.host(null)), icon: 'timer', disabled: true },
      { title: 'いますぐロック', icon: 'lock', run: () => void this.lock() },
    ];
  }

  // ---- ロック ----

  private async saveAll(orStash: boolean): Promise<void> {
    await Promise.all([...this.screens].map((ui) => ui.flush(orStash)));
  }
  /**
   * 編集中の内容を保存してからロックする。ロックできなければ false。
   * auto（自動ロックと終了）の時は、保存できなくても、書きかけを暗号化してこの端末に残し、必ずロックする。
   */
  async lock(auto = false): Promise<boolean> {
    if (this.service.phase() !== 'unlocked') return true;
    try {
      await this.saveAll(auto);
      // 保存を待つ間に、先に済んだ方へ書き足された分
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
    this.editor ??= obsidianEditor(this, (ev, entries) => this.menu(ev, entries));
    return typeof this.editor === 'string' ? this.editor : null;
  }

  /**
   * 開いている間も、いまの状態に合わせて書き換わるメニュー。戻り値を呼ぶと合わせる。
   * entries は、いつ呼んでも同じ並びと数を返す。押した時は、その時の状態で行う。
   */
  liveMenu(menu: Menu, entries: () => MenuEntry[]): () => void {
    const rows: (MenuItem | null)[] = [];
    this.fillMenu(menu, entries(), (n, item) => {
      rows[n] = item;
      item.onClick(() => {
        const now = entries()[n];
        if (now && now !== 'line' && 'run' in now) now.run?.();
      });
    });
    const text = (e: MenuEntry): string => (e === 'line' ? e : 'heading' in e ? e.heading : [e.title, e.icon, !!e.disabled].join('|'));
    let shown = entries().map(text);
    return () => {
      const now = entries();
      for (const [n, e] of now.entries()) {
        const row = rows[n];
        if (!row || e === 'line' || text(e) === shown[n]) continue;
        if ('heading' in e) row.setTitle(e.heading);
        else row.setTitle(e.title).setIcon(e.icon).setDisabled(!!e.disabled);
      }
      shown = now.map(text);
    };
  }
  /** made は、作った行を受け取る（区切り線は除く） */
  fillMenu(menu: Menu, entries: MenuEntry[], made?: (n: number, item: MenuItem) => void): void {
    for (const [n, e] of entries.entries()) {
      if (e === 'line') menu.addSeparator();
      else if ('heading' in e) {
        if (n) menu.addSeparator();
        menu.addItem((i) => {
          i.setTitle(e.heading).setIsLabel(true);
          made?.(n, i);
        });
      }
      else
        menu.addItem((i) => {
          i.setTitle(e.title).setIcon(e.icon).setDisabled(!!e.disabled);
          if (e.checked !== undefined) i.setChecked(e.checked);
          if (e.tone === 'danger') i.setWarning(true);
          if (e.run) i.onClick(e.run);
          made?.(n, i);
        });
    }
  }
  private menu(at: MouseEvent | HTMLElement, entries: MenuEntry[]): void {
    if (!entries.length) return;
    const menu = new Menu();
    // 項目名を OS のメニューに渡さず、ロックした時にすぐ閉じられるようにする
    menu.setUseNativeMenu(false);
    this.fillMenu(menu, entries);
    const close = (): void => void menu.hide();
    this.popups.add(close);
    menu.onHide(() => this.popups.delete(close));
    // iPhone のサイドバーは別の画面にあるので、instanceof では見分けられない
    if ('clientX' in at) menu.showAtMouseEvent(at);
    else {
      const r = at.getBoundingClientRect();
      menu.showAtPosition({ x: r.right, y: r.bottom, left: true, overlap: true }, at.ownerDocument);
    }
  }

  private cover(on: boolean): void {
    // サイドバーの項目名と検索の結果も、同じ瞬間に隠す（iOS は、離れる時に画面の写しを撮る）
    this.explorer?.cover(on);
    this.search?.cover(on);
    if (on) this.closePopups();
    for (const ui of this.screens) ui.cover(on);
  }
  private onHide(): void {
    this.cover(true);
    this.hiddenAt = Date.now();
    if (this.service.phase() !== 'unlocked') return;
    if (this.settings.hideSeconds === 0) void this.lock(true);
    else for (const ui of this.screens) ui.flush().catch(() => undefined);
  }
  private onShow(): void {
    // 背面では時計が止まることがあるので、戻った時に経過時間で決める
    const due = this.idle() || (this.hiddenAt !== null && Date.now() - this.hiddenAt >= this.settings.hideSeconds * 1000);
    this.hiddenAt = null;
    void (async () => {
      if (due) await this.lock(true);
      this.cover(false);
      this.refreshSoon();
    })();
  }
  /** 操作しない時間が、設定の長さを過ぎているか */
  private idle(): boolean {
    return this.service.phase() === 'unlocked' && Date.now() - this.lastActivity >= this.settings.idleMinutes * 60_000;
  }
  /** 操作があった。スリープや背面で見張りの時計が止まっていた間に時間が過ぎていれば、続けずにロックする */
  private touch(): void {
    const late = this.idle();
    this.lastActivity = Date.now();
    if (late) void this.lock(true);
  }
  private checkTimers(): void {
    if (this.service.phase() !== 'unlocked') return;
    const now = Date.now();
    const hidden = this.hiddenAt !== null && now - this.hiddenAt >= this.settings.hideSeconds * 1000;
    if (!hidden && !this.idle()) return;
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

  /** view は、ヘッダーにロックのボタンを出す画面。無ければ出さない */
  host(view: KinkoView | null): KinkoHost {
    return {
      mobile: Platform.isMobile,
      notice: (m) => this.notice(m),
      active: () => this.touch(),
      entries: { count: (ids) => this.entries.count(ids), removed: (ids) => this.entries.soon(ids) },
      settings: () => ({ ...this.settings, openIn: this.settingsOpenIn() }),
      copySecret: (text) => this.clipboard.copy(text, this.settings.clipboardSeconds),
      menu: (at, entries) => this.menu(at, entries),
      pick: (placeholder, options) =>
        new Promise((done) => {
          const modal = new PickModal(this.app, placeholder, options, (value) => {
            this.popups.delete(close);
            done(value);
          });
          // 閉じる時の動きの間も、名前を見せない
          const close = (): void => (modal.containerEl.hide(), modal.close());
          this.popups.add(close);
          modal.open();
        }),
      sheet: ({ title, onClose }) => {
        const { modal, body } = sheetModal(this.app, title);
        const close = (): void => (modal.containerEl.hide(), wipeEl(body), modal.close());
        modal.onClose = () => {
          this.popups.delete(close);
          onClose();
        };
        this.popups.add(close);
        modal.open();
        return { body, close: () => modal.close() };
      },
      closePopups: () => this.closePopups(),
      saveAll: () => this.saveAll(false),
      showLock: (onLock) => view?.showLock(onLock) ?? true,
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
          return navigator.share({ files: [file] }).then(
            () => true,
            (e: unknown) => {
              if (e instanceof DOMException && e.name === 'AbortError') return false;
              throw e;
            },
          );
        }
        const url = URL.createObjectURL(file);
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        a.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
        return true;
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

/** 金庫の小さな窓。全部ここで作る（置き場と大きさは styles.css の kinko-sheet） */
function sheetModal(app: App, title: string): { modal: Modal; body: HTMLElement } {
  const modal = new Modal(app);
  modal.containerEl.addClass('kinko-sheet-space');
  modal.modalEl.addClass('kinko-sheet');
  modal.setTitle(title);
  const body = modal.contentEl.createDiv({ cls: 'kinko-root' });
  body.toggleClass('kinko-is-mobile', Platform.isMobile);
  return { modal, body };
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
