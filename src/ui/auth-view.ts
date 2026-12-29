// 金庫を作る画面と、解除する画面。
import type { KinkoHost, KinkoService } from '../core/api.ts';
import { newPasswordFields, passwordField } from './password-fields.ts';
import { clearEl, el, getErrorMessage, icon, lockNote, textButton } from './types.ts';

export interface AuthViewHandle {
  /** 鍵の計算の途中でやめた。開き終わっても、すぐロックする */
  cancel(): void;
  destroy(): void;
}

export function mountAuthView(
  container: HTMLElement,
  phase: 'absent' | 'locked',
  service: KinkoService,
  host: KinkoHost,
  getGeneration: () => number,
  /** 利用者が自分で開いた時だけ true。自動ロックの後に、キーボードを勝手に出さない */
  focus: boolean,
): AuthViewHandle {
  clearEl(container);
  let destroyed = false;
  let cancelled = false;
  const startGen = getGeneration();
  const isStale = (): boolean => destroyed || getGeneration() !== startGen;

  const wrap = el('div', 'kinko-auth');
  wrap.dataset.phase = phase;
  const box = el('div', 'kinko-auth-box');
  const brand = el('div', 'kinko-auth-brand');
  const emblem = el('div', 'kinko-auth-emblem');
  host.setIcon(emblem, phase === 'absent' ? 'shield-plus' : 'lock');
  const words = el('div');
  words.append(
    el('div', 'kinko-auth-title', phase === 'absent' ? '金庫を作る' : '金庫はロックされています'),
    el('div', 'kinko-auth-sub', phase === 'absent' ? '中身は、この端末の中で暗号化してから保存します。' : 'パスワードで開きます'),
  );
  brand.append(emblem, words);
  box.append(brand);
  wrap.append(box);
  container.append(wrap);
  if (phase === 'absent') buildCreate();
  else buildUnlock();

  /** 途中経過と失敗を、いつも同じ場所に出す欄 */
  function statusLine(idle: string): { root: HTMLElement; idle(): void; busy(text: string): void; error(text: string): void } {
    const root = el('div', 'kinko-auth-status');
    root.setAttribute('role', 'status');
    const set = (state: string, ...nodes: (Node | string)[]): void => {
      root.dataset.state = state;
      root.replaceChildren(...nodes);
    };
    set('', idle);
    return {
      root,
      idle: () => set('', idle),
      busy: (text) => set('busy', el('span', 'kinko-spinner'), el('span', '', text)),
      error: (text) => set('error', el('span', '', text)),
    };
  }

  function buildUnlock(): void {
    const form = el('form', 'kinko-form');
    const pw = passwordField(host, 'パスワード', 'current-password');
    pw.input.enterKeyHint = 'go';
    pw.input.placeholder = 'パスワード';
    const submit = el('button', 'kinko-btn mod-cta kinko-auth-submit', 'ロックを解除');
    submit.type = 'submit';
    const status = statusLine(lockNote(host));
    form.append(pw.root, submit, status.root);
    box.append(form);

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (submit.disabled) return;
      const value = pw.take();
      if (!value) {
        status.error('パスワードを入れてください。');
        pw.input.focus();
        return;
      }
      submit.disabled = pw.input.disabled = true;
      status.busy('鍵を計算しています…');
      try {
        await service.unlock(value);
        if (cancelled) service.lock();
      } catch (err) {
        if (isStale()) return;
        status.error(getErrorMessage(err, '開けませんでした。'));
      } finally {
        if (!isStale()) {
          submit.disabled = pw.input.disabled = false;
          pw.input.focus();
        }
      }
    });
    if (focus) pw.input.focus();
  }

  function buildCreate(): void {
    const form = el('form', 'kinko-form');
    if (service.missing()) {
      const lost = el('div', 'kinko-callout kinko-callout-warn');
      lost.append(
        icon(host, 'alert-triangle'),
        el('span', '', 'この端末で前に開いた金庫のファイルが、見当たりません。同期が終わっていないか、フォルダーが変わっています。新しく作る前に確かめてください。'),
      );
      const again = textButton('もう一度探す', () => void service.refresh().then(() => !isStale() && host.notice('まだ見つかりません。')), 'mod-cta');
      const anyway = textButton('それでも、新しく作る', () => form.classList.remove('kinko-is-missing'));
      const row = el('div', 'kinko-lost');
      row.append(lost, again, anyway);
      form.classList.add('kinko-is-missing');
      box.append(row);
    }
    const pw = newPasswordFields(host);
    const ack = el('label', 'kinko-check-row');
    const box2 = el('input');
    box2.type = 'checkbox';
    ack.append(box2, el('span', '', 'パスワードを忘れると、誰にも開けられないことを承知しました'));
    const submit = el('button', 'kinko-btn mod-cta kinko-auth-submit', '金庫を作る');
    submit.type = 'submit';
    const status = statusLine('同じパスワードを、ほかの所で使わないでください');
    let busy = false;
    const update = (): void => {
      submit.disabled = busy || !pw.ready() || !box2.checked;
    };
    pw.onChange(update);
    box2.addEventListener('change', update);
    form.append(pw.root, ack, submit, status.root);
    box.append(form);
    update();

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (submit.disabled) return;
      busy = true;
      const value = pw.take();
      update();
      status.busy('鍵と金庫を作っています…');
      try {
        await service.create(value);
        if (cancelled) service.lock();
      } catch (err) {
        if (!isStale()) status.error(getErrorMessage(err, '作れませんでした。'));
      } finally {
        busy = false;
        if (!isStale()) update();
      }
    });
  }

  return {
    cancel: () => void (cancelled = true),
    destroy() {
      destroyed = true;
      clearEl(container);
    },
  };
}
