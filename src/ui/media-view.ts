import type { Id, ItemInfo, KinkoHost, KinkoService } from '../core/api.ts';
import {
  clearEl,
  createBlobTracker,
  el,
  formatBytes,
  formatDateTime,
  getErrorCode,
  getErrorMessage,
  isAudioMime,
  isImageMime,
  isPdfMime,
  isVideoMime,
} from './types.ts';

export interface MediaViewCallbacks {
  onOpenMerge(id: Id): void;
  onOpenHistory(id: Id): void;
  onExportItem(item: ItemInfo): void;
  onRenameItem(item: ItemInfo): void;
  onMoveItem(item: ItemInfo): void;
  onDeleteItem(item: ItemInfo): void;
}

export interface MediaViewHandle {
  itemId: Id;
  onItemsUpdated(): void;
  destroy(): void;
}

interface PdfPageProxyLike {
  getViewport(params: { scale: number }): { width: number; height: number };
  render(params: {
    canvas: HTMLCanvasElement;
    canvasContext: CanvasRenderingContext2D;
    viewport: { width: number; height: number };
  }): { promise: Promise<void>; cancel?: () => void };
}

interface PdfDocumentLike {
  numPages: number;
  getPage(pageNumber: number): Promise<PdfPageProxyLike>;
  destroy(): Promise<void> | void;
}

interface PdfJsLike {
  getDocument(params: { data: Uint8Array; isEvalSupported: boolean }): {
    promise: Promise<PdfDocumentLike>;
    destroy?: () => Promise<void> | void;
  };
}

