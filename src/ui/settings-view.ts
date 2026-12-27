import type { KinkoHost, KinkoService, Warning } from '../core/api.ts';
import type { ModalController } from './modal.ts';
import { clearEl, el, evaluatePasswordStrength, getErrorMessage } from './types.ts';

export interface SettingsViewHandle {
  refreshWarnings(): void;
  updateProgress(label: string, done: number, total: number | null): void;
  destroy(): void;
}

const WARNING_KIND_LABELS: Record<Warning['kind'], string> = {
  rollback: 'ロールバック検知',
  unreadable: '読めないファイル',
  'incomplete-epoch': '世代の同期未完了',
  'newer-epoch': '新しい世代の鍵あり',
  'old-epoch-changes': '前の世代に未取り込み変更',
  'old-epoch-present': '前の世代が残存',
};

export function mountSettingsView(
  container: HTMLElement,
  service: KinkoService,
  host: KinkoHost,
  modal: ModalController,
  onClose: () => void,
  getGeneration: () => number,
): SettingsViewHandle {
  clearEl(container);
  let destroyed = false;
  const startGen = getGeneration();

  const root = el('div', 'kinko-subview');

  const header = el('div', 'kinko-detail-header');
  const titleBlock = el('div', 'kinko-detail-title-block');
  titleBlock.append(
    el('h2', 'kinko-detail-title', '金庫の設定と安全管理'),
    el('span', 'kinko-detail-meta', '警告の確認・パスワード変更・全再暗号化・前の世代の管理'),
  );
  const closeBtn = el('button', 'kinko-btn kinko-btn-sm', '閉じる');
  closeBtn.type = 'button';
  closeBtn.addEventListener('click', onClose);
  header.append(titleBlock, closeBtn);

  const body = el('div', 'kinko-subview-body kinko-settings-body');

  // 1. 警告の一覧セクション
  const warnSection = el('section', 'kinko-card');
  warnSection.append(el('h3', 'kinko-card-title', '警告の一覧'));
  const warnList = el('div', 'kinko-warn-list');
  warnSection.append(warnList);

  // 2. パスワード変更セクション
  const pwSection = el('section', 'kinko-card');
  pwSection.append(
    el('h3', 'kinko-card-title', 'パスワードの変更'),
    el(
      'p',
      'kinko-field-note',
      '主鍵はそのままで、鍵ファイルだけを新しいパスワードで包み直します。普段のパスワード変更にはこちらを使います。',
    ),
  );
  const pwForm = buildPasswordChangeForm(service, host, () => isStale());
  pwSection.append(pwForm);

  // 3. 全再暗号化（漏えい時）セクション
  const reencSection = el('section', 'kinko-card');
  reencSection.append(
    el('h3', 'kinko-card-title', '全再暗号化（漏えい時の主鍵作り直し）'),
    el(
      'div',
      'kinko-alert kinko-alert-warn',
      'パスワードや鍵ファイルが漏えいした疑いがあるときに使う操作です。新しい世代の主鍵を作り、金庫内の全項目を暗号化し直します。項目数が多い場合は時間がかかります。',
    ),
  );

  const progressWrap = el('div', 'kinko-progress-box');
  progressWrap.hidden = true;
  const progressLabelEl = el('div', 'kinko-progress-label', '準備中…');
  const progressTrack = el('div', 'kinko-progress-track');
  const progressBar = el('div', 'kinko-progress-bar');
  progressTrack.append(progressBar);
  const progressCountEl = el('div', 'kinko-progress-count', '');
  progressWrap.append(progressLabelEl, progressTrack, progressCountEl);

  const postReencGuide = el('div', 'kinko-alert kinko-alert-ok');
  postReencGuide.hidden = true;
  postReencGuide.textContent =
    '全再暗号化が完了しました。他の端末の同期がすべて終わるまでは前の世代を残し、前の世代に後から届いた変更があれば下の「前の世代を取り込む」で確認してください。全端末の切り替えが終わったら「前の世代を削除」で整理できます。';

  const reencForm = buildReencryptForm(
    service,
    host,
    () => isStale(),
    (active) => {
      progressWrap.hidden = !active;
      if (active) {
        progressLabelEl.textContent = '新しい主鍵を準備しています…';
        progressBar.style.width = '0%';
        progressCountEl.textContent = '';
      }
    },
    () => {
      postReencGuide.hidden = false;
      renderWarnings();
    },
  );
  reencSection.append(reencForm, progressWrap, postReencGuide);

  // 4. 前の世代の取り込みと削除セクション
  const epochSection = el('section', 'kinko-card');
  epochSection.append(
    el('h3', 'kinko-card-title', '前の世代の扱い'),
    el(
      'p',
      'kinko-field-note',
      '全再暗号化のあと、まだ旧世代へ同期していた他端末の変更を取り込むか、すべての同期完了後に不要な前の世代を削除します。鍵漏えい後に作られた偽の版が紛れ込まないよう、自動で取り込まれません。',
    ),
  );
  const epochActions = el('div', 'kinko-btn-row');
  const importOldBtn = el('button', 'kinko-btn', '前の世代を取り込む');
  importOldBtn.type = 'button';
  const removeOldBtn = el('button', 'kinko-btn kinko-btn-danger', '前の世代を削除');
  removeOldBtn.type = 'button';
  const epochStatus = el('div', 'kinko-field-note', '実行結果がここに表示されます。');

  importOldBtn.addEventListener('click', async () => {
    if (isStale()) return;
    importOldBtn.disabled = true;
    epochStatus.textContent = '前の世代を確認しています…';
    try {
      const count = await service.importOldEpoch();
      if (isStale()) return;
      const msg =
        count > 0
          ? `前の世代から ${count} 件の版を取り込みました。分岐が生じた項目は一覧から確認してください。`
          : '前の世代に未取り込みの版はありませんでした。';
      epochStatus.textContent = msg;
      host.notice(msg);
      renderWarnings();
    } catch (err) {
      if (isStale()) return;
      const msg = getErrorMessage(err, '前の世代の取り込みに失敗しました。');
      epochStatus.textContent = msg;
      host.notice(msg);
    } finally {
      if (!isStale()) importOldBtn.disabled = false;
    }
  });

  removeOldBtn.addEventListener('click', async () => {
    if (isStale()) return;
    const ok = await modal.confirm({
      title: '前の世代を削除',
      message: '前の世代の暗号化ファイルをすべて削除します。よろしいですか？',
      warning:
        'まだ新しい世代へ切り替わっていない端末がある場合は、先にすべての端末を同期してから削除してください。この操作は取り消せません。',
      confirmLabel: '前の世代を削除する',
      danger: true,
    });
    if (!ok || isStale()) return;
    removeOldBtn.disabled = true;
    epochStatus.textContent = '前の世代を削除しています…';
    try {
      await service.removeOldEpochs();
      if (isStale()) return;
      epochStatus.textContent = '前の世代を削除しました。';
      host.notice('前の世代を削除しました。');
      renderWarnings();
    } catch (err) {
      if (isStale()) return;
      const msg = getErrorMessage(err, '前の世代の削除に失敗しました。');
      epochStatus.textContent = msg;
      host.notice(msg);
    } finally {
      if (!isStale()) removeOldBtn.disabled = false;
    }
  });

  epochActions.append(importOldBtn, removeOldBtn);
  epochSection.append(epochActions, epochStatus);

  body.append(warnSection, pwSection, reencSection, epochSection);
  root.append(header, body);
  container.append(root);

  function isStale(): boolean {
    return destroyed || getGeneration() !== startGen || service.phase() !== 'unlocked';
  }

  function renderWarnings(): void {
    if (isStale()) return;
    clearEl(warnList);
    const list = service.warnings();
    if (list.length === 0) {
      warnList.append(el('div', 'kinko-empty-inline', '現在、警告はありません。'));
      return;
    }

    for (const w of list) {
      const item = el('div', 'kinko-warn-item');
      const head = el('div', 'kinko-warn-item-head');
      const kindLabel = WARNING_KIND_LABELS[w.kind] ?? w.kind;
      head.append(el('span', 'kinko-badge kinko-badge-warn', kindLabel));
      if (w.count > 0) {
        head.append(el('span', 'kinko-badge kinko-badge-muted', `${w.count} 件`));
      }
      const msg = el('p', 'kinko-warn-msg', w.message);
      item.append(head, msg);

      if (w.kind === 'rollback') {
        const dismissBtn = el('button', 'kinko-btn kinko-btn-sm', '承知した（この警告を消す）');
        dismissBtn.type = 'button';
        dismissBtn.addEventListener('click', () => {
          if (isStale()) return;
          try {
            service.dismissRollback();
            host.notice('ロールバックの警告を消しました。');
            renderWarnings();
          } catch (err) {
            host.notice(getErrorMessage(err, '警告を消せませんでした。'));
          }
        });
        item.append(dismissBtn);
      }

      warnList.append(item);
    }
  }

  renderWarnings();

  return {
    refreshWarnings: renderWarnings,
    updateProgress(label: string, done: number, total: number | null) {
      if (isStale()) return;
      progressWrap.hidden = false;
      progressLabelEl.textContent = label;
      if (total !== null && total > 0) {
        const pct = Math.min(100, Math.max(0, Math.round((done / total) * 100)));
        progressBar.style.width = `${pct}%`;
        progressCountEl.textContent = `${done} / ${total} (${pct}%)`;
      } else {
        progressBar.style.width = '100%';
        progressCountEl.textContent = `${done} 件処理済み`;
      }
    },
    destroy() {
      destroyed = true;
      clearEl(container);
    },
  };
}

