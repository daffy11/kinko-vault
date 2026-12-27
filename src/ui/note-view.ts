import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { markdown } from '@codemirror/lang-markdown';
import {
  bracketMatching,
  defaultHighlightStyle,
  HighlightStyle,
  syntaxHighlighting,
} from '@codemirror/language';
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search';
import { EditorSelection, EditorState } from '@codemirror/state';
import { drawSelection, EditorView, highlightActiveLine, keymap, placeholder } from '@codemirror/view';
import type { Id, ItemInfo, KinkoHost, KinkoService } from '../core/api.ts';
import { mountMarkdownPreview, type PreviewHandle } from './markdown-preview.ts';
import { clearEl, el, getErrorCode, getErrorMessage, isMarkdownItem } from './types.ts';

export interface NoteViewCallbacks {
  onOpenItem(id: Id): void;
  onOpenMerge(id: Id): void;
  onOpenHistory(id: Id): void;
  onExportItem(item: ItemInfo): void;
  onRenameItem(item: ItemInfo): void;
  onMoveItem(item: ItemInfo): void;
  onDeleteItem(item: ItemInfo): void;
}

export interface NoteViewHandle {
  itemId: Id;
  flush(): Promise<void>;
  onItemsUpdated(): void;
  /** 画面が低くなった時に、書いている行を見える所へ送る */
  keepCursorVisible(): void;
  destroy(): void;
}

type SaveStatus = 'loading' | 'saved' | 'dirty' | 'saving' | 'error' | 'unavailable';

const AUTOSAVE_DELAY_MS = 10_000;

