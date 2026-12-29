// 金庫の設定: 警告・パスワードの変更・全部の暗号化し直し・前の世代の片付け。
import type { Id, KinkoHost, KinkoService, Warning } from '../core/api.ts';
import { mountAudit } from './audit-card.ts';
import type { ModalController } from './modal.ts';
import { newPasswordFields, passwordField } from './password-fields.ts';
import { clearEl, detailBar, el, formatDateTime, getErrorMessage, icon, lockNote, textButton } from './types.ts';

export interface SettingsViewHandle {
  refreshWarnings(): void;
  updateProgress(label: string, done: number, total: number | null): void;
  destroy(): void;
}

const LABELS: Record<Warning['kind'], string> = {
  'vault-missing': '金庫が見当たらない',
  rollback: '前より古い',
  unreadable: '読めないファイル',
  'incomplete-epoch': '同期の途中',
  'newer-epoch': '新しい世代の鍵',
  'old-epoch-changes': '前の世代の変更',
  'old-epoch-blind': '確かめられない前の世代',
  'old-epoch-present': '前の世代が残っている',
  'unknown-epoch': '確かめられない世代',
  'two-passwords': 'パスワードが 2 つ',
  'damaged-key': '壊れた鍵ファイル',
  'not-remembered': 'この端末の記憶がいっぱい',
};

