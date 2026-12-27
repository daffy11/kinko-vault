import type { KinkoHost, KinkoService, VaultPhase } from '../core/api.ts';
import { clearEl, el, evaluatePasswordStrength, getErrorMessage } from './types.ts';

export interface AuthViewHandle {
  destroy(): void;
}

export function mountAuthView(
  container: HTMLElement,
  phase: Exclude<VaultPhase, 'unlocked'>,
  service: KinkoService,
  host: KinkoHost,
  getGeneration: () => number,
): AuthViewHandle {
  clearEl(container);
  let destroyed = false;
  const startGen = getGeneration();

  const wrap = el('div', 'kinko-auth-wrap');
  const card = el('section', 'kinko-auth-card');
  card.setAttribute('aria-label', phase === 'absent' ? '金庫の作成' : '金庫のロック解除');

  const brand = el('div', 'kinko-auth-brand');
  const emblem = el('div', 'kinko-auth-emblem');
  host.setIcon(emblem, phase === 'absent' ? 'shield-plus' : 'lock');
  const title = el('h1', 'kinko-auth-title', phase === 'absent' ? 'Kinko Vault を作成' : 'Kinko Vault');
  const subtitle = el(
    'p',
    'kinko-auth-subtitle',
    phase === 'absent'
      ? 'この金庫の中身は端末内で暗号化され、Obsidian の検索や通常の編集画面には平文を渡しません。'
      : '金庫はロックされています。パスワードを入力して開いてください。',
  );
  brand.append(emblem, title, subtitle);
  card.append(brand);

  if (phase === 'absent') {
    buildCreateForm(card, service, host, () => destroyed || getGeneration() !== startGen);
  } else {
    buildUnlockForm(card, service, host, () => destroyed || getGeneration() !== startGen);
  }

  wrap.append(card);
  container.append(wrap);

  return {
    destroy() {
      destroyed = true;
      clearEl(container);
    },
  };
}

