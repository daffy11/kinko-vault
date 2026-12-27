import MarkdownIt from 'markdown-it';
import type { Id, KinkoHost, KinkoService } from '../core/api.ts';
import {
  clearEl,
  createBlobTracker,
  el,
  getErrorMessage,
  isAllowedExternalUrl,
  isAudioMime,
  isExternalLikeHref,
  isImageMime,
  isVideoMime,
  resolveVaultItemByName,
  safeDecodeURIComponent,
} from './types.ts';

export interface PreviewHandle {
  update(markdownText: string): void;
  destroy(): void;
}

interface ImageSlotSpec {
  rawSrc: string;
  alt: string;
  fromWiki: boolean;
}

interface SecretRowState {
  value: string;
  revealed: boolean;
  timerId: number | null;
}

export function mountMarkdownPreview(
  container: HTMLElement,
  service: KinkoService,
  host: KinkoHost,
  onOpenItem: (id: Id) => void,
  getGeneration: () => number,
): PreviewHandle {
  let destroyed = false;
  const startGen = getGeneration();
  let renderSeq = 0;
  const blobs = createBlobTracker();
  const secretStates: SecretRowState[] = [];

  function isStale(seq?: number): boolean {
    if (destroyed || getGeneration() !== startGen || service.phase() !== 'unlocked') {
      return true;
    }
    if (seq !== undefined && seq !== renderSeq) {
      return true;
    }
    return false;
  }

  function clearSecrets(): void {
    for (const st of secretStates) {
      if (st.timerId !== null) {
        window.clearInterval(st.timerId);
        st.timerId = null;
      }
      st.value = '';
      st.revealed = false;
    }
    secretStates.length = 0;
  }

  function createMarkdownEngine(slots: ImageSlotSpec[]) {
    const md = new MarkdownIt({
      html: false,
      linkify: true,
      breaks: true,
      typographer: false,
    });
    md.linkify.set({ fuzzyLink: false, fuzzyEmail: false });

    // kinko-link: を許可（それ以外の危険スキームは引き続き拒否）
    const origValidate = md.validateLink.bind(md);
    md.validateLink = (url: string): boolean => {
      if (url.startsWith('kinko-link:')) return true;
      return origValidate(url);
    };

    // ![[target|alt]] と [[target|label]] のインライン構文
    md.inline.ruler.before('emphasis', 'kinko_wikilink', (state, silent) => {
      const start = state.pos;
      const src = state.src;
      const isEmbed = src.startsWith('![[', start);
      const isLink = !isEmbed && src.startsWith('[[', start);
      if (!isEmbed && !isLink) return false;

      const openLen = isEmbed ? 3 : 2;
      const closeIdx = src.indexOf(']]', start + openLen);
      if (closeIdx < 0) return false;

      const inner = src.slice(start + openLen, closeIdx);
      if (inner.includes('\n') || inner.trim().length === 0) return false;

      if (!silent) {
        const pipeIdx = inner.indexOf('|');
        const target = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner).trim();
        const label = (pipeIdx >= 0 ? inner.slice(pipeIdx + 1) : target).trim();

        if (isEmbed) {
          const idx = slots.length;
          slots.push({ rawSrc: target, alt: label || target, fromWiki: true });
          const token = state.push('kinko_embed', '', 0);
          token.meta = { idx };
        } else {
          const openTok = state.push('link_open', 'a', 1);
          openTok.attrSet('href', `kinko-link:${encodeURIComponent(target)}`);
          openTok.attrSet('class', 'kinko-wikilink');
          const txtTok = state.push('text', '', 0);
          txtTok.content = label || target;
          state.push('link_close', 'a', -1);
        }
      }

      state.pos = closeIdx + 2;
      return true;
    });

    // 画像タグはネットワークへ一切出ないプレースホルダへ置換し、DOM 側で安全に差し替える
    md.renderer.rules['kinko_embed'] = (tokens, idx) => {
      const tok = tokens[idx];
      const slotIndex = (tok?.meta as { idx?: number } | undefined)?.idx ?? -1;
      return `<span class="kinko-embed-slot" data-kinko-slot="${slotIndex}"></span>`;
    };

    md.renderer.rules.image = (tokens, idx) => {
      const tok = tokens[idx];
      const rawSrc = String(tok?.attrGet('src') ?? '');
      const alt = String(tok?.content ?? '');
      const slotIndex = slots.length;
      slots.push({ rawSrc, alt, fromWiki: false });
      return `<span class="kinko-embed-slot" data-kinko-slot="${slotIndex}"></span>`;
    };

    return md;
  }

  function update(markdownText: string): void {
    if (isStale()) return;
    renderSeq++;
    const currentSeq = renderSeq;

    blobs.releaseAll();
    clearSecrets();
    clearEl(container);

    const slots: ImageSlotSpec[] = [];
    const md = createMarkdownEngine(slots);

    const prose = el('div', 'kinko-md-body');
    // markdown-it (html: false) の出力だけを innerHTML へ入れる
    prose.innerHTML = md.render(markdownText);

    // 1. ```secret``` ブロックを伏せ字カードへ置き換える
    const secretCodes = prose.querySelectorAll('pre > code.language-secret');
    for (let i = 0; i < secretCodes.length; i++) {
      const codeEl = secretCodes[i];
      const preEl = codeEl?.parentElement;
      if (!codeEl || !preEl) continue;
      const rawText = codeEl.textContent ?? '';
      const card = buildSecretCard(rawText, host, secretStates, () => isStale(currentSeq));
      preEl.replaceWith(card);
    }

    // 2. 画像・埋め込みスロットを解決する（外部画像は絶対に読み込まない）
    const slotEls = prose.querySelectorAll<HTMLElement>('.kinko-embed-slot');
    for (let i = 0; i < slotEls.length; i++) {
      const slotEl = slotEls[i];
      if (!slotEl) continue;
      const idx = Number(slotEl.dataset.kinkoSlot ?? '-1');
      const spec = slots[idx];
      if (!spec) continue;
      hydrateEmbedSlot(slotEl, spec, service, host, blobs, onOpenItem, () => isStale(currentSeq));
    }

    // 3. リンクを検証し、金庫内リンク（[[名前]]・[名前](メモ.md)）と許可済み外部リンク (http/https/mailto) だけ有効化する
    const links = prose.querySelectorAll<HTMLAnchorElement>('a');
    const vaultItems = service.items();
    const bindVaultLink = (a: HTMLAnchorElement, rawTarget: string) => {
      const targetName = safeDecodeURIComponent(rawTarget);
      const target = resolveVaultItemByName(vaultItems, targetName);
      a.removeAttribute('href');
      a.tabIndex = 0;
      a.setAttribute('role', 'button');
      if (target) {
        a.classList.add('kinko-wikilink');
        const openTarget = (e: Event) => {
          e.preventDefault();
          if (!isStale(currentSeq)) {
            onOpenItem(target.id);
          }
        };
        a.addEventListener('click', openTarget);
        a.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            openTarget(e);
          }
        });
      } else {
        a.classList.add('kinko-wikilink', 'kinko-is-missing');
        a.title = '金庫内に見つかりません';
        a.addEventListener('click', (e) => {
          e.preventDefault();
          host.notice('金庫内に項目が見つかりません。');
        });
      }
    };

    for (let i = 0; i < links.length; i++) {
      const a = links[i];
      if (!a) continue;
      const href = a.getAttribute('href') ?? '';
      if (href.startsWith('kinko-link:')) {
        bindVaultLink(a, href.slice('kinko-link:'.length));
      } else if (isAllowedExternalUrl(href)) {
        a.rel = 'noopener noreferrer';
        a.addEventListener('click', (e) => {
          e.preventDefault();
          if (!isStale(currentSeq)) {
            host.openExternal(href);
          }
        });
      } else if (
        href.length > 0 &&
        !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(href) &&
        !href.startsWith('//') &&
        !href.startsWith('#')
      ) {
        bindVaultLink(a, href);
      } else {
        a.removeAttribute('href');
        a.classList.add('kinko-link-blocked');
        a.title = '安全のためこのリンクは開けません';
        a.addEventListener('click', (e) => {
          e.preventDefault();
          host.notice('安全のため http / https / mailto 以外のリンクは開きません。');
        });
      }
    }

    container.append(prose);
  }

  return {
    update,
    destroy() {
      destroyed = true;
      renderSeq++;
      blobs.releaseAll();
      clearSecrets();
      clearEl(container);
    },
  };
}

