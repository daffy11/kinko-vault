// ページ内検索の印を、編集欄に付ける。Obsidian の編集部品と自前の編集欄の、両方に差し込む。
//
// 伏せた ```secret のカードの中の当たりは、値を出さずに、その行だけを囲む。
import { StateEffect, StateField, type EditorState, type Extension } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import type { FindLine, FindTarget, PageHit } from '../core/page-find.ts';
import { secretLines } from '../core/search.ts';
import { inView, markRow, seenArea, uncut, valueStart } from './find-read.ts';

interface Marks {
  hits: PageHit[];
  now: number;
}
const setMarks = StateEffect.define<Marks>();
const kinds = new Map<string, Decoration>();
/** 印の種類は 4 つだけ。使い回す */
function kind(near: boolean, now: boolean): Decoration {
  const cls = `kinko-found${near ? ' kinko-is-near' : ''}${now ? ' kinko-is-now' : ''}`;
  let d = kinds.get(cls);
  if (!d) kinds.set(cls, (d = Decoration.mark({ class: cls, near, now })));
  return d;
}
const field = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    let next = tr.docChanged ? value.map(tr.changes) : value;
    for (const e of tr.effects) {
      if (!e.is(setMarks)) continue;
      const { doc } = tr.state;
      const { hits, now } = e.value;
      next = Decoration.set(
        hits.flatMap((h, i) => {
          if (h.line >= doc.lines) return [];
          const line = doc.line(h.line + 1);
          return h.to <= line.length ? [kind(h.near, i === now).range(line.from + h.from, line.from + h.to)] : [];
        }),
        true,
      );
    }
    return next;
  },
  // いちばん外側に付ける。内側だと、タグや太字などの境目で部品が割れて、枠も割れる。古い Obsidian には、この口が無い
  provide: (f) => ((EditorView.outerDecorations as typeof EditorView.outerDecorations | undefined) ?? EditorView.decorations).from(f),
});

/** 伏せたカードの行を囲む。カードは、画面の外へ出ると作り直されるので、見えるたびに付け直す */
const cardRows = ViewPlugin.fromClass(
  class {
    private marked = false;
    private readonly view: EditorView;
    constructor(view: EditorView) {
      this.view = view;
    }
    update(u: ViewUpdate): void {
      const any = u.state.field(field).size > 0;
      if (!any && !this.marked) return;
      this.marked = any;
      u.view.requestMeasure({ key: this, read: () => undefined, write: () => this.paint() });
    }
    private paint(): void {
      const { state } = this.view;
      for (const slot of this.view.contentDOM.querySelectorAll<HTMLElement>('.kinko-secret-slot')) {
        const at = this.view.posAtDOM(slot);
        const marks = state.field(field);
        for (const [n, row] of cardLines(state, at, slot)) {
          const line = state.doc.line(n);
          const found = { any: false, near: true, now: false };
          marks.between(line.from, line.to, (_f, _t, d) => {
            const spec = d.spec as { near: boolean; now: boolean };
            found.any = true;
            found.near &&= spec.near;
            found.now ||= spec.now;
          });
          markRow(row, found.any ? found : null);
        }
      }
    }
  },
);
/** カードの行と、それが本文の何行目か。カードには、空でない行だけが並ぶ */
function cardLines(state: EditorState, at: number, slot: HTMLElement): [number, HTMLElement][] {
  const out: [number, HTMLElement][] = [];
  let n = state.doc.lineAt(at).number;
  for (const row of slot.querySelectorAll<HTMLElement>('.kinko-secret-row')) {
    do n++;
    while (n < state.doc.lines && !state.doc.line(n).text.trim());
    if (n > state.doc.lines) break;
    out.push([n, row]);
  }
  return out;
}

export const findMarks: Extension = [field, cardRows];

export interface EditorFindOptions {
  view(): EditorView;
  /** 伏せたカードに隠れている所か */
  hidden(from: number): boolean;
  /** 整えた表示の裏に隠れている記号や、表・折りたたみの中を、見えるようにする。null で元に戻す */
  uncover?(range: { from: number; to: number } | null): void;
}
export function editorFind({ view, hidden, uncover }: EditorFindOptions): FindTarget {
  const range = (h: PageHit): { from: number; to: number } | null => {
    const { doc } = view().state;
    if (h.line >= doc.lines) return null;
    const line = doc.line(h.line + 1);
    return h.to <= line.length ? { from: line.from + h.from, to: line.from + h.to } : null;
  };
  return {
    lines(): FindLine[] {
      const lines = view().state.doc.toString().split('\n');
      const secret = secretLines(lines);
      return lines.map((text, i) => (secret[i] ? { text, valueAt: valueStart(text) } : { text }));
    },
    paint(hits, now) {
      view().dispatch({ effects: setMarks.of({ hits, now }) });
    },
    show(hit) {
      const v = view();
      const at = hit && range(hit);
      if (!at) return uncut(v.scrollDOM);
      const card = hidden(at.from);
      uncover?.(card ? null : at);
      const now = card ? null : v.coordsAtPos(at.from);
      if (!now || !inView(now, seenArea(v.scrollDOM))) v.dispatch({ effects: EditorView.scrollIntoView(at.from, { y: 'center' }) });
      // 送った後で、カードは中の行まで寄せ、上の端で切れた行を戻す。カードは 1 つの塊として扱われるため
      const win = v.dom.ownerDocument.defaultView!;
      win.requestAnimationFrame(() =>
        win.requestAnimationFrame(() => {
          const row = v.contentDOM.querySelector('.kinko-secret-row.kinko-is-now')?.getBoundingClientRect();
          const box = seenArea(v.scrollDOM);
          if (row && (row.top < box.top + 8 || row.bottom > box.bottom - 8)) v.scrollDOM.scrollTop += row.top + row.height / 2 - (box.top + box.height / 2);
          uncut(v.scrollDOM, v.contentDOM.querySelector('.kinko-is-now')?.getBoundingClientRect());
        }),
      );
    },
    top() {
      const v = view();
      const block = v.lineBlockAtHeight(v.scrollDOM.getBoundingClientRect().top - v.documentTop);
      return v.state.doc.lineAt(block.from).number - 1;
    },
    leave(hit) {
      const v = view();
      uncover?.(null);
      const at = hit && range(hit);
      // 伏せた欄にカーソルを入れると、値が見えてしまう
      const selection = at && !hidden(at.from) ? { anchor: at.from, head: at.to } : undefined;
      v.dispatch({ effects: setMarks.of({ hits: [], now: -1 }), ...(selection && { selection }) });
    },
  };
}