function buildPasswordChangeForm(
  service: KinkoService,
  host: KinkoHost,
  isStale: () => boolean,
): HTMLFormElement {
  const form = el('form', 'kinko-form');

  const curInput = makePwField(form, '現在のパスワード', 'current-password');
  const nextInput = makePwField(form, '新しいパスワード', 'new-password');
  const nextStrength = el(
    'div',
    'kinko-field-note',
    '12 文字以上が必要です。無作為に選んだ単語を 6 つ以上並べてください。',
  );
  form.append(nextStrength);
  const confirmInput = makePwField(form, '新しいパスワード（再入力）', 'new-password');

  const msgBox = el('div', 'kinko-alert');
  msgBox.hidden = true;

  const submitBtn = el('button', 'kinko-btn kinko-btn-primary', 'パスワードを変更する');
  submitBtn.type = 'submit';
  form.append(msgBox, submitBtn);

  nextInput.addEventListener('input', () => {
    const st = evaluatePasswordStrength(nextInput.value);
    nextStrength.textContent = `${st.label}（${st.length} 文字）— ${st.hint}`;
  });

  let busy = false;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy || isStale()) return;
    const cur = curInput.value;
    const next = nextInput.value;
    const conf = confirmInput.value;
    // 使った直後に空にする
    curInput.value = '';
    nextInput.value = '';
    confirmInput.value = '';

    if (!cur || !next) {
      msgBox.className = 'kinko-alert kinko-alert-error';
      msgBox.textContent = '現在と新しいパスワードを両方入力してください。';
      msgBox.hidden = false;
      return;
    }
    if (next !== conf) {
      msgBox.className = 'kinko-alert kinko-alert-error';
      msgBox.textContent = '新しいパスワードが一致していません。';
      msgBox.hidden = false;
      return;
    }

    busy = true;
    submitBtn.disabled = true;
    msgBox.className = 'kinko-alert kinko-alert-info';
    msgBox.textContent = '新しい鍵ファイルを作成しています…（数秒かかることがあります）';
    msgBox.hidden = false;

    try {
      await service.changePassword(cur, next);
      if (isStale()) return;
      msgBox.className = 'kinko-alert kinko-alert-ok';
      msgBox.textContent = 'パスワードを変更しました。';
      host.notice('パスワードを変更しました。');
    } catch (err) {
      if (isStale()) return;
      msgBox.className = 'kinko-alert kinko-alert-error';
      msgBox.textContent = getErrorMessage(err, 'パスワード変更に失敗しました。');
    } finally {
      if (!isStale()) {
        busy = false;
        submitBtn.disabled = false;
      }
    }
  });

  return form;
}