export function mountSettingsView(
  container: HTMLElement,
  service: KinkoService,
  host: KinkoHost,
  modal: ModalController,
  onClose: () => void,
  open: (id: Id) => void,
  getGeneration: () => number,
): SettingsViewHandle {
  clearEl(container);
  let destroyed = false;
  const startGen = getGeneration();
  const isStale = (): boolean => destroyed || getGeneration() !== startGen || service.phase() !== 'unlocked';

  const root = el('div', 'kinko-detail');
  const bar = detailBar(host, '金庫の設定', onClose);
  bar.status.textContent = lockNote(host);
  const body = el('div', 'kinko-sub');
  root.append(bar.root, body);
  container.append(root);

  const section = (title: string, text: string): HTMLElement => {
    const s = el('section', 'kinko-card');
    s.append(el('h3', 'kinko-card-title', title), el('p', 'kinko-card-text', text));
    body.append(s);
    return s;
  };
  const result = (): { root: HTMLElement; say(text: string, state?: 'ok' | 'bad'): void } => {
    const r = el('div', 'kinko-field-note');
    r.setAttribute('role', 'status');
    return { root: r, say: (text, state) => ((r.textContent = text), (r.dataset.state = state ?? '')) };
  };
  /** ボタンを押せなくして動かし、失敗したら欄に出す */
  async function act(button: HTMLButtonElement, out: ReturnType<typeof result>, wait: string, run: () => Promise<string>): Promise<void> {
    if (isStale() || button.disabled) return;
    button.disabled = true;
    out.say(wait);
    try {
      const done = await run();
      if (!isStale()) out.say(done, 'ok');
    } catch (e) {
      if (!isStale()) out.say(getErrorMessage(e), 'bad');
    } finally {
      if (!isStale()) button.disabled = false;
    }
  }

  // ---- 警告 ----

  const warnings = el('section', 'kinko-card');
  body.append(warnings);
  const warnOut = result();

  function renderWarnings(): void {
    if (isStale()) return;
    const list = service.warnings();
    warnings.replaceChildren(el('h3', 'kinko-card-title', list.length ? `警告（${list.length} 件）` : '警告'));
    if (!list.length) warnings.append(el('p', 'kinko-card-text', '警告はありません。'));
    for (const w of list) {
      const box = el('div', 'kinko-callout kinko-callout-warn');
      const texts = el('div');
      texts.append(el('div', 'kinko-callout-title', LABELS[w.kind]), el('div', '', w.message));
      box.append(icon(host, 'alert-triangle'), texts);
      const action = actions[w.kind];
      if (action) texts.append(textButton(action.label, () => void action.run()));
      warnings.append(box);
    }
    warnings.append(warnOut.root);
  }
  const actions: Partial<Record<Warning['kind'], { label: string; run(): Promise<void> }>> = {
    rollback: {
      label: '承知した（警告を消す）',
      async run() {
        const ok = await modal.confirm({
          title: '古い内容を承知する',
          message: '同期が終わっていて、心当たりがある時だけ進んでください。いまの内容を、この端末の新しい基準にします。',
          confirmLabel: '承知した',
        });
        if (!ok || isStale()) return;
        service.dismissRollback();
        renderWarnings();
      },
    },
    'newer-epoch': {
      label: '心当たりが無いので、この端末では無視する',
      async run() {
        const ok = await modal.confirm({
          title: '新しい世代の鍵を無視する',
          message: 'ほかの端末で「全部を暗号化し直す」を行っていない時だけ、進んでください。行っていた時に無視すると、変更が 2 つの世代に分かれます。',
          warning: '心当たりが無いのに鍵のファイルが増えている時は、同期先のフォルダーに、ほかの人が書き込める状態かもしれません。共有の設定を確かめてください。',
          confirmLabel: '無視する',
          danger: true,
        });
        if (!ok || isStale()) return;
        await service.ignoreNewer().catch((e: unknown) => warnOut.say(getErrorMessage(e), 'bad'));
        renderWarnings();
      },
    },
  };

  // ---- 中のパスワードの点検 ----

  mountAudit(section('パスワードの点検', '秘密の値の欄に書いたパスワードの、使い回しと弱い物を探します。値は画面に出しません。外部へも送りません。'), service, host, open, isStale);

  // ---- パスワードの変更 ----

  {
    const s = section('パスワードを変える', '鍵のファイルだけを、新しいパスワードで包み直します。すぐに終わります。古いパスワードと、前にコピーされた鍵のファイルの両方を知っている人は防げません。その時は、下の「全部を暗号化し直す」を使ってください。');
    const form = el('form', 'kinko-form');
    const now = passwordField(host, '現在のパスワード', 'current-password');
    const next = newPasswordFields(host);
    const go = el('button', 'kinko-btn mod-cta', 'パスワードを変える');
    go.type = 'submit';
    const out = result();
    const update = (): void => void (go.disabled = !now.input.value || !next.ready());
    now.input.addEventListener('input', update);
    next.onChange(update);
    update();
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (go.disabled) return;
      const [a, b] = [now.take(), next.take()];
      go.disabled = false;
      void act(go, out, '新しい鍵を作っています…', async () => {
        await service.changePassword(a, b);
        return 'パスワードを変えました。ほかの端末でも、次から新しいパスワードで開きます。';
      }).then(() => !isStale() && update());
    });
    form.append(now.root, next.root, go, out.root);
    s.append(form);
  }

  // ---- 全部の暗号化し直し ----

  const progress = el('div', 'kinko-progress');
  const progressText = el('div', 'kinko-field-note');
  const track = el('div', 'kinko-progress-track');
  const fill = el('div', 'kinko-progress-fill');
  track.append(fill);
  progress.append(progressText, track);
  progress.hidden = true;
  {
    const s = section('全部を暗号化し直す', 'パスワードや鍵が漏れたかもしれない時に使います。主鍵を作り直し、全項目を暗号化し直します。ごみ箱と版の履歴は、新しい世代へ引き継ぎません。');
    const form = el('form', 'kinko-form');
    const now = passwordField(host, '現在のパスワード', 'current-password');
    const next = newPasswordFields(host);
    const ack = el('label', 'kinko-check-row');
    const box = el('input');
    box.type = 'checkbox';
    ack.append(box, el('span', '', '全部の端末の同期が終わっていて、ごみ箱と履歴が引き継がれないことを承知しました'));
    const go = el('button', 'kinko-btn mod-warning', '全部を暗号化し直す');
    go.type = 'submit';
    const out = result();
    const update = (): void => void (go.disabled = !now.input.value || !next.ready() || !box.checked);
    now.input.addEventListener('input', update);
    box.addEventListener('change', update);
    next.onChange(update);
    update();
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (go.disabled) return;
      const [a, b] = [now.take(), next.take()];
      go.disabled = box.checked = false;
      progress.hidden = false;
      progressText.textContent = '新しい主鍵を作っています…';
      fill.style.width = '0';
      void act(go, out, '', async () => {
        try {
          await service.reencryptAll(a, b);
        } finally {
          progress.hidden = true;
        }
        return '終わりました。ほかの端末の同期が全部終わるまでは、前の世代を残しておいてください。';
      }).then(() => {
        if (isStale()) return;
        update();
        renderWarnings();
      });
    });
    form.append(now.root, next.root, ack, go, progress, out.root);
    s.append(form);
  }

  // ---- 前の世代 ----

  {
    const s = section('前の世代の片付け', '暗号化し直した後に、ほかの端末から前の世代へ届いた変更を取り込みます。漏れた鍵で作られた偽物かもしれないので、自動では取り込まず、今ある項目は置き換えません（分岐として並べます）。');
    const out = result();
    const row = el('div', 'kinko-btn-row');
    const take = textButton('届いた変更を見る', () =>
      act(take, out, '前の世代を確かめています…', async () => {
        const found = await service.oldChanges();
        if (!found.length) return '取り込んでいない変更はありません。';
        const lines = found.slice(0, 12).map((c) => `・${c.name}（${c.deleted ? '削除' : c.exists ? '変更' : '追加'}、${formatDateTime(c.modifiedAt)}）`);
        if (found.length > 12) lines.push(`・ほか ${found.length - 12} 件`);
        const ok = await modal.confirm({
          title: `${found.length} 件の変更を取り込む`,
          message: lines.join('\n'),
          warning: '自分で行った変更だけなら、取り込んでください。覚えの無い物があれば、取り込まないでください。',
          confirmLabel: '取り込む',
        });
        if (!ok) return '取り込みませんでした。';
        const n = await service.importOldEpoch();
        return `${n} 件を取り込みました。一覧の「分岐」から、内容を確かめて 1 つにしてください。`;
      }),
    );
    const drop = textButton('前の世代を消す', () =>
      act(drop, out, '', async () => {
        const told = service.warnings();
        const pending = told.find((w) => w.kind === 'old-epoch-changes')?.count ?? 0;
        const blind = told.find((w) => w.kind === 'old-epoch-blind')?.count ?? 0;
        const ok = await modal.confirm({
          title: pending ? '取り込んでいない変更ごと消す' : '前の世代を消す',
          message: pending
            ? `前の世代に、取り込んでいない変更が ${pending} 件あります。消すと、その変更は失われます。`
            : blind
              ? `前の世代のうち ${blind} 個は、取り込んでいない変更があるかを確かめられません。あれば、消すと失われます。`
              : '前の世代のファイルを全部消します。前の世代にだけあった、ごみ箱と版の履歴も無くなります。',
          warning: '新しいパスワードで開いていない端末があれば、先にその端末で開いてください。この操作は取り消せません。',
          confirmLabel: '消す',
          danger: true,
        });
        if (!ok) return '';
        await service.removeOldEpochs({ discard: pending + blind > 0 });
        return '前の世代を消しました。';
      }),
    );
    row.append(take, drop);
    s.append(row, out.root);
  }

  renderWarnings();

  return {
    refreshWarnings: renderWarnings,
    updateProgress(label, done, total) {
      if (isStale() || progress.hidden) return;
      progressText.textContent = total ? `${label}（${done} / ${total}）` : `${label}（${done} 件）`;
      fill.style.width = total ? `${Math.min(100, (done / total) * 100)}%` : '100%';
    },
    destroy() {
      destroyed = true;
      clearEl(container);
    },
  };
}
