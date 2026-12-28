import type { KinkoHost } from '../core/api.ts';
import { clearEl, el, iconButton } from './types.ts';

export interface ModalController {
  confirm(options: {
    title: string;
    message: string;
    warning?: string;
    confirmLabel: string;
    cancelLabel?: string;
    danger?: boolean;
  }): Promise<boolean>;
  prompt(options: {
    title: string;
    label: string;
    initialValue?: string;
    placeholder?: string;
    confirmLabel: string;
    validate?: (val: string) => string | null;
  }): Promise<string | null>;
  closeAllSync(): void;
}

export function createModalController(overlayHost: HTMLElement, host: KinkoHost): ModalController {
  let activeCleanup: (() => void) | null = null;

  function closeAllSync(): void {
    if (activeCleanup) {
      const fn = activeCleanup;
      activeCleanup = null;
      fn();
    }
    clearEl(overlayHost);
    overlayHost.hidden = true;
  }

  function openDialog<T>(
    title: string,
    buildBody: (
      body: HTMLElement,
      footer: HTMLElement,
      finish: (value: T) => void,
    ) => HTMLElement | null,
    cancelValue: T,
  ): Promise<T> {
    closeAllSync();
    return new Promise<T>((resolve) => {
      let settled = false;
      const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;

      const backdrop = el('div', 'kinko-modal-backdrop');
      const dialog = el('div', 'kinko-modal');
      dialog.setAttribute('role', 'dialog');
      dialog.setAttribute('aria-modal', 'true');
      dialog.setAttribute('aria-label', title);

      const header = el('div', 'kinko-modal-header');
      const titleEl = el('h3', 'kinko-modal-title', title);
      const closeBtn = iconButton(host, 'x', '閉じる');
      header.append(titleEl, closeBtn);

      const body = el('div', 'kinko-modal-body');
      const footer = el('div', 'kinko-modal-footer');

      dialog.append(header, body, footer);
      backdrop.append(dialog);
      overlayHost.hidden = false;
      overlayHost.append(backdrop);

      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          finish(cancelValue);
        }
      };

      const finish = (value: T) => {
        if (settled) return;
        settled = true;
        document.removeEventListener('keydown', onKeyDown, true);
        activeCleanup = null;
        clearEl(overlayHost);
        overlayHost.hidden = true;
        if (prevFocus && prevFocus.isConnected) {
          prevFocus.focus();
        }
        resolve(value);
      };

      activeCleanup = () => {
        if (settled) return;
        settled = true;
        document.removeEventListener('keydown', onKeyDown, true);
        resolve(cancelValue);
      };

      closeBtn.addEventListener('click', () => finish(cancelValue));
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) {
          finish(cancelValue);
        }
      });
      document.addEventListener('keydown', onKeyDown, true);

      const focusTarget = buildBody(body, footer, finish);
      if (focusTarget) {
        focusTarget.focus();
      } else {
        closeBtn.focus();
      }
    });
  }

  return {
    confirm(options) {
      return openDialog<boolean>(
        options.title,
        (body, footer, finish) => {
          const msg = el('p', 'kinko-modal-text', options.message);
          body.append(msg);
          if (options.warning) {
            const warn = el('div', 'kinko-callout kinko-callout-warn', options.warning);
            body.append(warn);
          }

          const cancelBtn = el('button', 'kinko-btn', options.cancelLabel ?? 'キャンセル');
          cancelBtn.type = 'button';
          cancelBtn.addEventListener('click', () => finish(false));

          const okBtn = el(
            'button',
            options.danger ? 'kinko-btn mod-warning' : 'kinko-btn mod-cta',
            options.confirmLabel,
          );
          okBtn.type = 'button';
          okBtn.addEventListener('click', () => finish(true));

          footer.append(cancelBtn, okBtn);
          return options.danger ? cancelBtn : okBtn;
        },
        false,
      );
    },

    prompt(options) {
      return openDialog<string | null>(
        options.title,
        (body, footer, finish) => {
          const form = el('form', 'kinko-form');
          const field = el('label', 'kinko-field');
          const lbl = el('span', 'kinko-field-label', options.label);
          const input = el('input', 'kinko-input');
          input.type = 'text';
          input.value = options.initialValue ?? '';
          if (options.placeholder) {
            input.placeholder = options.placeholder;
          }
          const errEl = el('div', 'kinko-field-error');
          errEl.hidden = true;
          field.append(lbl, input, errEl);
          form.append(field);
          body.append(form);

          const cancelBtn = el('button', 'kinko-btn', 'キャンセル');
          cancelBtn.type = 'button';
          cancelBtn.addEventListener('click', () => finish(null));

          const okBtn = el('button', 'kinko-btn mod-cta', options.confirmLabel);
          okBtn.type = 'button';

          const submit = () => {
            const val = input.value.trim();
            const err = options.validate ? options.validate(val) : val.length === 0 ? '入力してください。' : null;
            if (err) {
              errEl.textContent = err;
              errEl.hidden = false;
              input.focus();
              return;
            }
            finish(val);
          };

          okBtn.addEventListener('click', submit);
          form.addEventListener('submit', (e) => {
            e.preventDefault();
            submit();
          });

          footer.append(cancelBtn, okBtn);
          input.select();
          return input;
        },
        null,
      );
    },

    closeAllSync,
  };
}