function buildCreateForm(
  card: HTMLElement,
  service: KinkoService,
  host: KinkoHost,
  isStale: () => boolean,
): void {
  const form = el('form', 'kinko-form');

  const tipBox = el('div', 'kinko-tip-box');
  const tipTitle = el('div', 'kinko-tip-title', '推測されにくいパスワードの作り方');
  const tipText = el(
    'p',
    'kinko-tip-text',
    '無作為に選んだ単語を 6 つ以上並べる（パスフレーズ）と、覚えやすく高い強度を保てます。他のサービスと同じパスワードは使わないでください。',
  );
  tipBox.append(tipTitle, tipText);

  // 1 回目のパスワード
  const field1 = el('div', 'kinko-field');
  const label1 = el('label', 'kinko-field-label', '新しいパスワード');
  label1.htmlFor = 'kinko-create-pw1';
  const pwRow1 = el('div', 'kinko-pw-row');
  const pw1 = el('input', 'kinko-input');
  pw1.id = 'kinko-create-pw1';
  pw1.type = 'password';
  pw1.autocomplete = 'new-password';
  pw1.placeholder = '12 文字以上が必要';
  pw1.required = true;
  const toggle1 = createPasswordToggle(pw1, host);
  pwRow1.append(pw1, toggle1);

  // 強度メーター
  const strengthWrap = el('div', 'kinko-strength');
  const meterTrack = el('div', 'kinko-strength-track');
  const meterFill = el('div', 'kinko-strength-fill');
  meterTrack.append(meterFill);
  const strengthMeta = el('div', 'kinko-strength-meta');
  const strengthLabel = el('span', 'kinko-strength-label', '未入力');
  const lengthLabel = el('span', 'kinko-strength-len', '0 文字');
  strengthMeta.append(strengthLabel, lengthLabel);
  const strengthHint = el(
    'div',
    'kinko-strength-hint',
    '12 文字以上が必要です。無作為に選んだ単語を 6 つ以上並べると覚えやすく強力です。',
  );
  strengthWrap.append(meterTrack, strengthMeta, strengthHint);
  field1.append(label1, pwRow1, strengthWrap);

  // 2 回目のパスワード
  const field2 = el('div', 'kinko-field');
  const label2 = el('label', 'kinko-field-label', '新しいパスワード（確認のため再入力）');
  label2.htmlFor = 'kinko-create-pw2';
  const pwRow2 = el('div', 'kinko-pw-row');
  const pw2 = el('input', 'kinko-input');
  pw2.id = 'kinko-create-pw2';
  pw2.type = 'password';
  pw2.autocomplete = 'new-password';
  pw2.placeholder = 'もう一度入力してください';
  pw2.required = true;
  const toggle2 = createPasswordToggle(pw2, host);
  pwRow2.append(pw2, toggle2);
  const matchMsg = el('div', 'kinko-field-note', '同じパスワードを 2 回入力してください。');
  field2.append(label2, pwRow2, matchMsg);

  // 復旧不可の確認チェックボックス
  const ackLabel = el('label', 'kinko-check-row');
  const ackBox = el('input', 'kinko-checkbox');
  ackBox.type = 'checkbox';
  const ackText = el(
    'span',
    'kinko-check-text',
    'パスワードを忘れると、誰にも復旧できないことを理解しました。',
  );
  ackLabel.append(ackBox, ackText);

  const errorBox = el('div', 'kinko-alert kinko-alert-error');
  errorBox.setAttribute('role', 'alert');
  errorBox.hidden = true;

  const progressBox = el('div', 'kinko-status-banner');
  progressBox.hidden = true;
  const spinner = el('span', 'kinko-spinner');
  const progressText = el('span', '', '主鍵と金庫を作成しています…（数秒かかることがあります）');
  progressBox.append(spinner, progressText);

  const submitBtn = el('button', 'kinko-btn kinko-btn-primary kinko-btn-block', '金庫を作成して開く');
  submitBtn.type = 'submit';
  submitBtn.disabled = true;

  let busy = false;

  const updateValidation = () => {
    const v1 = pw1.value;
    const v2 = pw2.value;
    const st = evaluatePasswordStrength(v1);
    strengthLabel.textContent = st.label;
    lengthLabel.textContent = `${st.length} 文字`;
    strengthHint.textContent = st.hint;
    meterFill.dataset.level = String(st.level);

    const matched = v1.length > 0 && v1 === v2;
    if (v2.length === 0) {
      matchMsg.textContent = '同じパスワードを 2 回入力してください。';
      matchMsg.className = 'kinko-field-note';
    } else if (matched) {
      matchMsg.textContent = 'パスワードが一致しました。';
      matchMsg.className = 'kinko-field-note kinko-is-ok';
    } else {
      matchMsg.textContent = '1 回目と一致していません。';
      matchMsg.className = 'kinko-field-note kinko-is-err';
    }

    submitBtn.disabled = busy || !st.acceptable || !matched || !ackBox.checked;
  };

  pw1.addEventListener('input', updateValidation);
  pw2.addEventListener('input', updateValidation);
  ackBox.addEventListener('change', updateValidation);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy) return;
    const v1 = pw1.value;
    const v2 = pw2.value;
    // 使った直後に空にする
    pw1.value = '';
    pw2.value = '';
    pw1.type = 'password';
    pw2.type = 'password';

    if (v1.length === 0 || v1 !== v2) {
      errorBox.textContent = 'パスワードが一致していません。もう一度入力してください。';
      errorBox.hidden = false;
      updateValidation();
      pw1.focus();
      return;
    }
    if (!ackBox.checked) {
      errorBox.textContent = '復旧できないことの確認欄にチェックを入れてください。';
      errorBox.hidden = false;
      updateValidation();
      return;
    }

    busy = true;
    errorBox.hidden = true;
    progressBox.hidden = false;
    pw1.disabled = true;
    pw2.disabled = true;
    ackBox.disabled = true;
    submitBtn.disabled = true;

    try {
      await service.create(v1);
      if (!isStale()) {
        host.notice('金庫を作成しました。');
      }
    } catch (err) {
      if (isStale()) return;
      errorBox.textContent = getErrorMessage(err, '金庫の作成に失敗しました。');
      errorBox.hidden = false;
    } finally {
      if (!isStale()) {
        busy = false;
        progressBox.hidden = true;
        pw1.disabled = false;
        pw2.disabled = false;
        ackBox.disabled = false;
        updateValidation();
        pw1.focus();
      }
    }
  });

  form.append(tipBox, field1, field2, ackLabel, errorBox, progressBox, submitBtn);
  card.append(form);
  pw1.focus();
}

