import type { Id, ItemInfo, KinkoHost, KinkoService, MergeProposal, RevisionInfo } from '../core/api.ts';
import { secretLines } from '../core/fences.ts';
import { freeName } from './files.ts';
import { plainText } from './markdown-preview.ts';
import type { ModalController } from './modal.ts';
import {
  clearEl,
  createBlobTracker,
  detailBar,
  displayName,
  el,
  formatBytes,
  formatDateTime,
  getErrorMessage,
  isImageMime,
  isTextItem,
} from './types.ts';

export interface SubViewHandle {
  /** 統合案の書きかけがあれば、別のノートに保存する */
  flush?(orStash?: boolean): Promise<void>;
  destroy(): void;
}

export function mountMergeView(
  container: HTMLElement,
  item: ItemInfo,
  service: KinkoService,
  host: KinkoHost,
  onDone: () => void,
  getGeneration: () => number,
): SubViewHandle {
  clearEl(container);
  let destroyed = false;
  const startGen = getGeneration();

  const root = el('div', 'kinko-detail');
  const bar = detailBar(host, displayName(item), onDone);
  bar.status.textContent = '2 つの版を比べて、残す内容を選びます';
  const body = el('div', 'kinko-sub');
  body.append(el('div', 'kinko-empty-line', '分岐の内容を比較しています…'));
  root.append(bar.root, body);
  container.append(root);

  function isStale(): boolean {
    return destroyed || getGeneration() !== startGen || service.phase() !== 'unlocked';
  }

  let busy = false;
  let keep: ((orStash?: boolean) => Promise<void>) | null = null;
  let discard: (() => Promise<void>) | null = null;
  void (async () => {
    try {
      const proposal: MergeProposal = await service.proposeMerge(item.id);
      if (isStale()) return;

      const [headA, headB] = proposal.heads;
      const shown = [headA.revId, headB.revId];
      const isText = isTextItem(item);
      let textA: string | null = null;
      let textB: string | null = null;

      if (isText) {
        [textA, textB] = await Promise.all([
          headA.available ? service.readText(item.id, headA.revId).catch(() => null) : Promise.resolve(null),
          headB.available ? service.readText(item.id, headB.revId).catch(() => null) : Promise.resolve(null),
        ]);
        if (isStale()) return;
      }

      clearEl(body);

      const grid = el('div', 'kinko-merge-grid');
      grid.append(
        buildHeadCard('A', headA, textA, async () => {
          await runResolve({ keep: headA.revId }, shown, '版 A を採用して統合しました。');
        }),
        buildHeadCard('B', headB, textB, async () => {
          await runResolve({ keep: headB.revId }, shown, '版 B を採用して統合しました。');
        }),
      );
      body.append(grid);

      // 両方残すアクション
      const bothRow = el('div', 'kinko-merge-both-row');
      bothRow.append(
        el(
          'p',
          'kinko-field-note',
          'どちらの内容も別々に残したい場合は「両方残す」を選ぶと、もう片方が別項目として保存されます。',
        ),
      );
      const bothBtn = el('button', 'kinko-btn', '両方残す');
      bothBtn.type = 'button';
      bothBtn.addEventListener('click', () => {
        void runResolve({ both: true }, shown, '両方の版を残して分岐を解消しました。');
      });
      bothRow.append(bothBtn);
      body.append(bothRow);

      // テキスト同士なら統合案の編集エリア
      if (proposal.text !== null) {
        const mergeSection = el('section', 'kinko-card');
        const heading = el('h3', 'kinko-card-title', '統合案を直して保存');
        const statusBanner = el(
          'div',
          proposal.clean ? 'kinko-callout' : 'kinko-callout kinko-callout-warn',
          proposal.clean
            ? '自動で衝突なく結合できました。内容を確認して保存できます。'
            : '衝突箇所に <<<<<<< などの目印が残っています。不要な行を直してから保存してください。',
        );
        const textarea = el('textarea', 'kinko-textarea');
        textarea.rows = 12;
        textarea.value = proposal.text;
        textarea.setAttribute('aria-label', '統合案の本文');
        let start = proposal.text;
        let kept: { id: Id; rev: Id } | null = null;
        keep = async (orStash) => {
          const text = textarea.value;
          if (busy || isStale() || text === start) return;
          const data = new TextEncoder().encode(text);
          const shown = displayName(item);
          const name = freeName(service, item.parentId, `${shown}（統合の書きかけ）${item.name.slice(shown.length)}`);
          try {
            if (kept) kept.rev = await service.write(kept.id, kept.rev, data);
            else {
              const id = await service.createFile(item.parentId, name, item.mime, data);
              kept = { id, rev: service.item(id)!.revId };
              host.notice('統合の書きかけを、同じフォルダーの別のノートに保存しました。');
            }
          } catch (e) {
            if (!orStash || service.phase() !== 'unlocked') throw e;
            await service.stash({ name, parentId: item.parentId }, data);
            host.notice('統合の書きかけを保存できなかったため、暗号化して、この端末に残しました。次に開いた時に保存します。');
          }
          start = text;
        };
        // 統合できたら、控えは要らない
        discard = async () => {
          if (kept) await service.remove(kept.id).catch(() => undefined);
        };

        const saveMergeBtn = el('button', 'kinko-btn mod-cta', '統合案を保存');
        saveMergeBtn.type = 'button';
        saveMergeBtn.addEventListener('click', () => {
          void runResolve({ text: textarea.value }, shown, '統合案を保存しました。');
        });

        mergeSection.append(heading, statusBanner, textarea, saveMergeBtn);
        if (secretLines(proposal.text.replace(/\r\n?/g, '\n')).some(Boolean)) {
          textarea.hidden = true;
          const show = el('button', 'kinko-btn', '秘密の値を含む本文を表示して直す');
          show.type = 'button';
          show.addEventListener('click', () => {
            textarea.hidden = false;
            show.remove();
          });
          textarea.before(show);
        }
        body.append(mergeSection);
      }
    } catch (err) {
      if (isStale()) return;
      clearEl(body);
      body.append(
        el(
          'div',
          'kinko-callout kinko-callout-bad',
          getErrorMessage(err, '分岐の比較データを取得できませんでした。'),
        ),
      );
    }
  })();

  async function runResolve(
    how: { keep: Id } | { text: string } | { both: true },
    shown: Id[],
    successMsg: string,
  ): Promise<void> {
    if (busy || isStale()) return;
    busy = true;
    try {
      await service.resolve(item.id, how, shown);
      await discard?.();
      if (isStale()) return;
      host.notice(successMsg);
      onDone();
    } catch (err) {
      if (isStale()) return;
      host.notice(getErrorMessage(err, '分岐の統合に失敗しました。'));
    } finally {
      busy = false;
    }
  }

  return {
    flush: async (orStash) => keep?.(orStash),
    destroy() {
      destroyed = true;
      keep = discard = null;
      clearEl(container);
    },
  };
}

