import MarkdownIt from 'markdown-it';
import type { Id, ItemInfo, KinkoHost, KinkoService } from '../core/api.ts';
import { coverLine, readFences, secretLines } from '../core/fences.ts';
import { tagAt } from '../core/search.ts';
import { otpCode, otpLeft, parseOtp, type Otp } from '../core/otp.ts';
import { splitRow } from '../core/secrets.ts';
import { secretText } from './find-read.ts';
import {
  clearEl,
  displayName,
  el,
  formatBytes,
  getErrorMessage,
  icon,
  iconButton,
  isAllowedExternalUrl,
  isAudioMime,
  isExternalLikeHref,
  isImageMime,
  isVideoMime,
  safeDecodeURIComponent,
  setIconButton,
  vaultNames,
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

export interface PreviewCallbacks {
  openItem(id: Id): void;
  openTag(tag: string): void;
  /** このノートのあるフォルダー。同じ名前の物がいくつもある時に、近い方を選ぶ */
  near(): Id | null;
  /** チェックリストの印を押した。line は本文の行番号（0 から） */
  toggleTask(line: number): void;
}

export function mountMarkdownPreview(
  container: HTMLElement,
  service: KinkoService,
  host: KinkoHost,
  on: PreviewCallbacks,
  getGeneration: () => number,
): PreviewHandle {
  let destroyed = false;
  const startGen = getGeneration();
  let renderSeq = 0;
  /** 秘密の値・Blob URL・時計の後始末 */
  let cleanups: (() => void)[] = [];
  const cleanUp = (): void => {
    for (const f of cleanups) f();
    cleanups = [];
  };

  function isStale(seq?: number): boolean {
    if (destroyed || getGeneration() !== startGen || service.phase() !== 'unlocked') {
      return true;
    }
    if (seq !== undefined && seq !== renderSeq) {
      return true;
    }
    return false;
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

    // #タグ
    md.inline.ruler.before('emphasis', 'kinko_tag', (state, silent) => {
      const name = state.src[state.pos] === '#' ? tagAt(state.src, state.pos) : null;
      if (!name) return false;
      if (!silent) state.push('kinko_tag', '', 0).content = name;
      state.pos += 1 + name.length;
      return true;
    });
    md.renderer.rules['kinko_tag'] = (tokens, idx) => {
      const name = md.utils.escapeHtml(tokens[idx]!.content);
      return `<button type="button" class="kinko-tag clickable-icon" data-kinko-tag="${name}">#${name}</button>`;
    };
    // ==強調==
    md.inline.ruler.before('emphasis', 'kinko_mark', (state, silent) => {
      const m = /^==(?=\S)([^\n]*?\S)==/.exec(state.src.slice(state.pos, state.posMax));
      if (!m) return false;
      if (!silent) {
        state.push('mark_open', 'mark', 1);
        const { pos, posMax } = state;
        state.pos = pos + 2;
        state.posMax = pos + 2 + m[1]!.length;
        state.md.inline.tokenize(state);
        state.pos = pos;
        state.posMax = posMax;
        state.push('mark_close', 'mark', -1);
      }
      state.pos += m[0].length;
      return true;
    });
    // - [ ] チェックリスト
    md.core.ruler.after('inline', 'kinko_task', (state) => {
      state.tokens.forEach((token, i) => {
        const item = state.tokens[i - 2];
        const first = token.children?.[0];
        const m = /^\[([ xX])\]\s/.exec(token.content);
        if (token.type !== 'inline' || item?.type !== 'list_item_open' || !m || first?.type !== 'text') return;
        first.content = first.content.slice(m[0].length);
        item.attrJoin('class', 'kinko-task');
        const box = new state.Token('kinko_task', '', 0);
        box.meta = { line: item.map?.[0] ?? -1, done: m[1] !== ' ' };
        token.children!.unshift(box);
      });
    });
    md.renderer.rules['kinko_task'] = (tokens, idx) => {
      const { line, done } = tokens[idx]!.meta as { line: number; done: boolean };
      return `<input type="checkbox" class="task-list-item-checkbox kinko-check" data-kinko-line="${line}"${done ? ' checked' : ''}>`;
    };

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

    cleanUp();
    clearEl(container);

    const slots: ImageSlotSpec[] = [];
    const md = createMarkdownEngine(slots);
    const find = vaultNames(service.items(), on.near());

    const prose = el('div', 'kinko-prose markdown-rendered');
    // markdown-it (html: false) の出力だけを innerHTML へ入れる。```secret の欄は、編集や検索と同じ読み方にそろえてから描く
    prose.innerHTML = md.render(readFences(markdownText).text);

    // 1. ```secret``` ブロックを伏せ字カードへ置き換える
    const secretCodes = prose.querySelectorAll('pre > code[class~="language-secret" i]');
    for (let i = 0; i < secretCodes.length; i++) {
      const codeEl = secretCodes[i];
      const preEl = codeEl?.parentElement;
      if (!codeEl || !preEl) continue;
      const rawText = codeEl.textContent ?? '';
      const card = buildSecretCard(rawText, host, cleanups, () => isStale(currentSeq));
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
      hydrateEmbedSlot(slotEl, spec, find, service, host, cleanups, on.openItem);
    }

    // 3. リンクを検証し、金庫内リンク（[[名前]]・[名前](メモ.md)）と許可済み外部リンク (http/https/mailto) だけ有効化する
    const links = prose.querySelectorAll<HTMLAnchorElement>('a');
    const bindVaultLink = (a: HTMLAnchorElement, rawTarget: string) => {
      const targetName = safeDecodeURIComponent(rawTarget);
      const target = find(targetName);
      a.removeAttribute('href');
      a.tabIndex = 0;
      a.setAttribute('role', 'button');
      if (target) {
        a.classList.add('kinko-wikilink');
        const openTarget = (e: Event) => {
          e.preventDefault();
          if (!isStale(currentSeq)) {
            on.openItem(target.id);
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

    for (const b of prose.querySelectorAll<HTMLElement>('[data-kinko-tag]')) b.addEventListener('click', () => on.openTag(b.dataset.kinkoTag!));
    for (const c of prose.querySelectorAll<HTMLInputElement>('[data-kinko-line]')) c.addEventListener('change', () => on.toggleTask(Number(c.dataset.kinkoLine)));

    container.append(prose);
  }

  return {
    update,
    destroy() {
      destroyed = true;
      renderSeq++;
      cleanUp();
      clearEl(container);
    },
  };
}

function hydrateEmbedSlot(
  slotEl: HTMLElement,
  spec: ImageSlotSpec,
  find: (name: string) => ItemInfo | null,
  service: KinkoService,
  host: KinkoHost,
  cleanups: (() => void)[],
  onOpenItem: (id: Id) => void,
): void {
  const src = spec.rawSrc.trim();
  const decodedSrc = safeDecodeURIComponent(src);
  if (!spec.fromWiki && (isExternalLikeHref(src) || isExternalLikeHref(decodedSrc))) {
    const blocked = el('div', 'kinko-embed-note');
    blocked.append(icon(host, 'shield-off'), el('span', '', `外部の画像は読み込みません: ${src}`));
    slotEl.replaceWith(blocked);
    return;
  }
  const target = find(decodedSrc);
  if (!target) {
    slotEl.replaceWith(el('div', 'kinko-embed-note', `金庫の中に見つかりません: ${spec.alt || decodedSrc}`));
    return;
  }
  const box = el('div', 'kinko-embed');
  slotEl.replaceWith(box);
  cleanups.push(renderEmbed(box, target, spec.alt, service, host, onOpenItem));
}

/** 金庫の中の項目を、本文の中に出す。戻り値は後始末 */
export function renderEmbed(box: HTMLElement, target: ItemInfo, alt: string, service: KinkoService, host: KinkoHost, onOpenItem: (id: Id) => void): () => void {
  let gone = false;
  let release: (() => void) | null = null;
  const card = (note: string): void => {
    const btn = el('button', 'kinko-embed-card clickable-icon');
    btn.type = 'button';
    const texts = el('span', 'kinko-embed-texts');
    texts.append(el('span', 'kinko-name', displayName(target)), el('span', 'kinko-hit-meta', note));
    btn.append(icon(host, target.kind === 'folder' ? 'folder' : 'file'), texts);
    btn.addEventListener('click', () => onOpenItem(target.id));
    box.replaceChildren(btn);
  };
  const image = isImageMime(target.mime, target.name);
  const video = isVideoMime(target.mime, target.name);
  if (!image && !video && !isAudioMime(target.mime, target.name)) card(formatBytes(target.size));
  else {
    box.append(el('span', 'kinko-hit-meta', '読み込んでいます…'));
    service.blobUrl(target.id).then(
      (handle) => {
        if (gone) return handle.release();
        release = handle.release;
        if (image) {
          const img = el('img', 'kinko-embed-img');
          img.src = handle.url;
          img.alt = alt || target.name;
          img.addEventListener('click', () => onOpenItem(target.id));
          box.replaceChildren(img);
        } else {
          const media = el(video ? 'video' : 'audio', 'kinko-embed-media');
          media.controls = true;
          media.addEventListener('timeupdate', () => host.active?.());
          media.src = handle.url;
          box.replaceChildren(media);
        }
      },
      (e: unknown) => !gone && card(getErrorMessage(e, '読み込めませんでした。')),
    );
  }
  return () => {
    gone = true;
    release?.();
    clearEl(box);
  };
}

/** 版の本文を、そのまま見せる。秘密の値は伏せ、押した時だけ出す */
export function plainText(raw: string): HTMLElement {
  const text = raw.replace(/\r\n?/g, '\n');
  const box = el('div');
  const pre = el('pre', 'kinko-merge-pre', text);
  box.append(pre);
  const secret = secretLines(text);
  const covered = text.split('\n').map((l, i) => (secret[i] ? coverLine(l) : l)).join('\n');
  if (covered === text) return box;
  const btn = el('button', 'kinko-btn', '秘密の値を表示');
  btn.type = 'button';
  btn.addEventListener('click', () => {
    const show = pre.textContent === covered;
    pre.textContent = show ? text : covered;
    btn.textContent = show ? '秘密の値を隠す' : '秘密の値を表示';
  });
  pre.textContent = covered;
  box.prepend(btn);
  return box;
}

/** 2 段階認証の番号の欄。毎秒描き直す。戻り値の code は、いま写してよい番号 */
function otpField(otp: Otp, isStale: () => boolean, cleanups: (() => void)[]): { el: HTMLElement; code(): Promise<string> } {
  const box = el('span', 'kinko-otp');
  const digits = el('code', 'kinko-otp-code', '–'.repeat(otp.digits));
  const left = el('span', 'kinko-otp-left');
  box.append(digits, left);
  let made = { step: -1, code: '' };
  const step = (now: number): number => Math.floor(now / 1000 / otp.period);
  let gone = false;
  let clock = 0;
  const stop = (): void => {
    gone = true;
    window.clearInterval(clock);
    otp.key.fill(0);
    made = { step: -1, code: '' };
    digits.textContent = '';
  };
  const fresh = async (): Promise<string> => {
    if (gone) throw new Error('この番号の欄は、もう閉じています。');
    const now = Date.now();
    if (made.step !== step(now)) {
      const code = await otpCode(otp, now);
      made = { step: step(now), code };
    }
    return made.code;
  };
  const tick = async (): Promise<void> => {
    if (gone) return;
    if (isStale()) return stop();
    const code = await fresh().catch(() => '');
    if (gone || isStale()) return;
    const rest = otpLeft(otp, Date.now());
    const half = Math.ceil(otp.digits / 2);
    digits.textContent = code ? `${code.slice(0, half)} ${code.slice(half)}` : '作れません';
    left.textContent = `あと ${rest} 秒`;
    left.classList.toggle('kinko-is-soon', rest <= 5);
  };
  void tick();
  clock = window.setInterval(() => void tick(), 1000);
  cleanups.push(stop);
  return { el: box, code: fresh };
}

const HIDDEN = '••••••••••';
/** そのまま開いてよい URL。https://銀行@別のサイト/ のような、行き先を見誤る形は除く */
function isPlainSite(value: string): boolean {
  if (!/^https?:\/\//i.test(value) || !isAllowedExternalUrl(value)) return false;
  const { username, password } = new URL(value);
  return !username && !password;
}
/** 見せている秘密の値を、全部伏せる */
export function hideSecrets(root: HTMLElement): void {
  for (const eye of root.querySelectorAll<HTMLElement>('.kinko-secret-eye[aria-pressed="true"]')) eye.click();
}
const IDLE = '値は、押すまで隠しています';

/** ```secret の中身。1 行が「項目名: 値」。状態は上の決まった欄にだけ出し、押しても行がずれない */
export function buildSecretCard(rawText: string, host: KinkoHost, cleanups: (() => void)[], isStale: () => boolean, onEdit?: () => void): HTMLElement {
  const card = el('div', 'kinko-secret');
  const head = el('div', 'kinko-secret-head');
  const title = el('span', 'kinko-secret-title');
  title.append(icon(host, 'key-round'), '秘密の値');
  const status = el('span', 'kinko-secret-status', IDLE);
  status.setAttribute('role', 'status');
  head.append(title, status);
  if (onEdit) {
    const pen = iconButton(host, 'pencil', '秘密の値を書き換える', onEdit);
    pen.classList.add('kinko-secret-edit');
    head.append(pen);
  }
  card.append(head);

  let clock: number | null = null;
  let done: HTMLButtonElement | null = null;
  let turn = 0;
  const say = (text: string, copied = false): void => {
    status.textContent = text;
    status.classList.toggle('kinko-is-ok', copied);
  };
  const paint = (btn: HTMLButtonElement, copied: boolean): void => {
    btn.classList.toggle('kinko-is-done', copied);
    btn.replaceChildren(icon(host, copied ? 'check' : 'copy'), copied ? '済' : 'コピー');
  };
  const reset = (): void => {
    if (clock !== null) window.clearInterval(clock);
    clock = null;
    if (done) paint(done, false);
    done = null;
  };

  const lines = rawText.split(/\r?\n/).flatMap((l) => (l.trim() ? [l.trim()] : []));
  if (!lines.length) card.append(el('div', 'kinko-secret-row', '「項目名: 値」の形で書くと、ここに並びます。'));
  for (const line of lines) {
    const { label, value: written } = splitRow(line);
    let value = written;
    const otp = parseOtp(label, value);
    const row = el('div', 'kinko-secret-row');
    let raw = line;
    secretText.set(row, () => raw);
    const info = el('div', 'kinko-secret-info');
    const key = label || '値';
    // 種なのに番号を作れない形。種が見えたり、番号のつもりで種をコピーしたりしないよう、直す時だけ見せる
    const odd = !otp && /^otpauth/i.test(value);
    const val = el('code', 'kinko-secret-val', odd ? '番号を作れない形です' : value ? HIDDEN : '未入力');
    const code = otp && otpField(otp, isStale, cleanups);
    info.append(el('span', 'kinko-secret-key', key), code?.el ?? val);
    const eye = iconButton(host, 'eye', `${key} を表示`, () => {
      const show = val.textContent === HIDDEN;
      val.textContent = show ? value : HIDDEN;
      val.classList.toggle('kinko-is-shown', show);
      eye.setAttribute('aria-pressed', String(show));
      setIconButton(host, eye, show ? 'eye-off' : 'eye', `${key} を${show ? '隠す' : '表示'}`);
    });
    eye.classList.add('kinko-secret-eye');
    const site = !otp && isPlainSite(value) ? iconButton(host, 'external-link', `${key} を開く`, () => host.openExternal(value)) : null;
    site?.classList.add('kinko-secret-eye');
    const copy = el('button', 'kinko-secret-copy mod-cta');
    copy.type = 'button';
    copy.setAttribute('aria-label', `${key} をコピー`);
    paint(copy, false);
    copy.addEventListener('click', async () => {
      const mine = ++turn;
      try {
        const { seconds, end } = await host.copySecret(code ? await code.code() : value);
        if (isStale() || mine !== turn) return;
        reset();
        done = copy;
        paint(copy, true);
        if (!seconds) return say('コピー済み（自動では消えません）', true);
        let rest = seconds;
        const tick = (): void => say(`コピー済み（あと ${Math.max(0, rest--)} 秒で消去）`, true);
        tick();
        clock = window.setInterval(tick, 1000);
        const result = await end;
        if (isStale() || mine !== turn) return;
        reset();
        say({ cleared: 'クリップボードから消しました', changed: IDLE, failed: '消せませんでした。別の文字をコピーしてください' }[result]);
      } catch (e) {
        if (!isStale()) host.notice(getErrorMessage(e, 'コピーできませんでした。'));
      }
    });
    eye.disabled = copy.disabled = !value || odd;
    // 2 段階認証の種は、見せない。書き換える時だけ、鉛筆で開く
    row.append(info, ...(site ? [site] : []), ...(otp ? [] : [eye]), copy);
    card.append(row);
    cleanups.push(() => {
      value = raw = '';
      val.textContent = '';
    });
  }
  cleanups.push(() => {
    turn++;
    reset();
  });
  return card;
}
