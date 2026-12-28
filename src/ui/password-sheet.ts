// ほかのサービスで使うパスワードを作る窓。
import type { KinkoHost } from '../core/api.ts';
import { makePassword, passwordBits, type PasswordKind } from '../core/password.ts';
import { clearEl, el, getErrorMessage, icon, iconButton, textButton } from './types.ts';

const KINDS: [PasswordKind, string][] = [
  ['symbols', '英数字と記号'],
  ['alnum', '英数字だけ'],
  ['spoken', '読み上げやすい'],
  ['digits', '数字だけ'],
];
/** 強さの目安。総当たりにかかる手間（ビット）で分ける */
const LEVELS: [number, string][] = [
  [100, 'とても強い'],
  [75, '強い'],
  [50, 'ふつう'],
  [0, '弱い'],
];
/** 前に選んだ形。Obsidian を閉じるまで覚える */
const last: { kind: PasswordKind; length: number } = { kind: 'symbols', length: 20 };

/** insert は、作った物をノートの欄に入れる */
export function openPasswordSheet(host: KinkoHost, insert: (value: string) => void): void {
  let value = '';
  let turn = 0;
  const sheet = host.sheet({
    title: 'パスワードを作る',
    onClose() {
      value = '';
      turn++;
      clearEl(sheet.body);
    },
  });
  const body = el('div', 'kinko-modal-body kinko-maker');
  const footer = el('div', 'kinko-modal-footer kinko-maker-footer');

  const made = el('div', 'kinko-maker-made');
  const text = el('code', 'kinko-maker-value');
  made.append(text, iconButton(host, 'refresh-cw', '作り直す', () => make()));

  const strength = el('div', 'kinko-maker-strength');
  const bars = el('div', 'kinko-maker-bars');
  for (let i = 0; i < 4; i++) bars.append(el('span'));
  const level = el('span', 'kinko-maker-level');
  // 画面の読み上げは、強さだけを自動で伝える。パスワードを勝手に声に出さない
  level.setAttribute('role', 'status');
  strength.append(bars, level);

  const kinds = el('div', 'kinko-maker-kinds');
  kinds.setAttribute('role', 'radiogroup');
  kinds.setAttribute('aria-label', '種類');
  const choices = KINDS.map(([kind, label]) => {
    const b = textButton(label, () => {
      last.kind = kind;
      make();
    });
    b.setAttribute('role', 'radio');
    kinds.append(b);
    return [kind, b] as const;
  });

  const sizeRow = el('div', 'kinko-maker-size');
  const size = el('span', 'kinko-maker-count');
  sizeRow.append(el('span', 'kinko-field-label', '長さ'), size);
  const range = el('input', 'kinko-maker-range');
  range.type = 'range';
  range.min = '8';
  range.max = '64';
  range.value = String(last.length);
  range.setAttribute('aria-label', '長さ');
  range.addEventListener('input', () => {
    last.length = Number(range.value);
    make();
  });

  const copy = el('button', 'kinko-btn');
  copy.type = 'button';
  const paint = (done: boolean): void => copy.replaceChildren(icon(host, done ? 'check' : 'copy'), done ? 'コピー済み' : 'コピー');
  copy.addEventListener('click', async () => {
    const mine = ++turn;
    try {
      const { seconds } = await host.copySecret(value);
      if (mine !== turn) return;
      paint(true);
      host.notice(`コピーしました。ノートには、まだ入れていません。${seconds ? `${seconds} 秒後に消します。` : '自動では消えません。'}`);
    } catch (e) {
      if (mine === turn) host.notice(getErrorMessage(e, 'コピーできませんでした。'));
    }
  });
  const put = el('button', 'kinko-btn mod-cta');
  put.type = 'button';
  put.append(icon(host, 'key-round'), '欄に入れる');
  put.addEventListener('click', () => {
    const now = value;
    sheet.close();
    insert(now);
  });

  function make(): void {
    turn++;
    value = makePassword(last.kind, last.length);
    text.textContent = value;
    const bits = passwordBits(last.kind, last.length);
    const at = LEVELS.findIndex(([from]) => bits >= from);
    level.textContent = LEVELS[at]![1];
    strength.dataset.level = String(4 - at);
    size.textContent = `${last.length} 文字`;
    for (const [kind, b] of choices) b.setAttribute('aria-checked', String(kind === last.kind));
    paint(false);
  }
  footer.append(copy, put);
  body.append(made, strength, el('div', 'kinko-field-label', '種類'), kinds, sizeRow, range);
  sheet.body.append(body, footer);
  make();
  put.focus();
}