function hydrateEmbedSlot(
  slotEl: HTMLElement,
  spec: ImageSlotSpec,
  service: KinkoService,
  host: KinkoHost,
  blobs: ReturnType<typeof createBlobTracker>,
  onOpenItem: (id: Id) => void,
  isStale: () => boolean,
): void {
  const src = spec.rawSrc.trim();
  const decodedSrc = safeDecodeURIComponent(src);
  if (!spec.fromWiki && (isExternalLikeHref(src) || isExternalLikeHref(decodedSrc))) {
    const blocked = el('div', 'kinko-ext-img-blocked');
    const ico = el('span', 'kinko-ico');
    host.setIcon(ico, 'shield-off');
    const txt = el('span', 'kinko-ext-img-text', `外部画像（読み込みません）: ${src}`);
    blocked.append(ico, txt);
    slotEl.replaceWith(blocked);
    return;
  }

  const target = resolveVaultItemByName(service.items(), decodedSrc);
  if (!target) {
    const missing = el(
      'div',
      'kinko-embed-missing',
      `金庫内に見つかりません: ${spec.alt || decodedSrc}`,
    );
    slotEl.replaceWith(missing);
    return;
  }

  const wrapper = el('div', 'kinko-embed-box');
  const loading = el('span', 'kinko-embed-loading', `${target.name} を読み込み中…`);
  wrapper.append(loading);
  slotEl.replaceWith(wrapper);

  if (isImageMime(target.mime, target.name)) {
    void service.blobUrl(target.id).then(
      (handle) => {
        if (isStale()) {
          handle.release();
          return;
        }
        blobs.track(handle);
        clearEl(wrapper);
        const img = el('img', 'kinko-embed-img');
        img.src = handle.url;
        img.alt = spec.alt || target.name;
        img.addEventListener('click', () => onOpenItem(target.id));
        const cap = el('div', 'kinko-embed-caption', target.name);
        wrapper.append(img, cap);
      },
      (err) => {
        if (isStale()) return;
        clearEl(wrapper);
        wrapper.append(
          el('div', 'kinko-embed-missing', `${target.name}: ${getErrorMessage(err, '読み込めませんでした')}`),
        );
      },
    );
    return;
  }

  if (isAudioMime(target.mime, target.name) || isVideoMime(target.mime, target.name)) {
    void service.blobUrl(target.id).then(
      (handle) => {
        if (isStale()) {
          handle.release();
          return;
        }
        blobs.track(handle);
        clearEl(wrapper);
        const isVideo = isVideoMime(target.mime, target.name);
        const mediaEl = el(isVideo ? 'video' : 'audio', 'kinko-embed-media');
        mediaEl.controls = true;
        mediaEl.src = handle.url;
        const cap = el('div', 'kinko-embed-caption', target.name);
        wrapper.append(mediaEl, cap);
      },
      (err) => {
        if (isStale()) return;
        clearEl(wrapper);
        wrapper.append(
          el('div', 'kinko-embed-missing', `${target.name}: ${getErrorMessage(err, '読み込めませんでした')}`),
        );
      },
    );
    return;
  }

  // 画像・メディア以外の埋め込みは金庫内項目を開くカードとして表示
  clearEl(wrapper);
  const openBtn = el('button', 'kinko-btn kinko-btn-sm', `${target.name} を開く`);
  openBtn.type = 'button';
  openBtn.addEventListener('click', () => onOpenItem(target.id));
  wrapper.append(openBtn);
}