function buildHeadCard(
  tag: string,
  rev: RevisionInfo,
  textContent: string | null,
  onKeep: () => Promise<void>,
): HTMLElement {
  const card = el('section', 'kinko-card kinko-merge-card');
  const head = el('div', 'kinko-merge-card-head');
  head.append(
    el('h3', 'kinko-card-title', `先端 ${tag}: ${rev.name}`),
    el('span', 'kinko-badge', rev.thisDevice ? 'この端末' : `別端末 (${rev.deviceId.slice(0, 8)})`),
  );

  const meta = el(
    'div',
    'kinko-field-note',
    `更新: ${formatDateTime(rev.modifiedAt)} ・ ${formatBytes(rev.size)}${rev.deleted ? ' ・ 削除済み' : ''}${rev.available ? '' : ' ・ 同期待ち'}`,
  );

  card.append(head, meta);

  if (textContent !== null) {
    card.append(plainText(textContent));
  } else if (!rev.available) {
    card.append(el('div', 'kinko-empty-line', 'この版のデータはまだ届いていません（同期待ち）。'));
  } else if (rev.deleted) {
    card.append(el('div', 'kinko-empty-line', 'この版では削除されています。'));
  } else {
    card.append(el('div', 'kinko-empty-line', 'バイナリファイル（サイズと更新日時で選んでください）。'));
  }

  const keepBtn = el('button', 'kinko-btn mod-cta', `こちら（先端 ${tag}）を採用`);
  keepBtn.type = 'button';
  keepBtn.disabled = !rev.available && !rev.deleted;
  keepBtn.addEventListener('click', () => {
    void onKeep();
  });
  card.append(keepBtn);
  return card;
}