function buildReencryptForm(
  service: KinkoService,
  host: KinkoHost,
  isStale: () => boolean,
  onBusyChange: (active: boolean) => void,
  onCompleted: () => void,
): HTMLFormElement {
  const form = el('form', 'kinko-form');

  const curInput = makePwField(form, '現在のパスワード', 'current-password');
  const nextInput = makePwField(form, '新しいパスワード（新世代用）', 'new-password');
  const confirmInput = makePwField(form, '新しいパスワード（再入力）', 'new-password');

  const ackRow = el('label', 'kinko-check-row');
  const ackBox = el('input', 'kinko-checkbox');
  ackBox.type = 'checkbox';
  ackRow.append(
    ackBox,
    el('span', 'kinko-check-text', '主鍵を作り直し、全項目を新しい世代として暗号化し直すことを理解しました。'),
  );

  const msgBox = el('div', 'kinko-alert');
  msgBox.hidden = true;

  const submitBtn = el('button', 'kinko-btn kinko-btn-danger', '全再暗号化を実行する');
  submitBtn.type = 'submit';
  submitBtn.disabled = true;

  const updateBtn = () => {
    submitBtn.disabled = !ackBox.checked;
  };
  ackBox.addEventListener('change', updateBtn);

  form.append(ackRow, msgBox, submitBtn);

  let busy = false;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy || isStale()) return;
    const cur = curInput.value;
    const next = nextInput.value;
    const conf = confirmInput.value;
    // 使った直後に空にする
    curInput.value = '';
    nextInput.value = '';
    confirmInput.value = '';

    if (!cur || !next) {
      msgBox.className = 'kinko-alert kinko-alert-error';
      msgBox.textContent = '現在と新しいパスワードを両方入力してください。';
      msgBox.hidden = false;
      return;
    }
    if (next !== conf) {
      msgBox.className = 'kinko-alert kinko-alert-error';
      msgBox.textContent = '新しいパスワードが一致していません。';
      msgBox.hidden = false;
      return;
    }

    busy = true;
    submitBtn.disabled = true;
    msgBox.hidden = true;
    onBusyChange(true);

    try {
      await service.reencryptAll(cur, next);
      if (isStale()) return;
      onBusyChange(false);
      ackBox.checked = false;
      host.notice('全再暗号化が完了しました。');
      onCompleted();
    } catch (err) {
      if (isStale()) return;
      onBusyChange(false);
      msgBox.className = 'kinko-alert kinko-alert-error';
      msgBox.textContent = getErrorMessage(err, '全再暗号化に失敗しました。');
      msgBox.hidden = false;
    } finally {
      if (!isStale()) {
        busy = false;
        updateBtn();
      }
    }
  });

  return form;
}

function makePwField(
  form: HTMLFormElement,
  labelText: string,
  autocomplete: 'current-password' | 'new-password',
): HTMLInputElement {
  const wrap = el('label', 'kinko-field');
  wrap.append(el('span', 'kinko-field-label', labelText));
  const input = el('input', 'kinko-input');
  input.type = 'password';
  input.autocomplete = autocomplete;
  wrap.append(input);
  form.append(wrap);
  return input;
}
