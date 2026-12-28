// パスワードの入力欄。解除・作成・変更で共通。
import type { KinkoHost } from '../core/api.ts';
import { suggestPassword, weakness } from '../core/password.ts';
import { el, iconButton, setIconButton, textButton } from './types.ts';

let serial = 0;

export function passwordField(host: KinkoHost, label: string, autocomplete: 'current-password' | 'new-password'): { root: HTMLElement; input: HTMLInputElement; take(): string; show(on: boolean): void } {
  const root = el('div', 'kinko-field');
  const name = el('label', 'kinko-label', label);
  const box = el('div', 'kinko-pw');
  const input = el('input', 'kinko-pw-input');
  input.type = 'password';
  input.id = name.htmlFor = `kinko-pw-${++serial}`;
  input.autocomplete = autocomplete;
  input.setAttribute('autocapitalize', 'off');
  input.setAttribute('autocorrect', 'off');
  input.spellcheck = false;
  const show = (on: boolean): void => {
    input.type = on ? 'text' : 'password';
    eye.setAttribute('aria-pressed', String(on));
    setIconButton(host, eye, on ? 'eye-off' : 'eye', on ? 'パスワードを隠す' : 'パスワードを表示');
  };
  const eye = iconButton(host, 'eye', 'パスワードを表示', () => show(input.type === 'password'));
  box.append(input, eye);
  root.append(name, box);
  return {
    root,
    input,
    show,
    /** 値を取り出し、欄は空にする */
    take() {
      const v = input.value;
      input.value = '';
      show(false);
      return v;
    },
  };
}

export interface NewPassword {
  root: HTMLElement;
  /** 使える物が、同じ内容で 2 回入っているか */
  ready(): boolean;
  take(): string;
  onChange(fn: () => void): void;
  first: HTMLInputElement;
}
/** 新しいパスワードを 2 回入れる欄と、おすすめを作るボタン */
export function newPasswordFields(host: KinkoHost): NewPassword {
  const root = el('div', 'kinko-new-pw');
  const a = passwordField(host, '新しいパスワード', 'new-password');
  const b = passwordField(host, '新しいパスワード（もう一度）', 'new-password');
  const note = el('div', 'kinko-field-note');
  note.setAttribute('role', 'status');
  let changed = (): void => undefined;
  const problem = (): string => {
    const v = a.input.value;
    if (!v) return '12 文字以上。無作為に選んだ単語を 6 つ以上並べるか、下のボタンで作れます。';
    const weak = weakness(v);
    if (weak) return weak;
    if (!b.input.value) return [...v].length < 20 ? '使えます。20 文字以上あると、もっと安心です。' : '十分な長さです。もう一度入れてください。';
    return b.input.value === v ? '' : '2 つが一致していません。';
  };
  const update = (): void => {
    const text = problem();
    note.textContent = text || '2 つが一致しました。';
    note.dataset.state = !text ? 'ok' : a.input.value && (weakness(a.input.value) || b.input.value) ? 'bad' : '';
    changed();
  };
  const suggest = textButton('おすすめを作る', () => {
    a.input.value = b.input.value = suggestPassword();
    a.show(true);
    update();
    note.textContent = '紙に書くか、パスワード管理アプリに控えてください。次の画面では見られません。';
  });
  for (const f of [a, b]) f.input.addEventListener('input', update);
  root.append(a.root, b.root, note, suggest);
  update();
  return {
    root,
    first: a.input,
    ready: () => !!a.input.value && !problem(),
    take() {
      const v = a.take();
      b.take();
      update();
      return v;
    },
    onChange: (fn) => (changed = fn),
  };
}