export function mountHistoryView(
  container: HTMLElement,
  item: ItemInfo,
  service: KinkoService,
  host: KinkoHost,
  modal: ModalController,
  onDone: () => void,
  getGeneration: () => number,
): SubViewHandle {
  clearEl(container);
  let destroyed = false;
  const startGen = getGeneration();
  const blobs = createBlobTracker();

  const root = el('div', 'kinko-detail');
  const bar = detailBar(host, displayName(item), onDone);
  bar.status.textContent = '以前の版を見る・戻す';

  const layout = el('div', 'kinko-history-layout');
  const listCol = el('div', 'kinko-history-list');
  const previewCol = el('div', 'kinko-history-preview');
  previewCol.append(el('div', 'kinko-empty-line', '版を選ぶと、内容を表示します。'));
  layout.append(listCol, previewCol);

  root.append(bar.root, layout);
  container.append(root);

  function isStale(): boolean {
    return destroyed || getGeneration() !== startGen || service.phase() !== 'unlocked';
  }

  const revisions = service
    .revisions(item.id)
    .slice()
    .sort((a, b) => b.modifiedAt - a.modifiedAt);

  if (revisions.length === 0) {
    listCol.append(el('div', 'kinko-empty-line', '履歴が見つかりませんでした。'));
  }

  let selectedRevId: Id | null = revisions[0]?.revId ?? null;
  const rowButtons = new Map<Id, HTMLButtonElement>();

  async function showRevisionPreview(rev: RevisionInfo): Promise<void> {
    selectedRevId = rev.revId;
    for (const [id, btn] of rowButtons) {
      btn.classList.toggle('kinko-is-selected', id === rev.revId);
    }

    blobs.releaseAll();
    clearEl(previewCol);

    const revHead = el('div', 'kinko-history-rev-head');
    const revInfo = el('div', 'kinko-tree-textcol');
    revInfo.append(
      el('div', 'kinko-card-title', `${formatDateTime(rev.modifiedAt)} — ${rev.name}`),
      el(
        'div',
        'kinko-field-note',
        `${rev.thisDevice ? 'この端末' : `端末 ${rev.deviceId.slice(0, 8)}`} ・ ${formatBytes(rev.size)}`,
      ),
    );
    const restoreBtn = el('button', 'kinko-btn mod-cta', 'この版を復元');
    restoreBtn.type = 'button';
    restoreBtn.disabled = !rev.available || rev.deleted;
    restoreBtn.addEventListener('click', async () => {
      const ok = await modal.confirm({
        title: '過去の版を復元',
        message: `${formatDateTime(rev.modifiedAt)} の版を最新として復元します。現在の版も履歴に残ります。`,
        confirmLabel: '復元する',
      });
      if (!ok || isStale()) return;
      try {
        await service.restore(item.id, rev.revId);
        if (isStale()) return;
        host.notice('選択した版を復元しました。');
        onDone();
      } catch (err) {
        if (!isStale()) {
          host.notice(getErrorMessage(err, '復元に失敗しました。'));
        }
      }
    });
    revHead.append(revInfo, restoreBtn);
    previewCol.append(revHead);

    if (rev.deleted) {
      previewCol.append(el('div', 'kinko-empty-line', 'この版は削除の記録です。'));
      return;
    }
    if (!rev.available) {
      previewCol.append(el('div', 'kinko-empty-line', 'この版の内容はまだこの端末に届いていません（同期待ち）。'));
      return;
    }

    const contentBox = el('div', 'kinko-history-content');
    contentBox.append(el('div', 'kinko-empty-line', '内容を読み込んでいます…'));
    previewCol.append(contentBox);

    try {
      if (isTextItem({ ...item, mime: rev.mime, name: rev.name })) {
        const text = await service.readText(item.id, rev.revId);
        if (isStale() || selectedRevId !== rev.revId) return;
        clearEl(contentBox);
        contentBox.append(plainText(text));
      } else if (isImageMime(rev.mime, rev.name)) {
        const handle = await service.blobUrl(item.id, rev.revId);
        if (isStale() || selectedRevId !== rev.revId) {
          handle.release();
          return;
        }
        blobs.track(handle);
        clearEl(contentBox);
        const img = el('img', 'kinko-embed-img');
        img.src = handle.url;
        img.alt = rev.name;
        contentBox.append(img);
      } else {
        clearEl(contentBox);
        contentBox.append(
          el(
            'div',
            'kinko-empty-line',
            `バイナリファイル（${rev.mime ?? '不明'}・${formatBytes(rev.size)}）`,
          ),
        );
      }
    } catch (err) {
      if (isStale()) return;
      clearEl(contentBox);
      contentBox.append(
        el('div', 'kinko-callout kinko-callout-bad', getErrorMessage(err, '版の内容を読み込めませんでした。')),
      );
    }
  }

  for (const rev of revisions) {
    const btn = el('button', 'kinko-history-row');
    btn.type = 'button';
    const top = el('div', 'kinko-history-row-top');
    top.append(el('span', 'kinko-history-date', formatDateTime(rev.modifiedAt)));

    const badges = el('span', 'kinko-badges');
    if (rev.head) badges.append(el('span', 'kinko-badge kinko-badge-ok', '先端'));
    if (rev.deleted) badges.append(el('span', 'kinko-badge kinko-badge-err', '削除'));
    if (!rev.available) badges.append(el('span', 'kinko-badge kinko-badge-muted', '同期待ち'));
    top.append(badges);

    const sub = el(
      'div',
      'kinko-history-row-sub',
      `${rev.thisDevice ? 'この端末' : `別端末 (${rev.deviceId.slice(0, 8)})`} ・ ${formatBytes(rev.size)}`,
    );

    btn.append(top, sub);
    btn.addEventListener('click', () => {
      void showRevisionPreview(rev);
    });
    listCol.append(btn);
    rowButtons.set(rev.revId, btn);
  }

  if (revisions[0]) {
    void showRevisionPreview(revisions[0]);
  }

  return {
    destroy() {
      destroyed = true;
      blobs.releaseAll();
      clearEl(container);
    },
  };
}
