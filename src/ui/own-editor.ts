// 自前の編集欄。Obsidian の編集部品が使えない版と、Markdown でない文字ファイルで使う。
import { defaultKeymap, history, historyKeymap, indentLess, indentMore, indentWithTab, redo, undo } from '@codemirror/commands';
import { markdown } from '@codemirror/lang-markdown';
import { bracketMatching, HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { closeSearchPanel, findNext, findPrevious, highlightSelectionMatches, openSearchPanel, search, searchKeymap } from '@codemirror/search';
import { EditorSelection, EditorState, type ChangeSpec } from '@codemirror/state';
import { drawSelection, EditorView, keymap, placeholder } from '@codemirror/view';
import { tags as t } from '@lezer/highlight';
import type { EditorOptions, KinkoHost, NoteEditor } from '../core/api.ts';
import { editorFind, findMarks } from './find-marks.ts';
import { putText, secretCards } from './secret-cards.ts';
import { el, forgetTyping, iconButton } from './types.ts';

const highlight = HighlightStyle.define([
  { tag: t.heading1, fontWeight: '700', fontSize: '1.35em' },
  { tag: t.heading2, fontWeight: '700', fontSize: '1.2em' },
  { tag: t.heading3, fontWeight: '700', fontSize: '1.1em' },
  { tag: t.heading, fontWeight: '700' },
  { tag: t.strong, fontWeight: '700' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
  { tag: [t.link, t.url], color: 'var(--link-color, var(--interactive-accent))' },
  { tag: t.monospace, fontFamily: 'var(--font-monospace)', color: 'var(--text-muted)' },
  { tag: t.quote, color: 'var(--text-muted)' },
  { tag: [t.processingInstruction, t.contentSeparator, t.comment], color: 'var(--text-faint)' },
]);

export function createOwnEditor(parent: HTMLElement, options: EditorOptions, host: KinkoHost): NoteEditor {
  let quiet = false;
  const files = (list: FileList | undefined): boolean => {
    if (!list?.length) return false;
    void options.importFiles([...list]).then((names) => {
      if (names.length) insert(names.map((n) => `![[${n}]]`).join('\n'));
    });
    return true;
  };
  const cards = options.markdown ? secretCards(options.secretCard, options.onTakeSecret) : null;
  const jump = (step: 1 | -1) => (): boolean => (options.onFind(step), true);
  const replace = (v: EditorView): boolean => (options.onReplace(), openSearchPanel(v));
  const box = el('div', 'kinko-own-editor');
  const view = new EditorView({
    parent: box,
    state: EditorState.create({
      doc: options.text,
      extensions: [
        history(),
        drawSelection(),
        bracketMatching(),
        highlightSelectionMatches(),
        search({ top: true }),
        syntaxHighlighting(highlight, { fallback: true }),
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({ autocapitalize: 'sentences', autocorrect: 'on', spellcheck: 'true', 'aria-label': '本文' }),
        placeholder('ここに書く'),
        cards ? [markdown(), cards.extension] : [],
        findMarks,
        keymap.of([
          { key: 'Mod-s', preventDefault: true, run: () => (options.onSave(), true) },
          { key: 'Mod-e', preventDefault: true, run: () => (options.onToggleMode(), true) },
          { key: 'Mod-b', preventDefault: true, run: () => (wrap('**'), true) },
          { key: 'Mod-i', preventDefault: true, run: () => (wrap('*'), true) },
          { key: 'Mod-f', preventDefault: true, run: () => (options.onFind(), true) },
          { key: 'F3', preventDefault: true, run: jump(1), shift: jump(-1) },
          { key: 'Mod-g', preventDefault: true, run: jump(1), shift: jump(-1) },
          // 置き換えは、編集部品の欄を使う
          { key: 'Mod-h', mac: 'Mod-Alt-f', preventDefault: true, run: replace },
          { key: 'F3', scope: 'search-panel', preventDefault: true, run: findNext, shift: findPrevious },
          indentWithTab,
          ...defaultKeymap,
          ...historyKeymap,
          ...searchKeymap.filter((k) => !['Mod-f', 'F3', 'Mod-g'].includes(k.key ?? '')),
        ]),
        EditorView.domEventHandlers({
          paste: (e) => files(e.clipboardData?.files) && (e.preventDefault(), true),
          drop: (e) => files(e.dataTransfer?.files) && (e.preventDefault(), true),
        }),
        EditorView.updateListener.of((u) => {
          if (!u.docChanged) return;
          if (!quiet) options.onChange();
          options.onText();
        }),
      ],
    }),
  });

  function insert(text: string): void {
    view.dispatch(view.state.replaceSelection(text), { scrollIntoView: true, userEvent: 'input' });
    view.focus();
  }
  /** 選んだ所を記号で囲む。もう囲まれていれば外す */
  function wrap(mark: string, close = mark): void {
    view.dispatch(
      view.state.changeByRange((r) => {
        const { doc } = view.state;
        const inside = doc.sliceString(r.from - mark.length, r.from) === mark && doc.sliceString(r.to, r.to + close.length) === close;
        if (inside)
          return {
            changes: [
              { from: r.from - mark.length, to: r.from },
              { from: r.to, to: r.to + close.length },
            ],
            range: EditorSelection.range(r.from - mark.length, r.to - mark.length),
          };
        return {
          changes: [
            { from: r.from, insert: mark },
            { from: r.to, insert: close },
          ],
          range: EditorSelection.range(r.from + mark.length, r.to + mark.length),
        };
      }),
      { userEvent: 'input' },
    );
    view.focus();
  }
  /** 選んだ行の頭を書き換える。change は、記号を除く前の行を受け取り、新しい行を返す */
  function lines(change: (line: string) => string): void {
    const { doc, selection } = view.state;
    const changes: ChangeSpec[] = [];
    const seen = new Set<number>();
    for (const r of selection.ranges)
      for (let n = doc.lineAt(r.from).number; n <= doc.lineAt(r.to).number; n++) {
        if (seen.has(n)) continue;
        seen.add(n);
        const line = doc.line(n);
        const next = change(line.text);
        const same = commonTail(line.text, next);
        if (next !== line.text) changes.push({ from: line.from, to: line.to - same, insert: next.slice(0, next.length - same) });
      }
    view.dispatch({ changes, userEvent: 'input' });
    view.focus();
  }
  const commonTail = (a: string, b: string): number => {
    let n = 0;
    while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
    return n;
  };
  /** 行頭の記号を付け外しする。other は、mark に置き換える別の記号 */
  const prefix = (mark: string, other: RegExp) => (): void =>
    lines((l) => {
      const [, indent, rest] = /^(\s*)(.*)$/.exec(l)!;
      if (!other.test(rest!) && rest!.startsWith(mark)) return indent! + rest!.slice(mark.length);
      return indent! + mark + rest!.replace(other, '');
    });

  const run: Record<string, () => void> = {
    undo: () => undo(view),
    redo: () => redo(view),
    // - [ ] と - [x] を行き来する。どちらでもなければ付ける
    check: () => lines((l) => (/^\s*[-*+] \[ \] /.test(l) ? l.replace('[ ]', '[x]') : /^\s*[-*+] \[[xX]\] /.test(l) ? l.replace(/\[[xX]\]/, '[ ]') : l.replace(/^(\s*)(?:[-*+] |\d+[.)] )?/, '$1- [ ] '))),
    list: prefix('- ', /^(?:[-*+] \[[ xX]\] |[*+] |\d+[.)] )/),
    heading: () => lines((l) => (l.startsWith('###### ') || /^#{3} /.test(l) ? l.replace(/^#+ /, '') : /^#+ /.test(l) ? `#${l}` : `# ${l}`)),
    quote: prefix('> ', /^(?!)/),
    bold: () => wrap('**'),
    code: () => wrap('`'),
    link: () => wrap('[[', ']]'),
    more: () => indentMore(view),
    less: () => indentLess(view),
    find: () => options.onFind(),
    replace: () => replace(view),
  };
  const insertSecret = (atEnd = false): void => {
    const { doc, selection } = view.state;
    const line = doc.lineAt(atEnd ? doc.length : selection.main.head);
    const head = line.text.trim() ? '\n' : '';
    const at = line.text.trim() ? line.to : line.from;
    const text = `${head}\`\`\`secret\nID: \nパスワード: \n\`\`\`\n`;
    view.dispatch({ changes: { from: at, to: line.text.trim() ? at : line.to, insert: text }, selection: { anchor: at + head.length + '```secret\nID: '.length }, scrollIntoView: true, userEvent: 'input' });
    view.focus();
  };

  const slot = el('div', 'kinko-head-slot');
  view.scrollDOM.prepend(slot);
  if (host.mobile) box.append(toolbar());
  parent.append(box);

  function toolbar(): HTMLElement {
    const bar = el('div', 'kinko-toolbar');
    // 押しても本文の焦点（キーボード）を失わない
    bar.addEventListener('pointerdown', (e) => e.preventDefault());
    bar.addEventListener('mousedown', (e) => e.preventDefault());
    const scroll = el('div', 'kinko-toolbar-scroll');
    const all: ([string, string, () => void] | null)[] = [
      ['undo-2', '元に戻す', run.undo!],
      ['redo-2', 'やり直す', run.redo!],
      null,
      ...(options.markdown
        ? ([
            ['check-square', 'チェックリスト', run.check!],
            ['list', '箇条書き', run.list!],
            ['heading', '見出し', run.heading!],
            ['key-round', '秘密の値の欄を入れる', () => insertSecret()],
            null,
            ['bold', '太字', run.bold!],
          ] as ([string, string, () => void] | null)[])
        : []),
      ['indent-increase', '字下げを増やす', run.more!],
      ['indent-decrease', '字下げを減らす', run.less!],
      ...(options.markdown
        ? ([
            ['link', 'リンク', run.link!],
            ['code', 'コード', run.code!],
            ['quote', '引用', run.quote!],
          ] as [string, string, () => void][])
        : []),
      ['search', 'ページ内を検索', run.find!],
      ['replace', '置き換える', run.replace!],
    ];
    for (const b of all) scroll.append(b ? iconButton(host, ...b) : el('span', 'kinko-toolbar-sep'));
    bar.append(scroll, iconButton(host, 'chevron-down', 'キーボードを閉じる', () => view.contentDOM.blur()));
    return bar;
  }

  return {
    slot,
    getText: () => view.state.doc.toString(),
    setText(text) {
      const { main } = view.state.selection;
      const { scrollTop } = view.scrollDOM;
      quiet = true;
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: text },
        selection: EditorSelection.range(Math.min(main.anchor, text.length), Math.min(main.head, text.length)),
      });
      quiet = false;
      view.scrollDOM.scrollTop = scrollTop;
    },
    focus: () => view.focus(),
    rest() {
      closeSearchPanel(view);
      view.contentDOM.blur();
    },
    reveal() {
      if (view.hasFocus) view.dispatch({ effects: EditorView.scrollIntoView(view.state.selection.main.head, { y: 'nearest', yMargin: 24 }) });
    },
    insertSecret,
    cursor: () => view.state.selection.main.head,
    put: (edit) => putText(view, edit),
    find: editorFind({ view: () => view, hidden: (at) => cards?.hidden(view.state, at) ?? false }),
    destroy() {
      view.setState(EditorState.create());
      view.destroy();
      forgetTyping(view);
      box.remove();
    },
  };
}
