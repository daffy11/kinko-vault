import type { Id, ItemInfo, KinkoHost, KinkoService, KinkoUi, VaultEvent, VaultPhase } from '../core/api.ts';
import { mountAuthView, type AuthViewHandle } from './auth-view.ts';
import { mountMediaView, type MediaViewHandle } from './media-view.ts';
import { mountHistoryView, mountMergeView, type SubViewHandle } from './merge-history-view.ts';
import { createModalController, type ModalController } from './modal.ts';
import { mountNoteView, type NoteViewHandle } from './note-view.ts';
import { mountSettingsView, type SettingsViewHandle } from './settings-view.ts';
import { importFilesIntoVault, mountSidebar, type SidebarHandle } from './sidebar.ts';
import { clearEl, el, getErrorMessage, isTextItem, type MainPanelMode } from './types.ts';

export function createKinkoApp(
  rootContainer: HTMLElement,
  service: KinkoService,
  host: KinkoHost,
): KinkoUi {
  clearEl(rootContainer);

  let destroyed = false;
  let generation = 0;
  let currentPhase: VaultPhase = service.phase();
  let mainMode: MainPanelMode = { kind: 'empty' };
  let mobileView: 'list' | 'detail' = 'list';

  // ルート構造（container query の入れ物）
  const rootEl = el('div', 'kinko-root');
  if (host.mobile) {
    rootEl.classList.add('kinko-is-mobile');
  }
  rootEl.dataset.mobileView = mobileView;

  const contentHost = el('div', 'kinko-content-host');
  const modalHost = el('div', 'kinko-modal-host');
  modalHost.hidden = true;

  // cover(true) 用の不透明な覆い（同期的に表示）
  const coverEl = el('div', 'kinko-cover');
  coverEl.hidden = true;
  const coverInner = el('div', 'kinko-cover-inner');
  const coverIco = el('div', 'kinko-cover-ico');
  host.setIcon(coverIco, 'shield');
  coverInner.append(coverIco, el('div', 'kinko-cover-title', 'Kinko Vault を保護中'));
  coverEl.append(coverInner);

  rootEl.append(contentHost, modalHost, coverEl);
  rootContainer.append(rootEl);

  const modal: ModalController = createModalController(modalHost, host);

  // アクティブなサブビュー参照
  let authHandle: AuthViewHandle | null = null;
  let sidebarHandle: SidebarHandle | null = null;
  let activeNote: NoteViewHandle | null = null;
  let activeMedia: MediaViewHandle | null = null;
  let activeSubView: SubViewHandle | null = null;
  let activeSettings: SettingsViewHandle | null = null;

  // アンロック時シェル内の参照
  let mainPaneEl: HTMLElement | null = null;
  let backToListBtn: HTMLButtonElement | null = null;
  let warnBadgeEl: HTMLElement | null = null;
  let topTitleEl: HTMLElement | null = null;
  let locking = false;

  const getGeneration = (): number => generation;

  function setMobileView(view: 'list' | 'detail'): void {
    mobileView = view;
    rootEl.dataset.mobileView = view;
    if (backToListBtn) {
      backToListBtn.hidden = view !== 'detail';
    }
  }

  /** アンロック中の一覧・編集器・プレビュー・canvas・入力・Blob をすべて同期的に破棄する */
  function wipeUnlockedSync(): void {
    generation++;
    modal.closeAllSync();

    if (activeNote) {
      activeNote.destroy();
      activeNote = null;
    }
    if (activeMedia) {
      activeMedia.destroy();
      activeMedia = null;
    }
    if (activeSubView) {
      activeSubView.destroy();
      activeSubView = null;
    }
    if (activeSettings) {
      activeSettings.destroy();
      activeSettings = null;
    }
    if (sidebarHandle) {
      sidebarHandle.destroy();
      sidebarHandle = null;
    }
    if (authHandle) {
      authHandle.destroy();
      authHandle = null;
    }

    mainPaneEl = null;
    backToListBtn = null;
    warnBadgeEl = null;
    topTitleEl = null;
    mainMode = { kind: 'empty' };
    mobileView = 'list';
    rootEl.dataset.mobileView = 'list';

    clearEl(contentHost);
  }

  function destroyMainPanel(): void {
    if (activeNote) {
      activeNote.destroy();
      activeNote = null;
    }
    if (activeMedia) {
      activeMedia.destroy();
      activeMedia = null;
    }
    if (activeSubView) {
      activeSubView.destroy();
      activeSubView = null;
    }
    if (activeSettings) {
      activeSettings.destroy();
      activeSettings = null;
    }
    if (mainPaneEl) {
      clearEl(mainPaneEl);
    }
  }

  function updateWarningBadge(): void {
    if (!warnBadgeEl) return;
    const count = service.warnings().length;
    warnBadgeEl.textContent = String(count);
    warnBadgeEl.hidden = count === 0;
  }

  async function flushActiveEditor(): Promise<void> {
    if (activeNote) {
      await activeNote.flush();
    }
  }

  async function tryFlushBeforeNavigate(): Promise<boolean> {
    try {
      await flushActiveEditor();
      return true;
    } catch {
      // 保存失敗の通知は note-view 側で出しているため、画面を移らず編集中の内容を守る
      return false;
    }
  }

  async function handleLockClick(): Promise<void> {
    if (locking || service.phase() !== 'unlocked') return;
    locking = true;
    try {
      await flushActiveEditor();
    } catch (err) {
      locking = false;
      host.notice(`保存に失敗したためロックを中止しました: ${getErrorMessage(err, '保存エラー')}`);
      return;
    }
    locking = false;
    if (!destroyed && service.phase() === 'unlocked') {
      service.lock();
    }
  }

  function renderEmptyMain(): void {
    if (!mainPaneEl) return;
    destroyMainPanel();
    mainMode = { kind: 'empty' };
    sidebarHandle?.setSelectedItem(null);

    const panel = el('div', 'kinko-empty-panel');
    const ico = el('div', 'kinko-empty-ico');
    host.setIcon(ico, 'vault');
    panel.append(
      ico,
      el('h3', 'kinko-empty-title', '項目が選ばれていません'),
      el(
        'p',
        'kinko-empty-desc',
        '左の一覧からノートやファイルを選ぶか、「新規ノート」「取り込み」で金庫へ追加してください。',
      ),
    );
    mainPaneEl.append(panel);
  }

  async function openItem(id: Id): Promise<void> {
    if (destroyed || service.phase() !== 'unlocked' || !mainPaneEl) return;
    if (activeNote && activeNote.itemId === id && mainMode.kind === 'item') {
      setMobileView('detail');
      return;
    }

    const genAtStart = generation;
    if (!(await tryFlushBeforeNavigate())) return;
    if (destroyed || genAtStart !== generation || service.phase() !== 'unlocked' || !mainPaneEl) {
      return;
    }

    const item = service.item(id);
    if (!item || item.kind !== 'file') {
      renderEmptyMain();
      return;
    }

    destroyMainPanel();
    mainMode = { kind: 'item', itemId: id };
    sidebarHandle?.setSelectedItem(id);
    setMobileView('detail');
    if (topTitleEl) {
      topTitleEl.textContent = item.name;
    }

    if (isTextItem(item)) {
      activeNote = mountNoteView(
        mainPaneEl,
        item,
        service,
        host,
        {
          onOpenItem: (targetId) => void openItem(targetId),
          onOpenMerge: (targetId) => void openMerge(targetId),
          onOpenHistory: (targetId) => void openHistory(targetId),
          onExportItem: (it) => void handleExportItem(it),
          onRenameItem: (it) => void handleRenameItem(it),
          onMoveItem: (it) => void handleMoveItem(it),
          onDeleteItem: (it) => void handleDeleteItem(it),
        },
        getGeneration,
      );
    } else {
      activeMedia = mountMediaView(
        mainPaneEl,
        item,
        service,
        host,
        {
          onOpenMerge: (targetId) => void openMerge(targetId),
          onOpenHistory: (targetId) => void openHistory(targetId),
          onExportItem: (it) => void handleExportItem(it),
          onRenameItem: (it) => void handleRenameItem(it),
          onMoveItem: (it) => void handleMoveItem(it),
          onDeleteItem: (it) => void handleDeleteItem(it),
        },
        getGeneration,
      );
    }
  }

  async function openMerge(id: Id): Promise<void> {
    if (destroyed || service.phase() !== 'unlocked' || !mainPaneEl) return;
    const genAtStart = generation;
    if (!(await tryFlushBeforeNavigate())) return;
    if (destroyed || genAtStart !== generation || service.phase() !== 'unlocked' || !mainPaneEl) return;

    const item = service.item(id);
    if (!item) return;

    destroyMainPanel();
    mainMode = { kind: 'merge', itemId: id };
    setMobileView('detail');
    if (topTitleEl) topTitleEl.textContent = `分岐の統合: ${item.name}`;

    activeSubView = mountMergeView(
      mainPaneEl,
      item,
      service,
      host,
      () => void openItem(id),
      getGeneration,
    );
  }

  async function openHistory(id: Id): Promise<void> {
    if (destroyed || service.phase() !== 'unlocked' || !mainPaneEl) return;
    const genAtStart = generation;
    if (!(await tryFlushBeforeNavigate())) return;
    if (destroyed || genAtStart !== generation || service.phase() !== 'unlocked' || !mainPaneEl) return;

    const item = service.item(id);
    if (!item) return;

    destroyMainPanel();
    mainMode = { kind: 'history', itemId: id };
    setMobileView('detail');
    if (topTitleEl) topTitleEl.textContent = `版の履歴: ${item.name}`;

    activeSubView = mountHistoryView(
      mainPaneEl,
      item,
      service,
      host,
      modal,
      () => void openItem(id),
      getGeneration,
    );
  }

  async function openSettings(): Promise<void> {
    if (destroyed || service.phase() !== 'unlocked' || !mainPaneEl) return;
    const genAtStart = generation;
    if (!(await tryFlushBeforeNavigate())) return;
    if (destroyed || genAtStart !== generation || service.phase() !== 'unlocked' || !mainPaneEl) return;

    destroyMainPanel();
    mainMode = { kind: 'settings' };
    setMobileView('detail');
    if (topTitleEl) topTitleEl.textContent = '金庫の設定';

    activeSettings = mountSettingsView(
      mainPaneEl,
      service,
      host,
      modal,
      () => {
        setMobileView('list');
        if (topTitleEl) topTitleEl.textContent = 'Kinko Vault';
        renderEmptyMain();
      },
      getGeneration,
    );
  }

  async function handleExportItem(item: ItemInfo): Promise<void> {
    if (destroyed || service.phase() !== 'unlocked') return;
    const ok = await modal.confirm({
      title: '端末へ書き出す（平文）',
      message: `「${item.name}」を端末のストレージへ書き出しますか？`,
      warning:
        '書き出したファイルは暗号化されていない平文になります。利用後は端末側から安全に削除してください。',
      confirmLabel: '平文のまま書き出す',
      danger: true,
    });
    if (!ok || destroyed || service.phase() !== 'unlocked') return;
    const genAtStart = generation;
    try {
      const data = await service.read(item.id);
      if (destroyed || genAtStart !== generation || service.phase() !== 'unlocked') return;
      await host.exportFile(item.name, item.mime ?? 'application/octet-stream', data);
      if (!destroyed && genAtStart === generation) {
        host.notice('ファイルを書き出しました。');
      }
    } catch (err) {
      if (!destroyed && genAtStart === generation) {
        host.notice(getErrorMessage(err, '書き出しに失敗しました。'));
      }
    }
  }

  async function handleCreateNote(parentId: Id | null): Promise<void> {
    const rawName = await modal.prompt({
      title: '新規ノートを作成',
      label: 'ノート名（.md が無い場合は自動で付きます）',
      placeholder: '例: 銀行口座メモ.md',
      confirmLabel: '作成',
    });
    if (!rawName || destroyed || service.phase() !== 'unlocked') return;
    const name = rawName.toLowerCase().endsWith('.md') ? rawName : `${rawName}.md`;
    const genAtStart = generation;
    try {
      const id = await service.createFile(parentId, name, 'text/markdown', new Uint8Array());
      if (destroyed || genAtStart !== generation || service.phase() !== 'unlocked') return;
      sidebarHandle?.refresh();
      await openItem(id);
    } catch (err) {
      if (!destroyed && genAtStart === generation) {
        host.notice(getErrorMessage(err, 'ノートの作成に失敗しました。'));
      }
    }
  }

  async function handleCreateFolder(parentId: Id | null): Promise<void> {
    const name = await modal.prompt({
      title: '新規フォルダーを作成',
      label: 'フォルダー名',
      placeholder: '例: 身分証・契約書',
      confirmLabel: '作成',
    });
    if (!name || destroyed || service.phase() !== 'unlocked') return;
    const genAtStart = generation;
    try {
      await service.createFolder(parentId, name);
      if (destroyed || genAtStart !== generation || service.phase() !== 'unlocked') return;
      sidebarHandle?.refresh();
      host.notice('フォルダーを作成しました。');
    } catch (err) {
      if (!destroyed && genAtStart === generation) {
        host.notice(getErrorMessage(err, 'フォルダーの作成に失敗しました。'));
      }
    }
  }

  async function handleImportFiles(parentId: Id | null, files: FileList | File[]): Promise<void> {
    const genAtStart = generation;
    try {
      const ids = await importFilesIntoVault(service, parentId, files);
      if (destroyed || genAtStart !== generation || service.phase() !== 'unlocked') return;
      sidebarHandle?.refresh();
      if (ids.length === 1 && ids[0]) {
        host.notice('ファイルを取り込みました。');
        await openItem(ids[0]);
      } else if (ids.length > 1) {
        host.notice(`${ids.length} 件のファイルを取り込みました。`);
      }
    } catch (err) {
      if (!destroyed && genAtStart === generation) {
        host.notice(getErrorMessage(err, 'ファイルの取り込みに失敗しました。'));
      }
    }
  }

  async function handleRenameItem(item: ItemInfo): Promise<void> {
    const nextName = await modal.prompt({
      title: '名前を変更',
      label: '新しい名前',
      initialValue: item.name,
      confirmLabel: '変更する',
    });
    if (!nextName || nextName === item.name || destroyed || service.phase() !== 'unlocked') return;
    const genAtStart = generation;
    try {
      await service.rename(item.id, nextName);
      if (destroyed || genAtStart !== generation || service.phase() !== 'unlocked') return;
      sidebarHandle?.refresh();
      activeNote?.onItemsUpdated();
      activeMedia?.onItemsUpdated();
      host.notice('名前を変更しました。');
    } catch (err) {
      if (!destroyed && genAtStart === generation) {
        host.notice(getErrorMessage(err, '名前変更に失敗しました。'));
      }
    }
  }

  function collectDescendantIds(rootId: Id, items: ItemInfo[]): Set<Id> {
    const set = new Set<Id>([rootId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const it of items) {
        if (it.parentId && set.has(it.parentId) && !set.has(it.id)) {
          set.add(it.id);
          changed = true;
        }
      }
    }
    return set;
  }

  async function handleMoveItem(item: ItemInfo): Promise<void> {
    const allItems = service.items();
    const excludeIds = item.kind === 'folder' ? collectDescendantIds(item.id, allItems) : new Set<Id>();
    const picked = await modal.pickFolder({
      title: `「${item.name}」の移動先`,
      folders: allItems.filter((it) => it.kind === 'folder'),
      currentParentId: item.parentId,
      excludeIds,
    });
    if (picked === undefined || picked === item.parentId || destroyed || service.phase() !== 'unlocked') {
      return;
    }
    const genAtStart = generation;
    try {
      await service.move(item.id, picked);
      if (destroyed || genAtStart !== generation || service.phase() !== 'unlocked') return;
      sidebarHandle?.refresh();
      host.notice('移動しました。');
    } catch (err) {
      if (!destroyed && genAtStart === generation) {
        host.notice(getErrorMessage(err, '移動に失敗しました。'));
      }
    }
  }

  async function handleDeleteItem(item: ItemInfo): Promise<void> {
    const ok = await modal.confirm({
      title: 'ごみ箱へ移動',
      message:
        item.kind === 'folder'
          ? `フォルダー「${item.name}」と中身をごみ箱へ移動しますか？`
          : `「${item.name}」をごみ箱へ移動しますか？`,
      warning: '削除した項目は「ごみ箱」タブからいつでも復元できます。',
      confirmLabel: '削除する',
      danger: true,
    });
    if (!ok || destroyed || service.phase() !== 'unlocked') return;
    const genAtStart = generation;
    try {
      await service.remove(item.id);
      if (destroyed || genAtStart !== generation || service.phase() !== 'unlocked') return;
      if (
        (mainMode.kind === 'item' || mainMode.kind === 'merge' || mainMode.kind === 'history') &&
        !service.item(mainMode.itemId)
      ) {
        renderEmptyMain();
        setMobileView('list');
      }
      sidebarHandle?.refresh();
      host.notice('ごみ箱へ移動しました。');
    } catch (err) {
      if (!destroyed && genAtStart === generation) {
        host.notice(getErrorMessage(err, '削除に失敗しました。'));
      }
    }
  }

  async function handleRestoreItem(item: ItemInfo): Promise<void> {
    const genAtStart = generation;
    try {
      await service.restore(item.id);
      if (destroyed || genAtStart !== generation || service.phase() !== 'unlocked') return;
      sidebarHandle?.refresh();
      host.notice('項目を復元しました。');
    } catch (err) {
      if (!destroyed && genAtStart === generation) {
        host.notice(getErrorMessage(err, '復元に失敗しました。'));
      }
    }
  }

  function renderUnlockedShell(): void {
    clearEl(contentHost);

    const shell = el('div', 'kinko-shell');

    // 常に見える上部バー（狭い画面の戻るボタン・タイトル・再読込・設定・ロック）
    const topbar = el('header', 'kinko-topbar');
    const leftGroup = el('div', 'kinko-topbar-left');

    backToListBtn = el('button', 'kinko-btn kinko-btn-sm kinko-back-btn');
    backToListBtn.type = 'button';
    const backIco = el('span', 'kinko-ico');
    host.setIcon(backIco, 'arrow-left');
    backToListBtn.append(backIco, el('span', '', '一覧'));
    backToListBtn.hidden = true;
    backToListBtn.addEventListener('click', () => {
      void (async () => {
        if (!(await tryFlushBeforeNavigate())) return;
        if (destroyed || service.phase() !== 'unlocked') return;
        setMobileView('list');
        if (topTitleEl) topTitleEl.textContent = 'Kinko Vault';
      })();
    });

    const brandIco = el('span', 'kinko-ico kinko-brand-ico');
    host.setIcon(brandIco, 'shield-check');
    topTitleEl = el('span', 'kinko-topbar-title', 'Kinko Vault');
    leftGroup.append(backToListBtn, brandIco, topTitleEl);

    const rightGroup = el('div', 'kinko-topbar-right');

    const refreshBtn = el('button', 'kinko-icon-btn');
    refreshBtn.type = 'button';
    refreshBtn.setAttribute('aria-label', '同期の変更を再読込');
    refreshBtn.title = '同期の変更を再読込';
    host.setIcon(refreshBtn, 'refresh-cw');
    refreshBtn.addEventListener('click', async () => {
      const genAtStart = generation;
      refreshBtn.disabled = true;
      try {
        await service.refresh();
        if (!destroyed && genAtStart === generation) {
          host.notice('同期の最新状態を読み込みました。');
        }
      } catch (err) {
        if (!destroyed && genAtStart === generation) {
          host.notice(getErrorMessage(err, '再読込に失敗しました。'));
        }
      } finally {
        if (!destroyed && genAtStart === generation) {
          refreshBtn.disabled = false;
        }
      }
    });

    const settingsBtn = el('button', 'kinko-btn kinko-btn-sm kinko-settings-btn');
    settingsBtn.type = 'button';
    const setIco = el('span', 'kinko-ico');
    host.setIcon(setIco, 'settings');
    warnBadgeEl = el('span', 'kinko-warn-pill', '0');
    warnBadgeEl.hidden = true;
    settingsBtn.append(setIco, el('span', 'kinko-btn-label-opt', '設定'), warnBadgeEl);
    settingsBtn.addEventListener('click', () => {
      void openSettings();
    });

    // 常に見える「ロック」ボタン
    const lockBtn = el('button', 'kinko-btn kinko-btn-sm kinko-btn-lock');
    lockBtn.type = 'button';
    const lockIco = el('span', 'kinko-ico');
    host.setIcon(lockIco, 'lock');
    lockBtn.append(lockIco, el('span', '', 'ロック'));
    lockBtn.addEventListener('click', () => {
      void handleLockClick();
    });

    rightGroup.append(refreshBtn, settingsBtn, lockBtn);
    topbar.append(leftGroup, rightGroup);

    // 2 列ワークスペース（幅が狭い入れ物では container query で 1 列切替）
    const workspace = el('div', 'kinko-workspace');
    const sidebarPane = el('aside', 'kinko-sidebar');
    sidebarPane.setAttribute('aria-label', '項目の一覧');
    mainPaneEl = el('main', 'kinko-main');
    mainPaneEl.setAttribute('aria-label', '項目の表示と編集');
    workspace.append(sidebarPane, mainPaneEl);

    shell.append(topbar, workspace);
    contentHost.append(shell);

    sidebarHandle = mountSidebar(
      sidebarPane,
      service,
      host,
      modal,
      {
        onSelectItem: (id) => void openItem(id),
        onCreateNote: handleCreateNote,
        onCreateFolder: handleCreateFolder,
        onImportFiles: handleImportFiles,
        onRenameItem: handleRenameItem,
        onMoveItem: handleMoveItem,
        onDeleteItem: handleDeleteItem,
        onRestoreItem: handleRestoreItem,
      },
      getGeneration,
    );

    updateWarningBadge();
    renderEmptyMain();
  }

  function renderPhase(nextPhase: VaultPhase): void {
    currentPhase = nextPhase;
    // ロックまたは未作成になった瞬間、同期的にすべての平文・DOM・canvas・Blob を破棄する
    wipeUnlockedSync();
    if (destroyed) return;

    if (nextPhase === 'unlocked') {
      renderUnlockedShell();
    } else {
      authHandle = mountAuthView(contentHost, nextPhase, service, host, getGeneration);
    }
  }

  function handleVaultEvent(ev: VaultEvent): void {
    if (destroyed) return;
    switch (ev.type) {
      case 'phase':
        if (ev.phase !== 'unlocked') {
          // 同期処理の中で確実にすべての平文 DOM と参照を消去する
          renderPhase(ev.phase);
        } else if (currentPhase !== 'unlocked') {
          renderPhase('unlocked');
        }
        break;
      case 'items':
        if (currentPhase !== 'unlocked') return;
        sidebarHandle?.refresh();
        activeNote?.onItemsUpdated();
        activeMedia?.onItemsUpdated();
        break;
      case 'warnings':
        if (currentPhase !== 'unlocked') return;
        updateWarningBadge();
        activeSettings?.refreshWarnings();
        break;
      case 'progress':
        if (currentPhase !== 'unlocked') return;
        activeSettings?.updateProgress(ev.label, ev.done, ev.total);
        break;
    }
  }

  // スマホのキーボードが出ると、画面全体が低くなる。入力中の欄と、その送信ボタンを見える所へ送る
  let lastHeight = 0;
  const resizeWatch = new ResizeObserver(() => {
    const height = rootEl.clientHeight;
    const shrunk = height < lastHeight;
    lastHeight = height;
    const active = rootEl.ownerDocument.activeElement;
    if (!shrunk || !active || !rootEl.contains(active)) return;
    if (active.matches('input, textarea, select')) {
      active.closest('form, .kinko-modal')?.querySelector('button[type="submit"], .kinko-modal-footer')?.scrollIntoView({ block: 'nearest' });
      active.scrollIntoView({ block: 'nearest' });
    } else activeNote?.keepCursorVisible();
  });
  resizeWatch.observe(rootEl);

  const unsubscribe = service.on(handleVaultEvent);
  renderPhase(currentPhase);

  return {
    async flush() {
      if (destroyed || service.phase() !== 'unlocked') return;
      await flushActiveEditor();
    },
    cover(on: boolean) {
      // 同期的に不透明な覆いで隠す
      coverEl.hidden = !on;
      rootEl.classList.toggle('kinko-is-covered', on);
    },
    open(id: Id) {
      if (destroyed || service.phase() !== 'unlocked') return;
      void openItem(id);
    },
    destroy() {
      destroyed = true;
      resizeWatch.disconnect();
      unsubscribe();
      wipeUnlockedSync();
      clearEl(rootContainer);
    },
  };
}
