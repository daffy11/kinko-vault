// 編集中も、```secret の欄は伏せたカードで見せる。Obsidian の編集部品と自前の編集欄の、両方に差し込む。
//
// 開くのは、鉛筆を押した時と、カーソルが欄の中にある時（書いている間）だけ。離れると、また伏せる。
import { EditorState, Prec, RangeSetBuilder, StateField, Transaction, type ChangeSpec, type Extension, type Text } from '@codemirror/state';
import { Decoration, EditorView, keymap, ViewPlugin, WidgetType, type DecorationSet } from '@codemirror/view';
import type { EditorOptions } from '../core/api.ts';
import { coverLine, secretFences } from '../core/fences.ts';

interface Block {
  from: number;
  to: number;
  raw: string;
}
/** 閉じてある ```secret の欄。書きかけ（閉じていない）の欄は、伏せずに見せる */
const blocks = (doc: Text): Block[] =>
  secretFences(doc.toString()).flatMap((f) => (f.closed ? [{ from: doc.line(f.first + 1).from, to: doc.line(f.last + 1).to, raw: f.body }] : []));

/** 字で始まる普通の行の、行の中だけの変更か。囲みの形は変わらないので、本文を読み直さなくてよい */
function onlyWords(tr: Transaction, old: Block[]): boolean {
  let ok = true;
  tr.changes.iterChanges((from, to, _from, _to, insert) => {
    const line = tr.startState.doc.lineAt(from);
    const head = /^[ \t]*\p{L}/u.exec(line.text)?.[0].length;
    ok &&= head !== undefined && from >= line.from + head && to <= line.to && insert.lines === 1 && !old.some((b) => from <= b.to && to >= b.from);
  });
  return ok;
}

/** 部品ごとの後片付け。同じ中身なら、部品を残して Card だけが新しくなるので、Card には持たせない */
const cleanups = new WeakMap<HTMLElement, () => void>();
class Card extends WidgetType {
  private readonly raw: string;
  private readonly render: EditorOptions['secretCard'];
  private readonly open: (view: EditorView, box: HTMLElement) => void;
  constructor(raw: string, render: EditorOptions['secretCard'], open: (view: EditorView, box: HTMLElement) => void) {
    super();
    this.raw = raw;
    this.render = render;
    this.open = open;
  }
  override eq(other: Card): boolean {
    return other.raw === this.raw;
  }
  override toDOM(view: EditorView): HTMLElement {
    // 高さを外側の余白で変えると、編集欄の位置の計算とずれる。余白は内側に持つ
    const box = document.createElement('div');
    box.className = 'kinko-secret-slot';
    const card = this.render(this.raw, () => this.open(view, box));
    box.append(card.el);
    cleanups.set(box, card.destroy);
    return box;
  }
  override destroy(box: HTMLElement): void {
    cleanups.get(box)?.();
    cleanups.delete(box);
    box.replaceChildren();
  }
  override ignoreEvent(): boolean {
    return true;
  }
}

/** カーソルや選択の端が、欄の内側にあるか */
const inside = (state: EditorState, b: Block): boolean => state.selection.ranges.some((r) => (r.anchor > b.from && r.anchor < b.to) || (r.head > b.from && r.head < b.to));

/**
 * 本文を差し替える。違う所だけを変えるので、カーソルの位置は残る。
 * own でない時（別の端末の版が届いた時）は、「元に戻す」で消えないようにする。
 */
