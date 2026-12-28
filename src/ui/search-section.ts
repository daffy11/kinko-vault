// 標準の検索の結果の上に出す、金庫の結果。Obsidian の検索結果と同じ要素とクラスで組む。
import type { Id, KinkoHost, KinkoService, SearchHit } from '../core/api.ts';
import { marked } from './sidebar.ts';
import { badges, clearEl, el, folderPath, getErrorMessage, icon, shortName, textButton, wipeEl } from './types.ts';

export interface SearchSection {
  /** 打っている語が変わった */
  search(query: string): void;
  destroy(): void;
}
const PAGE = 20;

export function mountSearchSection(box: HTMLElement, service: KinkoService, host: KinkoHost, on: { open(id: Id, ev: MouseEvent): void; unlock(): void }): SearchSection {
  let query = '';
  let hits: SearchHit[] | null = null;
  let left: number | null = null;
  let folded = false;
  let shown = PAGE;
  let abort: AbortController | null = null;
  let timer: number | null = null;

  function stop(): void {
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
    abort?.abort();
    abort = null;
  }
  function render(): void {
    clearEl(box);
    const phase = service.phase();
    box.hidden = !query.trim() || phase === 'absent';
    if (box.hidden) return;
    if (phase === 'locked') {
      const row = el('div', 'kinko-search-locked');
      row.append(icon(host, 'lock'), el('span', '', '金庫はロック中です'), textButton('開いて探す', () => undefined));
      row.addEventListener('click', on.unlock);
      box.append(row);
      return;
    }
    const live = (hits ?? []).flatMap((h) => {
      const item = service.item(h.itemId);
      return item?.kind === 'file' ? [[h, item] as const] : [];
    });
    const head = el('div', 'tree-item-self is-clickable mod-collapsible kinko-search-head');
    const arrow = el('div', 'tree-item-icon collapse-icon');
    arrow.classList.toggle('is-collapsed', folded);
    host.setIcon(arrow, 'right-triangle');
    const label = el('div', 'tree-item-inner', '金庫');
    head.append(arrow, icon(host, 'lock-open'), label, el('span', 'kinko-search-count', hits === null ? '探しています…' : left ? `${live.length} 件（残り ${left} 件を確認中）` : `${live.length} 件`));
    head.addEventListener('click', () => {
      folded = !folded;
      render();
    });
    box.append(head);
    if (folded) return;
    const list = el('div', 'search-results-children kinko-hideable');
    for (const [hit, item] of live.slice(0, shown)) {
      const result = el('div', 'tree-item search-result');
      const title = el('div', 'tree-item-self search-result-file-title is-clickable');
      const name = el('div', 'tree-item-inner');
      const path = folderPath(service, item);
      name.append(marked(shortName(item), hit.marks(shortName(item))));
      if (path) name.append(el('span', 'kinko-search-path', path));
      title.append(name, ...badges(service, item));
      result.append(title);
      if (hit.excerpt) {
        const text = el('div', 'search-result-file-match tappable');
        text.append(marked(hit.excerpt, hit.marks(hit.excerpt)));
        const matches = el('div', 'search-result-file-matches');
        matches.append(text);
        result.append(matches);
      }
      result.addEventListener('click', (e) => on.open(item.id, e));
      result.addEventListener('auxclick', (e) => e.button === 1 && on.open(item.id, e));
      list.append(result);
    }
    if (live.length > shown) list.append(textButton(`残り ${live.length - shown} 件を表示`, () => ((shown += PAGE), render()), 'kinko-search-more'));
    box.append(list);
  }
  /** keep: 中身が変わった時の探し直し。前の結果を出したまま差し替える */
  function run(keep: boolean): void {
    stop();
    if (!keep) shown = PAGE;
    if (!query.trim() || service.phase() !== 'unlocked') {
      hits = left = null;
      return render();
    }
    if (hits === null) render();
    timer = window.setTimeout(async () => {
      timer = null;
      const ac = (abort = new AbortController());
      const show = (found: SearchHit[], rest: number | null): void => {
        if (ac.signal.aborted || service.phase() !== 'unlocked') return;
        hits = found;
        left = rest;
        render();
      };
      try {
        show(await service.search(query, ac.signal, show), null);
      } catch (e) {
        if (ac.signal.aborted || service.phase() !== 'unlocked') return;
        host.notice(getErrorMessage(e, '金庫の中を探せませんでした。'));
        show(hits ?? [], null);
      }
    }, keep ? 60 : 160);
  }

  const stopListening = service.on((ev) => {
    if (ev.type === 'phase') {
      hits = left = null;
      wipeEl(box);
      run(false);
    } else if (ev.type === 'items' && query.trim()) run(true);
  });
  render();
  return {
    search(next) {
      if (next === query) return;
      query = next;
      run(false);
    },
    destroy() {
      stopListening();
      stop();
      hits = null;
      query = '';
      wipeEl(box);
      box.remove();
    },
  };
}
