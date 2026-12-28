// 確認と、名前の入力。入れ物の窓は host（Obsidian の Modal）が出す。
import type { KinkoHost } from '../core/api.ts';
import { clearEl, el, textButton } from './types.ts';

export interface ModalController {
  confirm(options: { title: string; message: string; warning?: string; confirmLabel: string; danger?: boolean }): Promise<boolean>;
  prompt(options: { title: string; label: string; initialValue?: string; note?: string; confirmLabel: string }): Promise<string | null>;
}

export function createModalController(host: KinkoHost): ModalController {
  function openDialog<T>(title: string, cancelValue: T, build: (body: HTMLElement, footer: HTMLElement, finish: (value: T) => void) => HTMLElement): Promise<T> {
    return new Promise<T>((resolve) => {
      let value = cancelValue;
      const sheet = host.sheet({
        title,
        onClose() {
          clearEl(sheet.body);
          resolve(value);
        },
      });
      const body = el('div', 'kinko-modal-body');
      const footer = el('div', 'kinko-modal-footer');
      sheet.body.append(body, footer);
      build(body, footer, (v) => {
        value = v;
        sheet.close();
      }).focus();
    });
  }

  return {
    confirm: (options) =>
      openDialog(options.title, false, (body, footer, finish) => {
        body.append(el('p', 'kinko-modal-text', options.message));
        if (options.warning) body.append(el('div', 'kinko-callout kinko-callout-warn', options.warning));
        const cancel = textButton('キャンセル', () => finish(false));
        const ok = textButton(options.confirmLabel, () => finish(true), options.danger ? 'mod-warning' : 'mod-cta');
        footer.append(cancel, ok);
        return options.danger ? cancel : ok;
      }),

    prompt: (options) =>
      openDialog<string | null>(options.title, null, (body, footer, finish) => {
        const form = el('form', 'kinko-form');
        const field = el('label', 'kinko-field');
        const input = el('input', 'kinko-input');
        input.type = 'text';
        input.value = options.initialValue ?? '';
        input.enterKeyHint = 'done';
        const error = el('div', 'kinko-field-error');
        error.hidden = true;
        field.append(el('span', 'kinko-field-label', options.label), input, error);
        form.append(field);
        if (options.note) form.append(el('div', 'kinko-callout kinko-callout-warn', options.note));
        body.append(form);
        const submit = (): void => {
          const value = input.value.trim();
          if (value) return finish(value);
          error.textContent = '入力してください。';
          error.hidden = false;
          input.focus();
        };
        form.addEventListener('submit', (e) => {
          e.preventDefault();
          submit();
        });
        footer.append(textButton('キャンセル', () => finish(null)), textButton(options.confirmLabel, submit, 'mod-cta'));
        input.select();
        return input;
      }),
  };
}
