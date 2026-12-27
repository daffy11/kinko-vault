import type { Id, ItemInfo, KinkoHost } from '../core/api.ts';
import { clearEl, el } from './types.ts';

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
  pickFolder(options: {
    title: string;
    folders: ItemInfo[];
    currentParentId: Id | null;
    excludeIds: Set<Id>;
  }): Promise<Id | null | undefined>;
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
      const closeBtn = el('button', 'kinko-icon-btn');
      closeBtn.type = 'button';
      closeBtn.setAttribute('aria-label', '閉じる');
      host.setIcon(closeBtn, 'x');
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
            const warn = el('div', 'kinko-alert kinko-alert-warn', options.warning);
            body.append(warn);
          }

          const cancelBtn = el('button', 'kinko-btn', options.cancelLabel ?? 'キャンセル');
          cancelBtn.type = 'button';
          cancelBtn.addEventListener('click', () => finish(false));

          const okBtn = el(
            'button',
            options.danger ? 'kinko-btn kinko-btn-danger' : 'kinko-btn kinko-btn-primary',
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

          const okBtn = el('button', 'kinko-btn kinko-btn-primary', options.confirmLabel);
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

    pickFolder(options) {
      // undefined = キャンセル, null = 最上位, string = 選択したフォルダー ID
      return openDialog<Id | null | undefined>(
        options.title,
        (body, footer, finish) => {
          let selected: Id | null = options.currentParentId;
          const list = el('div', 'kinko-folder-picker');
          list.setAttribute('role', 'listbox');
          list.setAttribute('aria-label', '移動先のフォルダー');

          // 階層順に整列
          const byParent = new Map<Id | null, ItemInfo[]>();
          for (const f of options.folders) {
            if (f.kind !== 'folder' || options.excludeIds.has(f.id)) continue;
            const pid = f.parentId;
            const arr = byParent.get(pid) ?? [];
            arr.push(f);
            byParent.set(pid, arr);
          }
          for (const arr of byParent.values()) {
            arr.sort((a, b) => a.name.localeCompare(b.name, 'ja'));
          }

          const buttons: Array<{ id: Id | null; btn: HTMLButtonElement }> = [];

          const addChoice = (id: Id | null, label: string, depth: number) => {
            const btn = el('button', 'kinko-folder-choice');
            btn.type = 'button';
            btn.setAttribute('role', 'option');
            btn.style.paddingLeft = `${12 + depth * 18}px`;
            const ico = el('span', 'kinko-ico');
            host.setIcon(ico, id === null ? 'home' : 'folder');
            const nameEl = el('span', 'kinko-truncate', label);
            btn.append(ico, nameEl);
            btn.addEventListener('click', () => {
              selected = id;
              refreshSelection();
            });
            list.append(btn);
            buttons.push({ id, btn });
          };

          addChoice(null, '最上位（ルート）', 0);

          const walk = (pid: Id | null, depth: number, visited: Set<Id>) => {
            const children = byParent.get(pid) ?? [];
            for (const c of children) {
              if (visited.has(c.id)) continue;
              visited.add(c.id);
              addChoice(c.id, c.name, depth);
              walk(c.id, depth + 1, visited);
            }
          };
          walk(null, 1, new Set());

          const refreshSelection = () => {
            for (const entry of buttons) {
              const isSel = entry.id === selected;
              entry.btn.classList.toggle('kinko-is-selected', isSel);
              entry.btn.setAttribute('aria-selected', String(isSel));
            }
          };
          refreshSelection();

          body.append(list);

          const cancelBtn = el('button', 'kinko-btn', 'キャンセル');
          cancelBtn.type = 'button';
          cancelBtn.addEventListener('click', () => finish(undefined));

          const okBtn = el('button', 'kinko-btn kinko-btn-primary', 'ここへ移動');
          okBtn.type = 'button';
          okBtn.addEventListener('click', () => finish(selected));

          footer.append(cancelBtn, okBtn);
          return okBtn;
        },
        undefined,
      );
    },

    closeAllSync,
  };
}