function buildSecretCard(
  rawText: string,
  host: KinkoHost,
  registry: SecretRowState[],
  isStale: () => boolean,
): HTMLElement {
  const card = el('div', 'kinko-secret-card');
  const head = el('div', 'kinko-secret-head');
  const ico = el('span', 'kinko-ico');
  host.setIcon(ico, 'key-round');
  const title = el('span', 'kinko-secret-title', '秘匿情報');
  head.append(ico, title);
  card.append(head);

  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length === 0) {
    card.append(el('div', 'kinko-secret-empty', '値がありません。'));
    return card;
  }

  const list = el('div', 'kinko-secret-list');
  for (const line of lines) {
    const colonIdx = line.search(/[:：]/);
    const key = colonIdx > 0 ? line.slice(0, colonIdx).trim() : '秘密値';
    const val = colonIdx > 0 ? line.slice(colonIdx + 1).trim() : line;

    const state: SecretRowState = { value: val, revealed: false, timerId: null };
    registry.push(state);

    const row = el('div', 'kinko-secret-row');
    const keyEl = el('span', 'kinko-secret-key', key);
    const valEl = el('code', 'kinko-secret-val', '••••••••');
    const statusEl = el('span', 'kinko-secret-countdown', '');

    const btnGroup = el('div', 'kinko-secret-actions');
    const showBtn = el('button', 'kinko-btn kinko-btn-sm', '表示');
    showBtn.type = 'button';
    showBtn.setAttribute('aria-pressed', 'false');

    const copyBtn = el('button', 'kinko-btn kinko-btn-sm kinko-btn-primary', 'コピー');
    copyBtn.type = 'button';

    showBtn.addEventListener('click', () => {
      if (isStale()) return;
      state.revealed = !state.revealed;
      valEl.textContent = state.revealed ? state.value : '••••••••';
      showBtn.textContent = state.revealed ? '隠す' : '表示';
      showBtn.setAttribute('aria-pressed', String(state.revealed));
      valEl.classList.toggle('kinko-is-revealed', state.revealed);
    });

    copyBtn.addEventListener('click', async () => {
      if (isStale()) return;
      try {
        const secs = await host.copySecret(state.value);
        if (isStale()) return;
        if (state.timerId !== null) {
          window.clearInterval(state.timerId);
          state.timerId = null;
        }
        if (secs > 0) {
          let remaining = secs;
          statusEl.textContent = `コピー済み（あと ${remaining} 秒で消去）`;
          state.timerId = window.setInterval(() => {
            if (isStale()) {
              if (state.timerId !== null) {
                window.clearInterval(state.timerId);
                state.timerId = null;
              }
              return;
            }
            remaining--;
            if (remaining <= 0) {
              if (state.timerId !== null) {
                window.clearInterval(state.timerId);
                state.timerId = null;
              }
              statusEl.textContent = 'クリップボードを消去しました';
            } else {
              statusEl.textContent = `コピー済み（あと ${remaining} 秒で消去）`;
            }
          }, 1000);
        } else {
          statusEl.textContent =
            'コピーしました。自動では消えません。使い終わったら別の文字をコピーしてください';
        }
      } catch (err) {
        if (isStale()) return;
        host.notice(getErrorMessage(err, 'コピーに失敗しました。'));
      }
    });

    btnGroup.append(showBtn, copyBtn);
    const valWrap = el('div', 'kinko-secret-valwrap');
    valWrap.append(valEl, statusEl);
    row.append(keyEl, valWrap, btnGroup);
    list.append(row);
  }

  card.append(list);
  return card;
}
