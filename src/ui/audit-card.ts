// パスワードの点検。使い回しと弱い物の、ノートの名前と項目名だけを並べる。値は出さない。
import type { Id, ItemInfo, KinkoHost, KinkoService } from '../core/api.ts';
import { auditPasswords, type Finding } from '../core/secrets.ts';
import { displayName, el, icon, isMarkdownItem } from './types.ts';

/** 点検の対象にする、いちばん大きいノート */
const MAX = 2_000_000;

export function mountAudit(box: HTMLElement, service: KinkoService, host: KinkoHost, open: (id: Id) => void, isStale: () => boolean): void {
  const go = el('button', 'kinko-btn');
  go.type = 'button';
  go.append(icon(host, 'shield-check'), '点検する');
  const out = el('div', 'kinko-field-note', 'ボタンを押すと、金庫の中を調べます。');
  out.setAttribute('role', 'status');
  const list = el('div', 'kinko-audit');
  const say = (text: string, state = ''): void => {
    out.textContent = text;
    out.dataset.state = state;
  };
  const row = (f: Finding<ItemInfo>, why = ''): HTMLElement => {
    const b = el('button', 'kinko-audit-row');
    b.type = 'button';
    const texts = el('span', 'kinko-audit-text');
    texts.append(el('span', 'kinko-audit-name', displayName(f.note)), el('span', 'kinko-audit-label', why ? `${f.label}・${why}` : f.label));
    b.append(icon(host, 'file-text'), texts, icon(host, 'chevron-right'));
    b.addEventListener('click', () => open(f.note.id));
    return b;
  };
  const group = (title: string, tone: string, ...parts: HTMLElement[]): HTMLElement => {
    const g = el('div', 'kinko-audit-group');
    g.append(el('span', `kinko-badge ${tone}`, title), ...parts);
    return g;
  };

  go.addEventListener('click', async () => {
    if (go.disabled || isStale()) return;
    go.disabled = true;
    list.replaceChildren();
    const notes = service.items().filter((i) => i.kind === 'file' && isMarkdownItem(i));
    const texts: { note: ItemInfo; text: string }[] = [];
    let missed = 0;
    for (const [n, note] of notes.entries()) {
      if (n % 20 === 0) say(`調べています…（${n} / ${notes.length}）`);
      const text = note.size > MAX ? null : await service.readText(note.id).catch(() => null);
      if (isStale()) return;
      if (text === null) missed++;
      else if (/secret/i.test(text)) texts.push({ note, text });
    }
    const { checked, reused, weak } = auditPasswords(texts);
    texts.length = 0;
    const rest = missed ? `（${missed} 件は読めず、調べていません）` : '';
    const count = reused.reduce((n, g) => n + g.length, 0);
    if (!checked) say(`秘密の値の欄に「パスワード: 値」と書いた物が、見つかりませんでした。${rest}`);
    else if (!count && !weak.length) say(`${checked} 個を調べ、問題は見つかりませんでした。${rest}`, 'ok');
    else say(`${checked} 個のうち、使い回し ${count} 個・弱い ${weak.length} 個${rest}`);
    if (count)
      list.append(
        group(
          `使い回し（${count} 個）`,
          'kinko-badge-err',
          ...reused.map((same) => {
            const g = el('div', 'kinko-audit-same');
            g.append(...same.map((f) => row(f)));
            return g;
          }),
        ),
      );
    if (weak.length) list.append(group(`弱い（${weak.length} 個）`, 'kinko-badge-warn', ...weak.map((f) => row(f, f.why))));
    go.disabled = false;
  });
  box.append(go, out, list);
}