function buildUnlockForm(
  card: HTMLElement,
  service: KinkoService,
  host: KinkoHost,
  isStale: () => boolean,
): void {
  const form = el('form', 'kinko-form');

  const field = el('div', 'kinko-field');
  const label = el('label', 'kinko-field-label', 'パスワード');
  label.htmlFor = 'kinko-unlock-pw';
  const pwRow = el('div', 'kinko-pw-row');
  const input = el('input', 'kinko-input');
  input.id = 'kinko-unlock-pw';
  input.type = 'password';
  input.autocomplete = 'current-password';
  input.placeholder = '金庫のパスワードを入力';
  input.required = true;
  const toggleBtn = createPasswordToggle(input, host);
  pwRow.append(input, toggleBtn);
  field.append(label, pwRow);

  const errorBox = el('div', 'kinko-alert kinko-alert-error');
  errorBox.setAttribute('role', 'alert');
  errorBox.hidden = true;

  const progressBox = el('div', 'kinko-status-banner');
  progressBox.hidden = true;
  const spinner = el('span', 'kinko-spinner');
  const progressText = el('span', '', '鍵を計算しています…（1〜数秒かかることがあります）');
  progressBox.append(spinner, progressText);

  const submitBtn = el('button', 'kinko-btn kinko-btn-primary kinko-btn-block', 'ロックを解除');
  submitBtn.type = 'submit';

  let busy = false;

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy) return;
    const pw = input.value;
    // 使った直後に空にする
    input.value = '';
    input.type = 'password';

    if (pw.length === 0) {
      errorBox.textContent = 'パスワードを入力してください。';
      errorBox.hidden = false;
      input.focus();
      return;
    }

    busy = true;
    errorBox.hidden = true;
    progressBox.hidden = false;
    input.disabled = true;
    submitBtn.disabled = true;

    try {
      await service.unlock(pw);
    } catch (err) {
      if (isStale()) return;
      errorBox.textContent = getErrorMessage(err, 'ロックの解除に失敗しました。');
      errorBox.hidden = false;
    } finally {
      if (!isStale()) {
        busy = false;
        progressBox.hidden = true;
        input.disabled = false;
        submitBtn.disabled = false;
        input.focus();
      }
    }
  });

  form.append(field, errorBox, progressBox, submitBtn);
  card.append(form);
  input.focus();
}

function createPasswordToggle(input: HTMLInputElement, host: KinkoHost): HTMLButtonElement {
  const btn = el('button', 'kinko-icon-btn kinko-pw-toggle');
  btn.type = 'button';
  btn.setAttribute('aria-label', 'パスワードを表示');
  btn.setAttribute('aria-pressed', 'false');
  host.setIcon(btn, 'eye');

  btn.addEventListener('click', () => {
    const showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    btn.setAttribute('aria-pressed', String(!showing));
    btn.setAttribute('aria-label', showing ? 'パスワードを表示' : 'パスワードを隠す');
    while (btn.firstChild) btn.removeChild(btn.firstChild);
    host.setIcon(btn, showing ? 'eye' : 'eye-off');
  });

  return btn;
}