export function mountNoteView(
  container: HTMLElement,
  initialItem: ItemInfo,
  service: KinkoService,
  host: KinkoHost,
  callbacks: NoteViewCallbacks,
  getGeneration: () => number,
): NoteViewHandle {
  clearEl(container);
  let destroyed = false;
  const startGen = getGeneration();
  const itemId = initialItem.id;

  let currentItem: ItemInfo = initialItem;
  let baseRevId: Id = initialItem.revId;
  let usesCrlf = false;
  let savedText = '';
  let dirty = false;
  let saving = false;
  let saveQueued = false;
  let savePromise: Promise<void> | null = null;
  let autoSaveTimer: number | null = null;
  let mode: 'edit' | 'preview' = 'edit';
  let loaded = false;
  let applyingRemote = false;
  let autoReloadSeq = 0;
  let editorView: EditorView | null = null;
  let previewHandle: PreviewHandle | null = null;
  let remoteNewRevId: Id | null = null;

  const isMd = isMarkdownItem(initialItem);

  const root = el('div', 'kinko-note-view');

  // ヘッダー（タイトル・保存状態・モード切替・操作）
  const header = el('div', 'kinko-detail-header');
  const titleBlock = el('div', 'kinko-detail-title-block');
  const titleEl = el('h2', 'kinko-detail-title', initialItem.name);
  const saveStatusEl = el('span', 'kinko-save-status', '読み込み中…');
  saveStatusEl.setAttribute('aria-live', 'polite');
  titleBlock.append(titleEl, saveStatusEl);

  const controls = el('div', 'kinko-detail-controls');

  const modeSeg = el('div', 'kinko-segmented');
  const editTabBtn = el('button', 'kinko-seg-btn kinko-is-active', '編集');
  editTabBtn.type = 'button';
  const previewTabBtn = el('button', 'kinko-seg-btn', 'プレビュー');
  previewTabBtn.type = 'button';
  if (isMd) {
    modeSeg.append(editTabBtn, previewTabBtn);
    controls.append(modeSeg);
  }

  const saveBtn = el('button', 'kinko-btn kinko-btn-sm', '保存');
  saveBtn.type = 'button';
  saveBtn.disabled = true;

  const historyBtn = el('button', 'kinko-btn kinko-btn-sm', '履歴');
  historyBtn.type = 'button';

  const exportBtn = el('button', 'kinko-btn kinko-btn-sm', '書き出し');
  exportBtn.type = 'button';

  const renameBtn = el('button', 'kinko-icon-btn');
  renameBtn.type = 'button';
  renameBtn.setAttribute('aria-label', '名前を変更');
  renameBtn.title = '名前を変更';
  host.setIcon(renameBtn, 'pencil');

  const moveBtn = el('button', 'kinko-icon-btn');
  moveBtn.type = 'button';
  moveBtn.setAttribute('aria-label', '移動');
  moveBtn.title = '移動';
  host.setIcon(moveBtn, 'folder-input');

  const deleteBtn = el('button', 'kinko-icon-btn kinko-icon-btn-danger');
  deleteBtn.type = 'button';
  deleteBtn.setAttribute('aria-label', '削除');
  deleteBtn.title = '削除';
  host.setIcon(deleteBtn, 'trash-2');

  const iconGroup = el('div', 'kinko-icon-group');
  iconGroup.append(renameBtn, moveBtn, deleteBtn);

  controls.append(saveBtn, historyBtn, exportBtn, iconGroup);
  header.append(titleBlock, controls);

  // 分岐バナー & 外部更新バナー
  const conflictBanner = el('div', 'kinko-inline-banner kinko-alert-warn');
  conflictBanner.hidden = true;
  const conflictText = el('span', '', 'この項目には複数の分岐があります。並べて確認し、1 つに統合できます。');
  const conflictBtn = el('button', 'kinko-btn kinko-btn-sm kinko-btn-primary', '分岐を統合');
  conflictBtn.type = 'button';
  conflictBtn.addEventListener('click', () => callbacks.onOpenMerge(itemId));
  conflictBanner.append(conflictText, conflictBtn);

  const remoteUpdateBanner = el('div', 'kinko-inline-banner kinko-alert-info');
  remoteUpdateBanner.hidden = true;
  const remoteText = el(
    'span',
    '',
    '同期で新しい版が届きました。編集中の内容はそのまま保持しています。',
  );
  const remoteReloadBtn = el('button', 'kinko-btn kinko-btn-sm', '新しい版を読み直す');
  remoteReloadBtn.type = 'button';
  const remoteKeepBtn = el('button', 'kinko-btn kinko-btn-sm', 'このまま編集を続ける');
  remoteKeepBtn.type = 'button';
  remoteUpdateBanner.append(remoteText, remoteReloadBtn, remoteKeepBtn);

  // 本文エリア
  const bodyHost = el('div', 'kinko-note-body');
  const editorHost = el('div', 'kinko-editor-host');
  const previewHost = el('div', 'kinko-preview-host');
  previewHost.hidden = true;
  const messageHost = el('div', 'kinko-empty-panel');
  messageHost.hidden = true;
  bodyHost.append(editorHost, previewHost, messageHost);

  root.append(header, conflictBanner, remoteUpdateBanner, bodyHost);
  container.append(root);

  function isStale(): boolean {
    return destroyed || getGeneration() !== startGen || service.phase() !== 'unlocked';
  }

  function setSaveStatus(status: SaveStatus, detail?: string): void {
    saveStatusEl.dataset.status = status;
    switch (status) {
      case 'loading':
        saveStatusEl.textContent = '読み込み中…';
        break;
      case 'saved':
        saveStatusEl.textContent = '保存済み';
        break;
      case 'dirty':
        saveStatusEl.textContent = '未保存の変更あり';
        break;
      case 'saving':
        saveStatusEl.textContent = '保存中…';
        break;
      case 'error':
        saveStatusEl.textContent = detail ? `保存失敗: ${detail}` : '保存に失敗しました';
        break;
      case 'unavailable':
        saveStatusEl.textContent = '同期待ち';
        break;
    }
    saveBtn.disabled = !loaded || saving || !dirty;
  }

  function currentEditorText(): string {
    return editorView ? editorView.state.doc.toString() : savedText;
  }

  function scheduleAutoSave(): void {
    if (autoSaveTimer !== null) {
      window.clearTimeout(autoSaveTimer);
    }
    autoSaveTimer = window.setTimeout(() => {
      autoSaveTimer = null;
      if (!isStale() && dirty) {
        void runSave();
      }
    }, AUTOSAVE_DELAY_MS);
  }

  function cancelAutoSave(): void {
    if (autoSaveTimer !== null) {
      window.clearTimeout(autoSaveTimer);
      autoSaveTimer = null;
    }
  }

  let lastSaveError: unknown = null;

  async function runSave(throwOnError = false): Promise<void> {
    if (isStale() || !loaded) return;
    if (!dirty && !saving) return;

    if (saving) {
      // 保存中にも入力があった場合はキューに積み、現行保存が終わったら続けて保存する
      saveQueued = true;
      if (savePromise) {
        await savePromise;
      }
      if (throwOnError && lastSaveError !== null) {
        throw lastSaveError;
      }
      return;
    }

    cancelAutoSave();
    saving = true;
    lastSaveError = null;
    setSaveStatus('saving');

    const doLoop = async () => {
      try {
        while (!isStale()) {
          const textToSave = currentEditorText();
          if (textToSave === savedText && !dirty) {
            break;
          }
          saveQueued = false;
          const wireText = usesCrlf ? textToSave.replace(/\n/g, '\r\n') : textToSave;
          const bytes = new TextEncoder().encode(wireText);
          const newRevId = await service.write(itemId, baseRevId, bytes);
          if (isStale()) return;

          baseRevId = newRevId;
          savedText = textToSave;
          remoteNewRevId = null;
          remoteUpdateBanner.hidden = true;

          // 保存中にさらに編集されたか確認し、入力を失わない
          const latestText = currentEditorText();
          if (latestText !== savedText || saveQueued) {
            dirty = true;
            setSaveStatus('saving');
            continue;
          }

          dirty = false;
          setSaveStatus('saved');
          const refreshed = service.item(itemId);
          if (refreshed) {
            currentItem = refreshed;
            conflictBanner.hidden = !refreshed.conflict;
          }
          break;
        }
      } catch (err) {
        lastSaveError = err;
        if (isStale()) return;
        const msg = getErrorMessage(err, '保存できませんでした');
        setSaveStatus('error', msg);
        host.notice(`保存に失敗しました: ${msg}`);
      } finally {
        saving = false;
        savePromise = null;
        if (!isStale() && !dirty && saveStatusEl.dataset.status === 'saving') {
          setSaveStatus('saved');
        }
        saveBtn.disabled = !loaded || saving || !dirty;
      }
    };

    savePromise = doLoop();
    await savePromise;
    if (throwOnError && lastSaveError !== null) {
      throw lastSaveError;
    }
  }

  function buildEditor(initialText: string): void {
    if (editorView) {
      editorView.destroy();
      editorView = null;
    }
    clearEl(editorHost);

    const kinkoTheme = EditorView.theme({
      '&': {
        height: '100%',
        backgroundColor: 'transparent',
        color: 'var(--text-normal)',
        fontFamily: 'var(--font-text, inherit)',
        fontSize: '15px',
      },
      '.cm-scroller': {
        overflow: 'auto',
        fontFamily: 'inherit',
        lineHeight: '1.7',
        padding: '16px 20px',
      },
      '.cm-content': {
        caretColor: 'var(--interactive-accent)',
        minHeight: '320px',
      },
      '.cm-cursor, .cm-dropCursor': {
        borderLeftColor: 'var(--interactive-accent)',
      },
      '&.cm-focused': {
        outline: 'none',
      },
      '.cm-activeLine': {
        backgroundColor: 'var(--background-modifier-hover)',
      },
      '.cm-selectionBackground, ::selection': {
        backgroundColor: 'var(--text-selection, rgba(100, 120, 255, 0.25))',
      },
    });

    // 明暗どちらのテーマでも読みやすい CSS 変数ベースのシンタックスハイライト
    const colorMap: Record<string, string> = {
      '#404740': 'var(--kinko-muted)',
      '#708': 'var(--kinko-accent)',
      '#219': 'var(--kinko-accent)',
      '#164': 'var(--kinko-ok)',
      '#a11': 'var(--kinko-danger)',
      '#e40': 'var(--kinko-warn)',
      '#00f': 'var(--kinko-accent)',
      '#30a': 'var(--kinko-accent)',
      '#085': 'var(--kinko-ok)',
      '#167': 'var(--kinko-accent)',
      '#256': 'var(--kinko-accent)',
      '#940': 'var(--kinko-muted)',
      '#f00': 'var(--kinko-danger)',
    };
    const kinkoHighlightStyle = HighlightStyle.define(
      defaultHighlightStyle.specs.map((spec) => {
        const mapped: Record<string, unknown> = { ...spec };
        if (typeof mapped['color'] === 'string') {
          mapped['color'] = colorMap[mapped['color']] ?? 'var(--kinko-accent)';
        }
        // 見出しの下線を除き、太字と文字サイズ感で読みやすくする
        if (mapped['fontWeight'] === 'bold' && mapped['textDecoration'] === 'underline') {
          delete mapped['textDecoration'];
          mapped['color'] = 'var(--kinko-text)';
        }
        return mapped as (typeof defaultHighlightStyle.specs)[number];
      }),
    );

    const extensions = [
      history(),
      drawSelection(),
      highlightActiveLine(),
      bracketMatching(),
      highlightSelectionMatches(),
      syntaxHighlighting(kinkoHighlightStyle, { fallback: true }),
      EditorView.lineWrapping,
      placeholder('ここにノートを書いてください…（Ctrl/Cmd+S で保存、入力停止 10 秒後に自動保存）'),
      kinkoTheme,
      keymap.of([
        {
          key: 'Mod-s',
          preventDefault: true,
          run: () => {
            void runSave();
            return true;
          },
        },
        indentWithTab,
        ...defaultKeymap,
        ...historyKeymap,
        ...searchKeymap,
      ]),
      EditorView.updateListener.of((update) => {
        if (!update.docChanged || isStale() || applyingRemote) return;
        const nowText = update.state.doc.toString();
        dirty = nowText !== savedText;
        if (dirty) {
          if (!saving) {
            setSaveStatus('dirty');
            scheduleAutoSave();
          } else {
            saveQueued = true;
          }
        } else if (!saving) {
          cancelAutoSave();
          setSaveStatus('saved');
        }
      }),
    ];

    if (isMd) {
      extensions.push(markdown());
    }

    const state = EditorState.create({
      doc: initialText,
      extensions,
    });

    editorView = new EditorView({
      state,
      parent: editorHost,
    });
  }

  function switchMode(next: 'edit' | 'preview'): void {
    if (!isMd || !loaded) return;
    mode = next;
    const isPreview = mode === 'preview';
    editTabBtn.classList.toggle('kinko-is-active', !isPreview);
    previewTabBtn.classList.toggle('kinko-is-active', isPreview);
    editorHost.hidden = isPreview;
    previewHost.hidden = !isPreview;

    if (isPreview) {
      if (!previewHandle) {
        previewHandle = mountMarkdownPreview(
          previewHost,
          service,
          host,
          callbacks.onOpenItem,
          getGeneration,
        );
      }
      previewHandle.update(currentEditorText());
    } else if (editorView) {
      editorView.focus();
    }
  }

  async function loadContent(targetRevId?: Id): Promise<void> {
    loaded = false;
    setSaveStatus('loading');
    messageHost.hidden = true;
    editorHost.hidden = mode === 'preview';
    previewHost.hidden = mode !== 'preview';

    const latest = service.item(itemId);
    if (latest) {
      currentItem = latest;
      titleEl.textContent = latest.name;
      conflictBanner.hidden = !latest.conflict;
    }

    try {
      const revToLoad = targetRevId ?? currentItem.revId;
      const rawText = await service.readText(itemId, revToLoad);
      if (isStale()) return;

      usesCrlf = rawText.includes('\r\n');
      const normalized = rawText.replace(/\r\n/g, '\n');

      baseRevId = revToLoad;
      savedText = normalized;
      dirty = false;
      loaded = true;
      remoteNewRevId = null;
      remoteUpdateBanner.hidden = true;
      buildEditor(normalized);
      setSaveStatus('saved');
      if (mode === 'preview' && isMd) {
        switchMode('preview');
      }
    } catch (err) {
      if (isStale()) return;
      const code = getErrorCode(err);
      loaded = false;
      editorHost.hidden = true;
      previewHost.hidden = true;
      messageHost.hidden = false;
      clearEl(messageHost);

      if (code === 'not-arrived') {
        setSaveStatus('unavailable');
        messageHost.append(
          el('h3', 'kinko-empty-title', '同期待ちの項目です'),
          el(
            'p',
            'kinko-empty-desc',
            'このノートの内容断片はまだこの端末に届いていません。同期が終わってから再読込してください。',
          ),
        );
        const retryBtn = el('button', 'kinko-btn kinko-btn-primary', '再読込');
        retryBtn.type = 'button';
        retryBtn.addEventListener('click', async () => {
          await service.refresh();
          if (!isStale()) {
            void loadContent();
          }
        });
        messageHost.append(retryBtn);
      } else {
        setSaveStatus('error', getErrorMessage(err));
        messageHost.append(
          el('h3', 'kinko-empty-title', 'ノートを読み込めませんでした'),
          el('p', 'kinko-empty-desc', getErrorMessage(err, 'データの読み込みに失敗しました。')),
        );
      }
    }
  }

  editTabBtn.addEventListener('click', () => switchMode('edit'));
  previewTabBtn.addEventListener('click', () => switchMode('preview'));
  saveBtn.addEventListener('click', () => {
    void runSave();
  });
  historyBtn.addEventListener('click', () => callbacks.onOpenHistory(itemId));
  exportBtn.addEventListener('click', () => callbacks.onExportItem(currentItem));
  renameBtn.addEventListener('click', () => callbacks.onRenameItem(currentItem));
  moveBtn.addEventListener('click', () => callbacks.onMoveItem(currentItem));
  deleteBtn.addEventListener('click', () => callbacks.onDeleteItem(currentItem));

  remoteReloadBtn.addEventListener('click', () => {
    if (isStale()) return;
    const nextRev = remoteNewRevId ?? service.item(itemId)?.revId;
    void loadContent(nextRev);
  });
  remoteKeepBtn.addEventListener('click', () => {
    remoteUpdateBanner.hidden = true;
  });

  conflictBanner.hidden = !currentItem.conflict;
  void loadContent();

  async function autoReloadLatest(targetRevId: Id): Promise<void> {
    const seq = ++autoReloadSeq;
    try {
      const rawText = await service.readText(itemId, targetRevId);
      if (isStale() || seq !== autoReloadSeq || saving) return;

      // 読み込み中に利用者が入力を始めた場合は、編集中の文を黙って差し替えず帯を出す
      if (dirty) {
        remoteNewRevId = targetRevId;
        remoteUpdateBanner.hidden = false;
        return;
      }

      usesCrlf = rawText.includes('\r\n');
      const normalized = rawText.replace(/\r\n/g, '\n');
      baseRevId = targetRevId;
      savedText = normalized;
      remoteNewRevId = null;
      remoteUpdateBanner.hidden = true;

      if (editorView) {
        const scrollTop = editorView.scrollDOM.scrollTop;
        const scrollLeft = editorView.scrollDOM.scrollLeft;
        const prevMain = editorView.state.selection.main;
        const anchor = Math.min(prevMain.anchor, normalized.length);
        const head = Math.min(prevMain.head, normalized.length);
        applyingRemote = true;
        try {
          editorView.dispatch({
            changes: { from: 0, to: editorView.state.doc.length, insert: normalized },
            selection: EditorSelection.range(anchor, head),
          });
        } finally {
          applyingRemote = false;
        }
        editorView.scrollDOM.scrollTop = scrollTop;
        editorView.scrollDOM.scrollLeft = scrollLeft;
      }

      if (mode === 'preview' && previewHandle) {
        previewHandle.update(normalized);
      }
      setSaveStatus('saved');
    } catch {
      if (isStale() || seq !== autoReloadSeq) return;
      remoteNewRevId = targetRevId;
      remoteUpdateBanner.hidden = false;
    }
  }

  return {
    itemId,
    async flush() {
      cancelAutoSave();
      if (isStale() || !loaded) return;
      if (dirty || saving) {
        await runSave(true);
      }
    },
    keepCursorVisible() {
      if (isStale() || !editorView?.hasFocus) return;
      const { head } = editorView.state.selection.main;
      editorView.dispatch({ effects: EditorView.scrollIntoView(head, { y: 'nearest', yMargin: 24 }) });
    },
    onItemsUpdated() {
      if (isStale()) return;
      const latest = service.item(itemId);
      if (!latest) return;
      currentItem = latest;
      titleEl.textContent = latest.name;
      conflictBanner.hidden = !latest.conflict;

      // 開いている版がまだ先端なら、代表が別の枝へ移っても（分岐）、自分の文を差し替えない
      const stillHead = service.revisions(itemId).some((r) => r.revId === baseRevId && r.head);
      if (loaded && latest.revId !== baseRevId && !stillHead && !saving) {
        if (dirty) {
          // 未保存の変更があるときは、編集中の文を黙って差し替えず帯を出す
          remoteNewRevId = latest.revId;
          remoteUpdateBanner.hidden = false;
        } else {
          // 未保存の変更が無ければ自動で読み直し、古い版からの不要な分岐を防ぐ
          void autoReloadLatest(latest.revId);
        }
      }
    },
    destroy() {
      destroyed = true;
      cancelAutoSave();
      if (editorView) {
        editorView.destroy();
        editorView = null;
      }
      if (previewHandle) {
        previewHandle.destroy();
        previewHandle = null;
      }
      savedText = '';
      dirty = false;
      loaded = false;
      clearEl(container);
    },
  };
}
