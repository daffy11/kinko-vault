import type { Id, ItemInfo, KinkoHost, KinkoService, SearchHit } from '../core/api.ts';
import type { ModalController } from './modal.ts';
import {
  clearEl,
  el,
  formatDateTime,
  getErrorMessage,
  isAudioMime,
  isImageMime,
  isMarkdownItem,
  isPdfMime,
  isVideoMime,
  type SortMode,
} from './types.ts';

export interface SidebarCallbacks {
  onSelectItem(id: Id): void;
  onCreateNote(parentId: Id | null): Promise<void>;
  onCreateFolder(parentId: Id | null): Promise<void>;
  onImportFiles(parentId: Id | null, files: FileList | File[]): Promise<void>;
  onRenameItem(item: ItemInfo): Promise<void>;
  onMoveItem(item: ItemInfo): Promise<void>;
  onDeleteItem(item: ItemInfo): Promise<void>;
  onRestoreItem(item: ItemInfo): Promise<void>;
}

/** 検索結果を一度に並べる数。全部を並べると、件数の多い金庫で入力が重くなる */
const MAX_ROWS = 200;

export interface SidebarHandle {
  refresh(): void;
  setSelectedItem(id: Id | null): void;
  destroy(): void;
}

export function mountSidebar(
  container: HTMLElement,
  service: KinkoService,
  host: KinkoHost,
  _modal: ModalController,
  callbacks: SidebarCallbacks,
  getGeneration: () => number,
): SidebarHandle {
  clearEl(container);
  let destroyed = false;
  const startGen = getGeneration();

  let selectedId: Id | null = null;
  let activeFolderId: Id | null = null;
  let sortMode: SortMode = 'name-asc';
  let showTrash = false;
  let searchQuery = '';
  let searchHits: SearchHit[] | null = null;
  /** まだ本文を読んでいない件数。null は、探し始める前 */
  let searchLeft: number | null = null;
  let searchTimer: number | null = null;
  let searchAbort: AbortController | null = null;

  const expandedFolders = new Set<Id>();

  const root = el('div', 'kinko-sidebar-inner');

  // 検索バー
  const searchWrap = el('div', 'kinko-search-box');
  const searchIcon = el('span', 'kinko-search-ico');
  host.setIcon(searchIcon, 'search');
  const searchInput = el('input', 'kinko-search-input');
  searchInput.type = 'search';
  searchInput.placeholder = '名前・フォルダー・本文を検索';
  searchInput.setAttribute('aria-label', '名前・フォルダー・本文を検索（空白で区切ると、全部を含む物に絞れます）');
  searchInput.enterKeyHint = 'search';
  searchInput.autocomplete = 'off';
  searchInput.setAttribute('autocapitalize', 'off');
  searchInput.setAttribute('autocorrect', 'off');
  searchInput.spellcheck = false;
  const clearSearchBtn = el('button', 'kinko-icon-btn kinko-search-clear');
  clearSearchBtn.type = 'button';
  clearSearchBtn.setAttribute('aria-label', '検索をクリア');
  host.setIcon(clearSearchBtn, 'x');
  clearSearchBtn.hidden = true;
  searchWrap.append(searchIcon, searchInput, clearSearchBtn);

  // 新規・取り込みツールバー
  const actionsBar = el('div', 'kinko-sidebar-actions');
  const newNoteBtn = makeActionBtn('file-plus', '新規ノート', host);
  const newFolderBtn = makeActionBtn('folder-plus', 'フォルダー', host);
  const importBtn = makeActionBtn('upload', '取り込み', host);
  const photoBtn = makeActionBtn('image-plus', '写真', host);

  // 隠しファイル入力（一般ファイル & iPhone 写真選択）
  const fileInput = el('input', 'kinko-sr-only');
  fileInput.type = 'file';
  fileInput.multiple = true;
  fileInput.tabIndex = -1;

  const photoInput = el('input', 'kinko-sr-only');
  photoInput.type = 'file';
  photoInput.accept = 'image/*';
  photoInput.multiple = true;
  photoInput.tabIndex = -1;

  actionsBar.append(newNoteBtn, newFolderBtn, importBtn, photoBtn, fileInput, photoInput);

  // 切替＆並べ替えバー
  const subBar = el('div', 'kinko-sidebar-subbar');
  const modeTabs = el('div', 'kinko-segmented');
  modeTabs.setAttribute('role', 'tablist');
  const listTab = el('button', 'kinko-seg-btn kinko-is-active', 'すべて');
  listTab.type = 'button';
  listTab.setAttribute('role', 'tab');
  listTab.setAttribute('aria-selected', 'true');
  const trashTab = el('button', 'kinko-seg-btn', 'ごみ箱 (0)');
  trashTab.type = 'button';
  trashTab.setAttribute('role', 'tab');
  trashTab.setAttribute('aria-selected', 'false');
  modeTabs.append(listTab, trashTab);

  const sortSelect = el('select', 'kinko-select');
  sortSelect.setAttribute('aria-label', '並べ替え');
  const sortOptions: Array<[SortMode, string]> = [
    ['name-asc', '名前 (昇順)'],
    ['name-desc', '名前 (降順)'],
    ['modified-desc', '更新 (新しい順)'],
    ['modified-asc', '更新 (古い順)'],
  ];
  for (const [val, label] of sortOptions) {
    const opt = el('option', '', label);
    opt.value = val;
    sortSelect.append(opt);
  }
  subBar.append(modeTabs, sortSelect);

  // 作成先フォルダーの表示（常に高さを一定に保つ）
  const targetBar = el('div', 'kinko-target-bar');
  const targetLabel = el('span', 'kinko-truncate', '作成先: 最上位');
  const targetResetBtn = el('button', 'kinko-link-btn', '最上位に戻す');
  targetResetBtn.type = 'button';
  targetResetBtn.hidden = true;
  targetBar.append(targetLabel, targetResetBtn);

  // 検索の件数と、本文を読んでいる途中かどうか。探している間は同じ場所に出し続ける
  const searchStatus = el('div', 'kinko-search-status');
  searchStatus.setAttribute('role', 'status');
  searchStatus.hidden = true;

  // 一覧本体（ドラッグ＆ドロップ対応）
  const listArea = el('div', 'kinko-tree-area');
  listArea.setAttribute('role', 'tree');
  listArea.setAttribute('aria-label', '金庫の項目一覧');

  const dropBanner = el('div', 'kinko-drop-overlay');
  dropBanner.hidden = true;
  const dropText = el('span', '', 'ここにドロップして金庫へ取り込む');
  dropBanner.append(dropText);

  root.append(searchWrap, actionsBar, subBar, targetBar, searchStatus, listArea);
  container.append(root, dropBanner);

  function isStale(): boolean {
    return destroyed || getGeneration() !== startGen || service.phase() !== 'unlocked';
  }

  function updateTargetBar(): void {
    if (activeFolderId) {
      const folder = service.item(activeFolderId);
      if (folder && folder.kind === 'folder') {
        targetLabel.textContent = `作成先: ${folder.name}`;
        targetResetBtn.hidden = false;
        return;
      }
      activeFolderId = null;
    }
    targetLabel.textContent = '作成先: 最上位';
    targetResetBtn.hidden = true;
  }

  function isItemPendingSync(item: ItemInfo): boolean {
    if (item.kind !== 'file') return false;
    const revs = service.revisions(item.id);
    if (revs.length === 0) return false;
    const rep = revs.find((r) => r.revId === item.revId) ?? revs.find((r) => r.head);
    return rep ? !rep.available : false;
  }

  function sortItems(items: ItemInfo[]): ItemInfo[] {
    const copy = items.slice();
    copy.sort((a, b) => {
      if (a.kind !== b.kind) {
        return a.kind === 'folder' ? -1 : 1;
      }
      switch (sortMode) {
        case 'name-asc':
          return a.name.localeCompare(b.name, 'ja');
        case 'name-desc':
          return b.name.localeCompare(a.name, 'ja');
        case 'modified-desc':
          return b.modifiedAt - a.modifiedAt;
        case 'modified-asc':
          return a.modifiedAt - b.modifiedAt;
      }
    });
    return copy;
  }

  function iconForItem(item: ItemInfo): string {
    if (item.kind === 'folder') return expandedFolders.has(item.id) ? 'folder-open' : 'folder';
    if (isMarkdownItem(item)) return 'file-text';
    if (isImageMime(item.mime, item.name)) return 'image';
    if (isPdfMime(item.mime, item.name)) return 'file-spreadsheet';
    if (isAudioMime(item.mime, item.name)) return 'music';
    if (isVideoMime(item.mime, item.name)) return 'film';
    return 'file';
  }

  function renderList(): void {
    if (isStale()) return;
    // 広い画面では一覧だけ、狭い画面では欄ごと送る
    const scrolled = [listArea, root].map((e) => [e, e.scrollTop] as const);
    clearEl(listArea);
    updateTargetBar();
    const searching = searchQuery.trim().length > 0 && !showTrash;
    root.classList.toggle('kinko-is-searching', searching);
    searchStatus.hidden = !searching;

    const trashItems = service.trash();
    trashTab.textContent = `ごみ箱 (${trashItems.length})`;

    const restoreScroll = () => {
      for (const [e, top] of scrolled) e.scrollTop = top;
    };

    // 検索結果モード
    if (searching) {
      const hits = searchHits ?? [];
      const more = hits.length > MAX_ROWS ? `（近い順に ${MAX_ROWS} 件を表示）` : '';
      const reading = searchLeft ? ` ・ 本文を確認中（残り ${searchLeft} 件）` : '';
      searchStatus.textContent = searchHits === null ? '検索しています…' : `${hits.length} 件${more}${reading}`;
      if (searchHits !== null && hits.length === 0 && !searchLeft) {
        listArea.append(el('div', 'kinko-empty-inline', '一致する項目はありません。'));
      }
      let fuzzy = false;
      for (const hit of hits.slice(0, MAX_ROWS)) {
        const item = service.item(hit.itemId);
        if (!item) continue;
        if (hit.fuzzy && !fuzzy) {
          fuzzy = true;
          listArea.append(el('div', 'kinko-search-divider', '近い候補'));
        }
        listArea.append(buildItemRow(item, 0, hit, false));
      }
      restoreScroll();
      return;
    }

    // ごみ箱モード
    if (showTrash) {
      const sortedTrash = sortItems(trashItems);
      if (sortedTrash.length === 0) {
        listArea.append(el('div', 'kinko-empty-inline', 'ごみ箱に項目はありません。'));
        restoreScroll();
        return;
      }
      for (const item of sortedTrash) {
        listArea.append(buildTrashRow(item));
      }
      restoreScroll();
      return;
    }

    // 通常ツリーモード
    const allItems = service.items();
    if (allItems.length === 0) {
      listArea.append(
        el(
          'div',
          'kinko-empty-inline',
          '項目がまだありません。「新規ノート」や「取り込み」から追加できます。',
        ),
      );
      restoreScroll();
      return;
    }

    const byParent = new Map<Id | null, ItemInfo[]>();
    for (const item of allItems) {
      const pid = item.parentId;
      const bucket = byParent.get(pid) ?? [];
      bucket.push(item);
      byParent.set(pid, bucket);
    }

    const renderBranch = (parentId: Id | null, depth: number, visited: Set<Id>) => {
      const children = sortItems(byParent.get(parentId) ?? []);
      for (const item of children) {
        if (visited.has(item.id)) continue;
        visited.add(item.id);
        listArea.append(buildItemRow(item, depth, null, true));
        if (item.kind === 'folder' && expandedFolders.has(item.id)) {
          renderBranch(item.id, depth + 1, visited);
        }
      }
    };

    renderBranch(null, 0, new Set());
    restoreScroll();
  }

  function buildItemRow(
    item: ItemInfo,
    depth: number,
    hit: SearchHit | null,
    isTree: boolean,
  ): HTMLElement {
    const row = el('div', 'kinko-tree-row');
    row.setAttribute('role', 'treeitem');
    row.dataset.itemId = item.id;
    row.dataset.kind = item.kind;
    if (item.id === selectedId) {
      row.classList.add('kinko-is-selected');
      row.setAttribute('aria-selected', 'true');
    } else if (item.kind === 'folder' && item.id === activeFolderId) {
      row.classList.add('kinko-is-active-folder');
    }
    row.style.paddingLeft = `${8 + depth * 16}px`;

    const mainBtn = el('button', 'kinko-tree-main');
    mainBtn.type = 'button';

    if (isTree && item.kind === 'folder') {
      const chev = el('span', 'kinko-tree-chev');
      host.setIcon(chev, expandedFolders.has(item.id) ? 'chevron-down' : 'chevron-right');
      mainBtn.append(chev);
    } else if (isTree) {
      const spacer = el('span', 'kinko-tree-chev-spacer');
      mainBtn.append(spacer);
    }

    const ico = el('span', 'kinko-ico');
    host.setIcon(ico, iconForItem(item));

    const textCol = el('span', 'kinko-tree-textcol');
    const nameLine = el('span', 'kinko-tree-name', item.name);
    textCol.append(nameLine);

    if (hit?.path) {
      textCol.append(el('span', 'kinko-tree-path', hit.path.replaceAll('/', ' › ')));
    }
    if (hit?.excerpt) {
      textCol.append(el('span', 'kinko-tree-excerpt', hit.excerpt));
    }

    // 状態印（分岐・迷子・同期待ち）
    const pending = isItemPendingSync(item);
    if (item.conflict || item.orphan || pending) {
      const badges = el('span', 'kinko-badges');
      if (item.conflict) {
        badges.append(el('span', 'kinko-badge kinko-badge-warn', '分岐'));
      }
      if (item.orphan) {
        badges.append(el('span', 'kinko-badge kinko-badge-info', '迷子'));
      }
      if (pending) {
        badges.append(el('span', 'kinko-badge kinko-badge-muted', '同期待ち'));
      }
      textCol.append(badges);
    }

    mainBtn.append(ico, textCol);

    mainBtn.addEventListener('click', () => {
      if (item.kind === 'folder' && !isTree) {
        // 検索結果のフォルダーは、検索をやめて一覧の中の場所を開く
        for (let f: ItemInfo | null = item; f; f = f.parentId ? service.item(f.parentId) : null) expandedFolders.add(f.id);
        activeFolderId = item.id;
        searchInput.value = '';
        triggerSearch('');
        listArea.querySelector(`[data-item-id="${item.id}"]`)?.scrollIntoView({ block: 'center' });
      } else if (item.kind === 'folder') {
        if (expandedFolders.has(item.id)) {
          expandedFolders.delete(item.id);
        } else {
          expandedFolders.add(item.id);
        }
        activeFolderId = item.id;
        renderList();
      } else {
        selectedId = item.id;
        activeFolderId = item.parentId;
        renderList();
        callbacks.onSelectItem(item.id);
      }
    });

    // 項目ごとの操作ボタン（名前変更・移動・削除）
    const ops = el('div', 'kinko-row-ops');
    const renameBtn = makeMiniIconBtn('pencil', `${item.name} の名前を変更`, host);
    const moveBtn = makeMiniIconBtn('folder-input', `${item.name} を移動`, host);
    const delBtn = makeMiniIconBtn('trash-2', `${item.name} を削除`, host);

    renameBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void callbacks.onRenameItem(item);
    });
    moveBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void callbacks.onMoveItem(item);
    });
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void callbacks.onDeleteItem(item);
    });

    ops.append(renameBtn, moveBtn, delBtn);
    row.append(mainBtn, ops);

    // フォルダー行へのファイルドロップ対応
    if (item.kind === 'folder') {
      row.addEventListener('dragover', (e) => {
        if (e.dataTransfer && e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          e.stopPropagation();
          row.classList.add('kinko-is-drop-target');
        }
      });
      row.addEventListener('dragleave', () => {
        row.classList.remove('kinko-is-drop-target');
      });
      row.addEventListener('drop', (e) => {
        row.classList.remove('kinko-is-drop-target');
        const files = e.dataTransfer?.files;
        if (files && files.length > 0) {
          e.preventDefault();
          e.stopPropagation();
          dropBanner.hidden = true;
          expandedFolders.add(item.id);
          void callbacks.onImportFiles(item.id, files);
        }
      });
    }

    return row;
  }

  function buildTrashRow(item: ItemInfo): HTMLElement {
    const row = el('div', 'kinko-tree-row kinko-trash-row');
    row.setAttribute('role', 'treeitem');
    const info = el('div', 'kinko-trash-info');
    const ico = el('span', 'kinko-ico');
    host.setIcon(ico, item.kind === 'folder' ? 'folder' : 'file');
    const textCol = el('div', 'kinko-tree-textcol');
    textCol.append(
      el('span', 'kinko-tree-name', item.name),
      el('span', 'kinko-tree-meta', `削除前更新: ${formatDateTime(item.modifiedAt)}`),
    );
    info.append(ico, textCol);

    const restoreBtn = el('button', 'kinko-btn kinko-btn-sm', '復元');
    restoreBtn.type = 'button';
    restoreBtn.addEventListener('click', () => {
      void callbacks.onRestoreItem(item);
    });

    row.append(info, restoreBtn);
    return row;
  }

  // 検索実行（デバウンス + AbortController）。更新時の再検索は前の結果を出したまま差し替える
  function triggerSearch(q: string, keepExistingResults = false): void {
    searchQuery = q;
    clearSearchBtn.hidden = q.length === 0;
    if (!keepExistingResults) listArea.scrollTop = root.scrollTop = 0;
    if (searchTimer !== null) {
      window.clearTimeout(searchTimer);
      searchTimer = null;
    }
    if (searchAbort) {
      searchAbort.abort();
      searchAbort = null;
    }

    const trimmed = q.trim();
    if (trimmed.length === 0) {
      searchHits = null;
      searchLeft = null;
      renderList();
      return;
    }

    if (showTrash) {
      showTrash = false;
      listTab.classList.add('kinko-is-active');
      listTab.setAttribute('aria-selected', 'true');
      trashTab.classList.remove('kinko-is-active');
      trashTab.setAttribute('aria-selected', 'false');
    }

    if (!keepExistingResults && searchHits === null) {
      renderList();
    }

    const delayMs = keepExistingResults ? 60 : 180;
    searchTimer = window.setTimeout(async () => {
      searchTimer = null;
      if (isStale()) return;
      const ac = new AbortController();
      searchAbort = ac;
      try {
        const show = (hits: SearchHit[], left: number | null): void => {
          if (isStale() || ac.signal.aborted) return;
          searchHits = hits;
          searchLeft = left;
          renderList();
        };
        show(await service.search(trimmed, ac.signal, show), null);
      } catch (err) {
        if (isStale() || ac.signal.aborted) return;
        searchHits ??= [];
        searchLeft = null;
        host.notice(getErrorMessage(err, '検索に失敗しました。'));
        renderList();
      }
    }, delayMs);
  }

  searchInput.addEventListener('input', () => {
    triggerSearch(searchInput.value);
  });
  searchInput.addEventListener('keydown', (e) => {
    // スマホでは、Enter でキーボードを閉じて結果を見せる。日本語の変換を確定する Enter は除く（Safari は 229 で知らせる）
    if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229 && host.mobile) searchInput.blur();
  });
  clearSearchBtn.addEventListener('click', () => {
    searchInput.value = '';
    triggerSearch('');
    searchInput.focus();
  });

  listTab.addEventListener('click', () => {
    showTrash = false;
    listTab.classList.add('kinko-is-active');
    listTab.setAttribute('aria-selected', 'true');
    trashTab.classList.remove('kinko-is-active');
    trashTab.setAttribute('aria-selected', 'false');
    renderList();
  });

  trashTab.addEventListener('click', () => {
    showTrash = true;
    trashTab.classList.add('kinko-is-active');
    trashTab.setAttribute('aria-selected', 'true');
    listTab.classList.remove('kinko-is-active');
    listTab.setAttribute('aria-selected', 'false');
    renderList();
  });

  sortSelect.addEventListener('change', () => {
    sortMode = sortSelect.value as SortMode;
    renderList();
  });

  targetResetBtn.addEventListener('click', () => {
    activeFolderId = null;
    renderList();
  });

  newNoteBtn.addEventListener('click', () => {
    void callbacks.onCreateNote(activeFolderId);
  });
  newFolderBtn.addEventListener('click', () => {
    void callbacks.onCreateFolder(activeFolderId);
  });
  importBtn.addEventListener('click', () => {
    fileInput.value = '';
    fileInput.click();
  });
  photoBtn.addEventListener('click', () => {
    photoInput.value = '';
    photoInput.click();
  });

  fileInput.addEventListener('change', () => {
    if (fileInput.files && fileInput.files.length > 0) {
      const list = Array.from(fileInput.files);
      void callbacks.onImportFiles(activeFolderId, list).finally(() => {
        fileInput.value = '';
      });
    }
  });
  photoInput.addEventListener('change', () => {
    if (photoInput.files && photoInput.files.length > 0) {
      const list = Array.from(photoInput.files);
      void callbacks.onImportFiles(activeFolderId, list).finally(() => {
        photoInput.value = '';
      });
    }
  });

  // サイドバー全体へのドラッグ＆ドロップ
  let dragDepth = 0;
  root.addEventListener('dragenter', (e) => {
    if (e.dataTransfer && e.dataTransfer.types.includes('Files')) {
      e.preventDefault();
      dragDepth++;
      dropBanner.hidden = false;
    }
  });
  root.addEventListener('dragover', (e) => {
    if (e.dataTransfer && e.dataTransfer.types.includes('Files')) {
      e.preventDefault();
    }
  });
  root.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      dropBanner.hidden = true;
    }
  });
  root.addEventListener('drop', (e) => {
    dragDepth = 0;
    dropBanner.hidden = true;
    const files = e.dataTransfer?.files;
    if (files && files.length > 0) {
      e.preventDefault();
      void callbacks.onImportFiles(activeFolderId, files);
    }
  });

  // 初期表示で最上位フォルダーは軽く展開しておくか、閉じた状態にするか -> 最初は最上位フォルダーを展開して見やすく
  for (const item of service.items()) {
    if (item.kind === 'folder' && item.parentId === null) {
      expandedFolders.add(item.id);
    }
  }
  renderList();

  return {
    refresh() {
      if (isStale()) return;
      if (searchQuery.trim().length > 0 && !showTrash) {
        triggerSearch(searchQuery, true);
      } else {
        renderList();
      }
    },
    setSelectedItem(id: Id | null) {
      selectedId = id;
      if (id) {
        // 選択項目の親フォルダーを自動展開
        let cur = service.item(id);
        let guard = 0;
        while (cur && cur.parentId && guard < 32) {
          expandedFolders.add(cur.parentId);
          cur = service.item(cur.parentId);
          guard++;
        }
      }
      renderList();
    },
    destroy() {
      destroyed = true;
      if (searchTimer !== null) {
        window.clearTimeout(searchTimer);
        searchTimer = null;
      }
      if (searchAbort) {
        searchAbort.abort();
        searchAbort = null;
      }
      searchQuery = '';
      searchHits = null;
      searchInput.value = '';
      expandedFolders.clear();
      clearEl(container);
    },
  };
}

function makeActionBtn(icon: string, label: string, host: KinkoHost): HTMLButtonElement {
  const btn = el('button', 'kinko-btn kinko-btn-sm kinko-action-btn');
  btn.type = 'button';
  const ico = el('span', 'kinko-ico');
  host.setIcon(ico, icon);
  const txt = el('span', '', label);
  btn.append(ico, txt);
  return btn;
}

function makeMiniIconBtn(icon: string, ariaLabel: string, host: KinkoHost): HTMLButtonElement {
  const btn = el('button', 'kinko-mini-icon-btn');
  btn.type = 'button';
  btn.setAttribute('aria-label', ariaLabel);
  btn.title = ariaLabel;
  host.setIcon(btn, icon);
  return btn;
}

export async function importFilesIntoVault(
  service: KinkoService,
  parentId: Id | null,
  files: FileList | File[],
): Promise<Id[]> {
  const created: Id[] = [];
  const arr = Array.from(files);
  for (const file of arr) {
    const buf = await file.arrayBuffer();
    const id = await service.createFile(parentId, file.name, file.type || null, new Uint8Array(buf));
    created.push(id);
  }
  return created;
}