export function swapText(view: EditorView, text: string, own: boolean): void {
  const old = view.state.doc.toString();
  let from = 0;
  while (from < old.length && from < text.length && old[from] === text[from]) from++;
  let tail = 0;
  while (tail < old.length - from && tail < text.length - from && old[old.length - 1 - tail] === text[text.length - 1 - tail]) tail++;
  if (from === old.length && from === text.length) return;
  view.dispatch({ changes: { from, to: old.length - tail, insert: text.slice(from, text.length - tail) }, annotations: Transaction.addToHistory.of(own), userEvent: 'set' });
}
/** 書いている位置を変えずに、本文の一部を書き換える */
export function putText(view: EditorView, { from, to, insert }: { from: number; to: number; insert: string }): void {
  view.dispatch({ changes: { from, to, insert }, effects: EditorView.scrollIntoView(from, { y: 'center' }), userEvent: 'input' });
}
export interface SecretCards {
  extension: Extension;
  /** その位置が、伏せたカードに隠れているか */
  hidden(state: EditorState, at: number): boolean;
}
export function secretCards(render: EditorOptions['secretCard'], onTake: EditorOptions['onTakeSecret']): SecretCards {
  /** 欄の 1 行目の終わりへ、カーソルを入れる */
  function open(view: EditorView, box: HTMLElement): void {
    const from = view.posAtDOM(box);
    const block = view.state.field(mine).blocks.find((b) => b.from === from);
    if (!block) return;
    const first = view.state.doc.line(view.state.doc.lineAt(from).number + 1);
    view.dispatch({ selection: { anchor: Math.min(first.to, block.to - 1) }, scrollIntoView: true });
    view.focus();
  }
  const compute = (state: EditorState, known?: Block[]): { blocks: Block[]; deco: DecorationSet } => {
    const all = known ?? blocks(state.doc);
    const set = new RangeSetBuilder<Decoration>();
    for (const b of all) if (!inside(state, b)) set.add(b.from, b.to, Decoration.replace({ widget: new Card(b.raw, render, open), block: true }));
    return { blocks: all, deco: set.finish() };
  };
  const mine = StateField.define<{ blocks: Block[]; deco: DecorationSet }>({
    create: (state) => compute(state),
    update(value, tr) {
      if (tr.docChanged)
        return compute(tr.state, onlyWords(tr, value.blocks) ? value.blocks.map((b) => ({ raw: b.raw, from: tr.changes.mapPos(b.from), to: tr.changes.mapPos(b.to) })) : undefined);
      return tr.selection && value.blocks.length ? compute(tr.state, value.blocks) : value;
    },
    provide: (f) => [EditorView.decorations.from(f, (v) => v.deco), EditorView.atomicRanges.of((view) => view.state.field(f, false)?.deco ?? Decoration.none)],
  });
  /** 伏せたカードの隣で消すと、カードごと消えてしまう。消す代わりに、欄を開いて中へ入る */
  const enter = (view: EditorView, side: 'from' | 'to'): boolean => {
    const { main } = view.state.selection;
    const block = main.empty && view.state.field(mine).blocks.find((b) => b[side] === main.head);
    if (!block) return false;
    const at = side === 'to' ? view.state.doc.lineAt(block.to).from - 1 : view.state.doc.lineAt(block.from).to + 1;
    view.dispatch({ selection: { anchor: Math.max(block.from + 1, Math.min(at, block.to - 1)) }, scrollIntoView: true });
    return true;
  };
  /** いま写しているのが、コピーか、切り取りか、引っぱっての移動か */
  let taking = '';
  const note = (e: Event): void => void (taking = e.type);
  /** 伏せて写した時の、元の文と時刻。続けて同じ所をコピーしたら、値も入れる */
  let asked = { text: '', at: 0 };
  /** 伏せた欄をまたいでコピーした時は、値を伏せて写す。切り取りと移動では、伏せると値が失われるので、そのまま渡す */
  const take = (text: string, state: EditorState): string => {
    const over = state.field(mine).blocks.filter((b) => !inside(state, b) && state.selection.ranges.some((r) => r.from <= b.from && r.to >= b.to));
    if (!over.length || (taking !== 'copy' && taking !== 'cut')) return text;
    const now = Date.now();
    const again = text === asked.text && now - asked.at < 10_000;
    asked = { text: '', at: 0 };
    if (taking === 'cut' || again) {
      onTake(taking === 'cut' ? 'cut' : 'all', text);
      return text;
    }
    asked = { text, at: now };
    onTake('covered', '');
    return over.reduce((all, b) => {
      const raw = state.sliceDoc(b.from, b.to);
      const rows = raw.split(state.lineBreak);
      return all.replaceAll(raw, () => rows.map((l, i) => (i && i < rows.length - 1 ? coverLine(l) : l)).join(state.lineBreak));
    }, text);
  };
  /** まとめての置き換えは、伏せた欄の中を変えない。見えないまま、値が別の物になってしまう */
  const keep = EditorState.transactionFilter.of((tr) => {
    const how = tr.annotation(Transaction.userEvent) ?? '';
    // 本体の置き換えの欄は searchReplace、編集部品の物は input.replace
    if (!tr.docChanged || !/^(?:searchReplace|input\.replace)/.test(how)) return tr;
    const shut = (tr.startState.field(mine, false)?.blocks ?? []).filter((b) => !inside(tr.startState, b));
    const left: ChangeSpec[] = [];
    let kept = false;
    tr.changes.iterChanges((from, to, _from, _to, insert) => (shut.some((b) => from <= b.to && to >= b.from) ? (kept = true) : left.push({ from, to, insert })), true);
    if (!kept) return tr;
    onTake('kept', '');
    return { changes: left, userEvent: how };
  });
  const forget = ViewPlugin.define(() => ({ destroy: () => void (asked = { text: '', at: 0 }) }));
  return {
    extension: Prec.highest([
      forget,
      mine,
      keep,
      EditorView.domEventObservers({ copy: note, cut: note, dragstart: note }),
      EditorView.clipboardOutputFilter.of(take),
      // 欄の中では、打った値をキーボードの学習と、つづりの検査に渡さない
      EditorView.contentAttributes.of((view) => (view.state.field(mine, false)?.blocks.some((b) => inside(view.state, b)) ? { autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false' } : null)),
      keymap.of([
        { key: 'Backspace', run: (view) => enter(view, 'to') },
        { key: 'Delete', run: (view) => enter(view, 'from') },
      ]),
    ]),
    hidden: (state, at) => state.field(mine).blocks.some((b) => at >= b.from && at <= b.to && !inside(state, b)),
  };
}