export function mountMediaView(
  container: HTMLElement,
  initialItem: ItemInfo,
  service: KinkoService,
  host: KinkoHost,
  callbacks: MediaViewCallbacks,
  getGeneration: () => number,
): MediaViewHandle {
  clearEl(container);
  let destroyed = false;
  const startGen = getGeneration();
  const itemId = initialItem.id;
  let currentItem = initialItem;

  const blobs = createBlobTracker();
  const cleanups: Array<() => void> = [];

  const root = el('div', 'kinko-media-view');

  const header = el('div', 'kinko-detail-header');
  const titleBlock = el('div', 'kinko-detail-title-block');
  const titleEl = el('h2', 'kinko-detail-title', initialItem.name);
  const metaEl = el(
    'span',
    'kinko-detail-meta',
    `${initialItem.mime ?? '不明な形式'} ・ ${formatBytes(initialItem.size)}`,
  );
  titleBlock.append(titleEl, metaEl);

  const controls = el('div', 'kinko-detail-controls');
  const historyBtn = el('button', 'kinko-btn kinko-btn-sm', '履歴');
  historyBtn.type = 'button';
  historyBtn.addEventListener('click', () => callbacks.onOpenHistory(itemId));

  const exportBtn = el('button', 'kinko-btn kinko-btn-sm', '端末へ書き出す');
  exportBtn.type = 'button';
  exportBtn.addEventListener('click', () => callbacks.onExportItem(currentItem));

  const renameBtn = el('button', 'kinko-icon-btn');
  renameBtn.type = 'button';
  renameBtn.setAttribute('aria-label', '名前を変更');
  host.setIcon(renameBtn, 'pencil');
  renameBtn.addEventListener('click', () => callbacks.onRenameItem(currentItem));

  const moveBtn = el('button', 'kinko-icon-btn');
  moveBtn.type = 'button';
  moveBtn.setAttribute('aria-label', '移動');
  host.setIcon(moveBtn, 'folder-input');
  moveBtn.addEventListener('click', () => callbacks.onMoveItem(currentItem));

  const deleteBtn = el('button', 'kinko-icon-btn kinko-icon-btn-danger');
  deleteBtn.type = 'button';
  deleteBtn.setAttribute('aria-label', '削除');
  host.setIcon(deleteBtn, 'trash-2');
  deleteBtn.addEventListener('click', () => callbacks.onDeleteItem(currentItem));

  const iconGroup = el('div', 'kinko-icon-group');
  iconGroup.append(renameBtn, moveBtn, deleteBtn);

  controls.append(historyBtn, exportBtn, iconGroup);
  header.append(titleBlock, controls);

  const conflictBanner = el('div', 'kinko-inline-banner kinko-alert-warn');
  conflictBanner.hidden = !initialItem.conflict;
  conflictBanner.append(el('span', '', 'この項目には複数の分岐があります。'));
  const conflictBtn = el('button', 'kinko-btn kinko-btn-sm kinko-btn-primary', '分岐を統合');
  conflictBtn.type = 'button';
  conflictBtn.addEventListener('click', () => callbacks.onOpenMerge(itemId));
  conflictBanner.append(conflictBtn);

  const body = el('div', 'kinko-media-body');
  root.append(header, conflictBanner, body);
  container.append(root);

  function isStale(): boolean {
    return destroyed || getGeneration() !== startGen || service.phase() !== 'unlocked';
  }

  function showPendingOrError(err: unknown): void {
    clearEl(body);
    const panel = el('div', 'kinko-empty-panel');
    if (getErrorCode(err) === 'not-arrived') {
      panel.append(
        el('h3', 'kinko-empty-title', '同期待ちのファイルです'),
        el(
          'p',
          'kinko-empty-desc',
          'このファイルのデータはまだこの端末に届いていません。同期が終わってから「再読込」を押してください。',
        ),
      );
      const retryBtn = el('button', 'kinko-btn kinko-btn-primary', '再読込');
      retryBtn.type = 'button';
      retryBtn.addEventListener('click', async () => {
        await service.refresh();
        if (!isStale()) {
          startViewer();
        }
      });
      panel.append(retryBtn);
    } else {
      panel.append(
        el('h3', 'kinko-empty-title', 'ファイルを開けませんでした'),
        el('p', 'kinko-empty-desc', getErrorMessage(err, '読み込みに失敗しました。')),
      );
    }
    body.append(panel);
  }

  function startViewer(): void {
    clearEl(body);
    blobs.releaseAll();

    if (isImageMime(currentItem.mime, currentItem.name)) {
      mountImageViewer();
    } else if (isPdfMime(currentItem.mime, currentItem.name)) {
      mountPdfViewer();
    } else if (isAudioMime(currentItem.mime, currentItem.name)) {
      mountAudioVideoViewer('audio');
    } else if (isVideoMime(currentItem.mime, currentItem.name)) {
      mountAudioVideoViewer('video');
    } else {
      mountGenericFileView();
    }
  }

  function mountImageViewer(): void {
    const toolbar = el('div', 'kinko-viewer-toolbar');
    const fitBtn = el('button', 'kinko-btn kinko-btn-sm', '全体表示');
    fitBtn.type = 'button';
    const zoomOutBtn = el('button', 'kinko-btn kinko-btn-sm', '−');
    zoomOutBtn.type = 'button';
    zoomOutBtn.setAttribute('aria-label', '縮小');
    const zoomLabel = el('span', 'kinko-zoom-label', '全体');
    const zoomInBtn = el('button', 'kinko-btn kinko-btn-sm', '＋');
    zoomInBtn.type = 'button';
    zoomInBtn.setAttribute('aria-label', '拡大');
    const actualBtn = el('button', 'kinko-btn kinko-btn-sm', '100%');
    actualBtn.type = 'button';
    toolbar.append(fitBtn, zoomOutBtn, zoomLabel, zoomInBtn, actualBtn);

    const stage = el('div', 'kinko-image-stage');
    const loading = el('div', 'kinko-empty-inline', '画像を復号しています…');
    stage.append(loading);
    body.append(toolbar, stage);

    let fitMode = true;
    let scale = 1;
    let tx = 0;
    let ty = 0;
    let imgEl: HTMLImageElement | null = null;

    const applyTransform = () => {
      if (!imgEl) return;
      if (fitMode) {
        imgEl.classList.add('kinko-img-fit');
        imgEl.style.transform = '';
        zoomLabel.textContent = '全体';
      } else {
        imgEl.classList.remove('kinko-img-fit');
        imgEl.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
        zoomLabel.textContent = `${Math.round(scale * 100)}%`;
      }
    };

    const setScale = (next: number) => {
      fitMode = false;
      scale = Math.min(8, Math.max(0.25, next));
      applyTransform();
    };

    fitBtn.addEventListener('click', () => {
      fitMode = true;
      scale = 1;
      tx = 0;
      ty = 0;
      applyTransform();
    });
    actualBtn.addEventListener('click', () => {
      tx = 0;
      ty = 0;
      setScale(1);
    });
    zoomInBtn.addEventListener('click', () => setScale(fitMode ? 1.25 : scale * 1.25));
    zoomOutBtn.addEventListener('click', () => setScale(fitMode ? 0.8 : scale / 1.25));

    // ドラッグ移動＆2本指ピンチ拡大
    const pointers = new Map<number, { x: number; y: number }>();
    let dragLast: { x: number; y: number } | null = null;
    let pinchStartDist = 0;
    let pinchStartScale = 1;

    stage.addEventListener('pointerdown', (e) => {
      if (!imgEl) return;
      stage.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size === 1) {
        dragLast = { x: e.clientX, y: e.clientY };
      } else if (pointers.size === 2) {
        const pts = Array.from(pointers.values());
        const p0 = pts[0];
        const p1 = pts[1];
        if (p0 && p1) {
          pinchStartDist = Math.hypot(p1.x - p0.x, p1.y - p0.y);
          pinchStartScale = fitMode ? 1 : scale;
        }
        dragLast = null;
      }
    });

    stage.addEventListener('pointermove', (e) => {
      if (!pointers.has(e.pointerId)) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size === 2 && pinchStartDist > 0) {
        const pts = Array.from(pointers.values());
        const p0 = pts[0];
        const p1 = pts[1];
        if (p0 && p1) {
          const dist = Math.hypot(p1.x - p0.x, p1.y - p0.y);
          setScale(pinchStartScale * (dist / pinchStartDist));
        }
      } else if (pointers.size === 1 && dragLast) {
        const dx = e.clientX - dragLast.x;
        const dy = e.clientY - dragLast.y;
        dragLast = { x: e.clientX, y: e.clientY };
        if (fitMode && Math.hypot(dx, dy) > 2) {
          fitMode = false;
          scale = 1;
        }
        if (!fitMode) {
          tx += dx;
          ty += dy;
          applyTransform();
        }
      }
    });

    const releasePointer = (e: PointerEvent) => {
      pointers.delete(e.pointerId);
      if (pointers.size < 2) {
        pinchStartDist = 0;
      }
      if (pointers.size === 1) {
        const remaining = Array.from(pointers.values())[0];
        dragLast = remaining ? { x: remaining.x, y: remaining.y } : null;
      } else {
        dragLast = null;
      }
    };
    stage.addEventListener('pointerup', releasePointer);
    stage.addEventListener('pointercancel', releasePointer);

    stage.addEventListener(
      'wheel',
      (e) => {
        if (!imgEl) return;
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
        setScale((fitMode ? 1 : scale) * factor);
      },
      { passive: false },
    );

    void service.blobUrl(itemId).then(
      (handle) => {
        if (isStale()) {
          handle.release();
          return;
        }
        blobs.track(handle);
        clearEl(stage);
        imgEl = el('img', 'kinko-image-el kinko-img-fit');
        imgEl.src = handle.url;
        imgEl.alt = currentItem.name;
        imgEl.draggable = false;
        stage.append(imgEl);
        applyTransform();
      },
      (err) => {
        if (!isStale()) showPendingOrError(err);
      },
    );
  }

  function mountPdfViewer(): void {
    const toolbar = el('div', 'kinko-viewer-toolbar');
    const zoomOutBtn = el('button', 'kinko-btn kinko-btn-sm', '−');
    zoomOutBtn.type = 'button';
    zoomOutBtn.setAttribute('aria-label', '縮小');
    const zoomLabel = el('span', 'kinko-zoom-label', '100%');
    const zoomInBtn = el('button', 'kinko-btn kinko-btn-sm', '＋');
    zoomInBtn.type = 'button';
    zoomInBtn.setAttribute('aria-label', '拡大');
    const pageInfo = el('span', 'kinko-pdf-pageinfo', '読み込み中…');
    toolbar.append(zoomOutBtn, zoomLabel, zoomInBtn, pageInfo);

    const scrollArea = el('div', 'kinko-pdf-scroll');
    scrollArea.append(el('div', 'kinko-empty-inline', 'PDF を読み込んでいます…'));
    body.append(toolbar, scrollArea);

    let pdfDoc: PdfDocumentLike | null = null;
    let observer: IntersectionObserver | null = null;
    let zoom = 1.0;
    const pageRenderTasks = new Map<
      number,
      { task: { promise: Promise<void>; cancel?: () => void }; settled: Promise<void> }
    >();
    const pageRenderSeq = new Map<number, number>();
    const renderedScale = new Map<number, number>();
    const pageCanvases = new Map<number, HTMLCanvasElement>();
    const pageSlots = new Map<number, HTMLElement>();
    const visiblePages = new Set<number>();

    const releasePageCanvas = (pageNum: number) => {
      pageRenderSeq.set(pageNum, (pageRenderSeq.get(pageNum) ?? 0) + 1);
      const running = pageRenderTasks.get(pageNum);
      if (running) {
        try {
          running.task.cancel?.();
        } catch {
          // 無視
        }
      }
      const canvas = pageCanvases.get(pageNum);
      const slot = pageSlots.get(pageNum);
      if (canvas) {
        // 枠の高さだけ残して iPhone 等の canvas メモリ上限を超えないようにする
        if (slot) {
          const rectH = Math.round(canvas.getBoundingClientRect().height);
          const styleH = parseInt(canvas.style.height || '0', 10);
          const keepH = rectH > 0 ? rectH : styleH;
          if (keepH > 0) {
            slot.style.minHeight = `${keepH + 24}px`;
          }
        }
        const ctx = canvas.getContext('2d');
        if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
        canvas.width = 0;
        canvas.height = 0;
        canvas.style.width = '';
        canvas.style.height = '';
      }
      renderedScale.delete(pageNum);
    };

    const cleanupPdf = () => {
      if (observer) {
        observer.disconnect();
        observer = null;
      }
      for (const entry of pageRenderTasks.values()) {
        try {
          entry.task.cancel?.();
        } catch {
          // 無視
        }
      }
      pageRenderTasks.clear();
      pageRenderSeq.clear();
      // すべての canvas を同期的に幅・高さ 0 にして平文の描画を消去する
      for (const c of pageCanvases.values()) {
        const ctx = c.getContext('2d');
        if (ctx) ctx.clearRect(0, 0, c.width, c.height);
        c.width = 0;
        c.height = 0;
      }
      pageCanvases.clear();
      pageSlots.clear();
      renderedScale.clear();
      visiblePages.clear();
      if (pdfDoc) {
        const doc = pdfDoc;
        pdfDoc = null;
        try {
          void doc.destroy();
        } catch {
          // 無視
        }
      }
    };
    cleanups.push(cleanupPdf);

    async function renderPage(pageNum: number): Promise<void> {
      if (isStale() || !pdfDoc || !visiblePages.has(pageNum)) return;
      const targetZoom = zoom;
      if (renderedScale.get(pageNum) === targetZoom && !pageRenderTasks.has(pageNum)) return;
      const canvas = pageCanvases.get(pageNum);
      const slot = pageSlots.get(pageNum);
      if (!canvas) return;

      const seq = (pageRenderSeq.get(pageNum) ?? 0) + 1;
      pageRenderSeq.set(pageNum, seq);

      // 前の描画が動いていれば止めて完了を待ってから同じ canvas に描く（二重描画を防ぐ）
      const prev = pageRenderTasks.get(pageNum);
      if (prev) {
        try {
          prev.task.cancel?.();
        } catch {
          // 無視
        }
        await prev.settled;
        if (isStale() || !pdfDoc || pageRenderSeq.get(pageNum) !== seq || !visiblePages.has(pageNum)) {
          return;
        }
      }

      renderedScale.delete(pageNum);

      try {
        const page = await pdfDoc.getPage(pageNum);
        if (isStale() || !pdfDoc || pageRenderSeq.get(pageNum) !== seq || !visiblePages.has(pageNum)) {
          return;
        }

        const baseViewport = page.getViewport({ scale: 1 });
        const availWidth = Math.max(260, scrollArea.clientWidth - 36);
        const fitScale = Math.min(1.6, availWidth / Math.max(1, baseViewport.width));
        const effectiveScale = fitScale * targetZoom;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const viewport = page.getViewport({ scale: effectiveScale * dpr });

        const cssW = Math.max(1, Math.round(viewport.width / dpr));
        const cssH = Math.max(1, Math.round(viewport.height / dpr));
        canvas.width = Math.max(1, Math.floor(viewport.width));
        canvas.height = Math.max(1, Math.floor(viewport.height));
        canvas.style.width = `${cssW}px`;
        canvas.style.height = `${cssH}px`;
        if (slot) {
          slot.style.minHeight = `${cssH + 24}px`;
        }

        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        const task = page.render({
          canvas,
          canvasContext: ctx,
          viewport,
        });
        let resolveSettled: () => void = () => {};
        const settled = new Promise<void>((r) => {
          resolveSettled = r;
        });
        const entry = { task, settled };
        pageRenderTasks.set(pageNum, entry);

        try {
          await task.promise;
          if (!isStale() && pageRenderSeq.get(pageNum) === seq && visiblePages.has(pageNum)) {
            renderedScale.set(pageNum, targetZoom);
          }
        } catch {
          // キャンセルや失敗時は renderedScale を戻し、再描画できるようにする
          renderedScale.delete(pageNum);
        } finally {
          if (pageRenderTasks.get(pageNum) === entry) {
            pageRenderTasks.delete(pageNum);
          }
          resolveSettled();
        }

        if (isStale()) {
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          canvas.width = 0;
          canvas.height = 0;
        }
      } catch {
        renderedScale.delete(pageNum);
      }
    }

    const rerenderVisible = () => {
      zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
      renderedScale.clear();
      for (const p of visiblePages) {
        void renderPage(p);
      }
    };

    zoomInBtn.addEventListener('click', () => {
      zoom = Math.min(2.5, Number((zoom + 0.2).toFixed(2)));
      rerenderVisible();
    });
    zoomOutBtn.addEventListener('click', () => {
      zoom = Math.max(0.6, Number((zoom - 0.2).toFixed(2)));
      rerenderVisible();
    });

    void (async () => {
      try {
        const [bytes, pdfjsRaw] = await Promise.all([service.read(itemId), host.loadPdfJs()]);
        if (isStale()) return;

        const pdfjs = pdfjsRaw as PdfJsLike | null;
        if (!pdfjs || typeof pdfjs.getDocument !== 'function') {
          throw new Error('PDF ビューア (pdf.js) を読み込めませんでした。');
        }

        const loadingTask = pdfjs.getDocument({
          data: bytes.slice(),
          isEvalSupported: false,
        });
        const doc = await loadingTask.promise;
        if (isStale()) {
          void doc.destroy();
          return;
        }
        pdfDoc = doc;
        const total = doc.numPages;
        pageInfo.textContent = `全 ${total} ページ`;
        clearEl(scrollArea);

        observer = new IntersectionObserver(
          (entries) => {
            if (isStale()) return;
            for (const entry of entries) {
              const p = Number((entry.target as HTMLElement).dataset.pageNum ?? '0');
              if (p <= 0) continue;
              if (entry.isIntersecting) {
                visiblePages.add(p);
                void renderPage(p);
              } else {
                visiblePages.delete(p);
                releasePageCanvas(p);
              }
            }
            if (visiblePages.size > 0) {
              const minPage = Math.min(...visiblePages);
              pageInfo.textContent = `${minPage} / ${total} ページ`;
            }
          },
          { root: scrollArea, rootMargin: '120px 0px' },
        );

        for (let p = 1; p <= total; p++) {
          const slot = el('div', 'kinko-pdf-page-slot');
          slot.dataset.pageNum = String(p);
          const canvas = el('canvas', 'kinko-pdf-canvas');
          const numBadge = el('div', 'kinko-pdf-page-num', `${p}`);
          slot.append(canvas, numBadge);
          scrollArea.append(slot);
          pageCanvases.set(p, canvas);
          pageSlots.set(p, slot);
          observer.observe(slot);
        }

        // 最初の 1 ページ目は即座に描画を開始して初期表示を速める
        if (total >= 1) {
          visiblePages.add(1);
          void renderPage(1);
        }
      } catch (err) {
        if (!isStale()) showPendingOrError(err);
      }
    })();
  }

  function mountAudioVideoViewer(kind: 'audio' | 'video'): void {
    const stage = el('div', 'kinko-av-stage');
    stage.append(el('div', 'kinko-empty-inline', 'メディアを復号しています…'));
    body.append(stage);

    void service.blobUrl(itemId).then(
      (handle) => {
        if (isStale()) {
          handle.release();
          return;
        }
        blobs.track(handle);
        clearEl(stage);
        const mediaEl = el(kind, kind === 'video' ? 'kinko-video-player' : 'kinko-audio-player');
        mediaEl.controls = true;
        if (mediaEl instanceof HTMLVideoElement) {
          mediaEl.playsInline = true;
        }
        mediaEl.src = handle.url;
        const caption = el(
          'div',
          'kinko-av-caption',
          `${currentItem.name}（${formatBytes(currentItem.size)}）`,
        );
        stage.append(mediaEl, caption);
      },
      (err) => {
        if (!isStale()) showPendingOrError(err);
      },
    );
  }

  function mountGenericFileView(): void {
    const card = el('div', 'kinko-generic-card');
    const ico = el('div', 'kinko-generic-ico');
    host.setIcon(ico, 'file');
    const nameEl = el('h3', 'kinko-generic-name', currentItem.name);

    const dl = el('dl', 'kinko-meta-dl');
    const addRow = (k: string, v: string) => {
      dl.append(el('dt', '', k), el('dd', '', v));
    };
    addRow('種類', currentItem.mime ?? '不明な形式');
    addRow('大きさ', formatBytes(currentItem.size));
    addRow('更新日時', formatDateTime(currentItem.modifiedAt));

    const note = el(
      'p',
      'kinko-generic-note',
      'この種類のファイルは金庫内で直接表示できません。必要に応じて端末へ書き出してください（書き出したファイルは暗号化されていない平文になります）。',
    );
    const btn = el('button', 'kinko-btn kinko-btn-primary', '端末へ書き出す（平文）');
    btn.type = 'button';
    btn.addEventListener('click', () => callbacks.onExportItem(currentItem));

    card.append(ico, nameEl, dl, note, btn);
    body.append(card);
  }

  startViewer();

  return {
    itemId,
    onItemsUpdated() {
      if (isStale()) return;
      const latest = service.item(itemId);
      if (!latest) return;
      currentItem = latest;
      titleEl.textContent = latest.name;
      metaEl.textContent = `${latest.mime ?? '不明な形式'} ・ ${formatBytes(latest.size)}`;
      conflictBanner.hidden = !latest.conflict;
    },
    destroy() {
      destroyed = true;
      for (const fn of cleanups) {
        try {
          fn();
        } catch {
          // 無視
        }
      }
      cleanups.length = 0;
      blobs.releaseAll();
      clearEl(container);
    },
  };
}
