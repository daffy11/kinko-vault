// Obsidian 本体の編集部品（ライブプレビュー・スマホの編集バー・ホットキー）を、金庫の本文に使う。
//
// 公開されていない部品なので、次の 2 つを守る。
// 1. 部品には「仕切った app」を渡す。リンク・埋め込み・添付・候補・他プラグインへの知らせは、すべてここで止め、
//    金庫の中の物へ向け直す。ファイルを作る・書く口は塞ぐ。
// 2. 使う前に、向け直しに要る口が全部そろっているかを確かめる。1 つでも無ければ理由を返し、
//    画面側は自前の編集欄（src/ui/own-editor.ts）に切り替える。
import { Transaction as Change } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import MarkdownIt from 'markdown-it';
import { Component, EditorSuggest, MarkdownPreviewRenderer, MarkdownPreviewView, Platform, type App, type Editor, type EditorPosition, type EditorSuggestContext, type EditorSuggestTriggerInfo, type Plugin } from 'obsidian';
import type { EditorOptions, MenuEntry, NoteEditor } from './core/api.ts';
import { editorFind, findMarks } from './ui/find-marks.ts';
import { putText, secretCards, swapText } from './ui/secret-cards.ts';
import { forgetTyping } from './ui/types.ts';

interface CmView {
  state: { doc: { toString(): string; length: number; lineAt(pos: number): { from: number; to: number; text: string } }; selection: { main: { head: number } } };
  scrollDOM: HTMLElement;
  contentDOM: HTMLElement;
  hasFocus: boolean;
  dispatch(...specs: object[]): void;
  update(trs: readonly Transaction[]): void;
  dispatchTransactions?: (trs: readonly Transaction[], view: CmView) => void;
}
interface Transaction {
  docChanged: boolean;
  newDoc: { toString(): string };
  changes: unknown;
  selection?: unknown;
  scrollIntoView: boolean;
}
interface Token {
  type: string;
  text: string;
}
interface SuggestManager {
  suggests: unknown[];
  addSuggest(s: unknown): void;
  close(): void;
}
/** 本体の編集部品のうち、ここで使う口 */
interface EditMode extends Component {
  cm: CmView;
  editor: Editor;
  editorEl: HTMLElement;
  /** 本文の入れ物。普段のノートでは、ここの先頭に題が入る */
  sizerEl?: HTMLElement;
  editorSuggest: SuggestManager;
  clipboardManager: Record<string, unknown>;
  sourceMode: boolean;
  get(): string;
  set(text: string, clear: boolean): void;
  focus(): void;
  destroy?(): void;
  toggleSource(): void;
  showSearch(replace?: boolean): void;
  search?: { hide?(select?: boolean): void };
  getDynamicExtensions(): unknown[];
  onUpdate(update: { docChanged: boolean }, changed: boolean): void;
  triggerClickableToken(token: Token, newLeaf: unknown): void;
  getClickableTokenHref?(token: Token): string | null;
  onEditorLinkMouseover(...a: unknown[]): void;
  onEditorDragStart(ev: DragEvent): void;
  onContextMenu(ev: MouseEvent, ...a: unknown[]): Promise<void>;
}
type EditModeClass = new (app: App, parent: HTMLElement, owner: object) => EditMode;
type InternalApp = App & {
  embedRegistry: { embedByExtension: Record<string, (ctx: object, file: unknown, subpath: string) => Component & { editable: boolean; showEditor(): void; editMode: EditMode }> };
  mobileToolbar: { update(): void } | null;
  commands: { executeCommandById(id: string): boolean };
};
type InternalWorkspace = App['workspace'] & { editorSuggest: SuggestManager; unsetActiveEditor?(owner: object): void; activeEditor: unknown };

const NEEDED = ['get', 'set', 'focus', 'toggleSource', 'showSearch', 'getDynamicExtensions', 'onUpdate', 'triggerClickableToken', 'onEditorLinkMouseover', 'onEditorDragStart', 'onContextMenu'] as const;

/** 本体の編集部品のクラス。Markdown の埋め込みを 1 度作って、その中から取り出す */
function editModeClass(app: InternalApp): EditModeClass {
  const embed = app.embedRegistry.embedByExtension['md']!({ app, containerEl: createDiv(), state: {} }, null, '');
  embed.load();
  embed.editable = true;
  embed.showEditor();
  const Base = (Object.getPrototypeOf(Object.getPrototypeOf(embed.editMode)) as { constructor: EditModeClass }).constructor;
  embed.unload();
  const proto = Base.prototype as unknown as Record<string, unknown>;
  for (const name of NEEDED) if (typeof proto[name] !== 'function') throw new Error(`編集部品に ${name} がありません`);
  return Base;
}

/** 元の物をそのまま見せ、own にある名前だけを差し替える。書き込みは元の物へ届く */
function shade<T extends object>(target: T, own: Record<string, unknown>, deny?: RegExp): T {
  const bound = new Map<PropertyKey, [unknown, unknown]>();
  return new Proxy(target, {
    get(t, key) {
      if (typeof key === 'string') {
        if (Object.hasOwn(own, key)) return own[key];
        if (deny?.test(key)) return forbidden;
      }
      const value: unknown = Reflect.get(t, key, t);
      if (typeof value !== 'function' || key === 'constructor') return value;
      const known = bound.get(key);
      if (known?.[0] === value) return known[1];
      const fn: unknown = value.bind(t);
      bound.set(key, [value, fn]);
      return fn;
    },
    set: (t, key, value) => Reflect.set(t, key, value, t),
  });
}
/** 本体のページ内検索が、当たりに付ける印。これが付いた所は、隠れた記号や、表と折りたたみの中が見えるようになる */
const MATCH = 'obsidian-search-match-highlight';
type Highlights = Editor & { addHighlights?(ranges: { from: EditorPosition; to: EditorPosition }[], cls: string, replace: boolean, unfold: boolean): void; removeHighlights?(cls: string): void };
const forbidden = async (): Promise<never> => {
  throw new Error('金庫の中では使えません');
};

/** 金庫の中の埋め込みの代わりに渡す、見かけだけのファイル */
interface Stub {
  path: string;
  name: string;
  basename: string;
  extension: string;
  target: string;
}

function sandbox(app: InternalApp, options: EditorOptions): App {
  const workspace = app.workspace as InternalWorkspace;
  const suggest = new (workspace.editorSuggest.constructor as new (app: App) => SuggestManager)(app);
  // 本体の候補は Vault のファイル名とタグを出すので、金庫の項目名だけを出す物に入れ替える
  suggest.suggests = [];
  suggest.addSuggest(new LinkSuggest(app, options.linkNames));
  const none = (): null => null;
  return shade(app, {
    workspace: shade(workspace, {
      editorSuggest: suggest,
      // ほかのプラグインの編集の拡張と、編集の知らせには、金庫の本文を渡さない
      editorExtensions: [],
      trigger: () => undefined,
      tryTrigger: () => undefined,
      openLinkText: async (target: string) => options.openLink(target),
      getLeaf: none,
    }),
    metadataCache: shade(app.metadataCache, {
      getFirstLinkpathDest: (target: string): Stub | null => {
        const found = options.embed(target);
        return found && { path: found.name, name: found.name, basename: found.name, extension: 'kinko', target };
      },
      getLinkpathDest: () => [],
      getLinkSuggestions: () => [],
      getTags: () => ({}),
      getFileCache: none,
      getCache: none,
    }),
    embedRegistry: {
      isExtensionRegistered: () => true,
      getEmbedCreator: () => (ctx: { containerEl: HTMLElement }, file: Stub) => new VaultEmbed(ctx.containerEl, file, options),
      embedByExtension: {},
    },
    vault: shade(app.vault, { getResourcePath: () => '' }, /^(create|modify|append|process|rename|delete|trash|copy)/),
    fileManager: shade(app.fileManager, {}, /^(create|insert|rename|trash|process|prompt|download|getAvailable)/),
    internalPlugins: shade((app as unknown as { internalPlugins: object }).internalPlugins, { getEnabledPluginById: none }),
    saveAttachment: forbidden,
    saveAttachments: forbidden,
    importAttachments: forbidden,
  });
}

class VaultEmbed extends Component {
  private readonly el: HTMLElement;
  private readonly file: Stub;
  private readonly options: EditorOptions;
  private done: (() => void) | null = null;
  constructor(el: HTMLElement, file: Stub, options: EditorOptions) {
    super();
    this.el = el;
    this.file = file;
    this.options = options;
  }
  async loadFile(): Promise<void> {
    this.el.empty();
    this.el.addClass('kinko-embed');
    this.done = this.options.embed(this.file.target)?.render(this.el) ?? null;
  }
  override onunload(): void {
    this.done?.();
    this.done = null;
  }
}

/** [[ に続けて打つと、金庫の項目名を出す */
class LinkSuggest extends EditorSuggest<string> {
  private readonly names: () => string[];
  constructor(app: App, names: () => string[]) {
    super(app);
    this.names = names;
  }
  override onTrigger(cursor: EditorPosition, editor: Editor): EditorSuggestTriggerInfo | null {
    const before = editor.getLine(cursor.line).slice(0, cursor.ch);
    const query = /\[\[([^[\]|#]*)$/.exec(before)?.[1];
    return query === undefined ? null : { start: { line: cursor.line, ch: cursor.ch - query.length }, end: cursor, query };
  }
  override getSuggestions({ query }: EditorSuggestContext): string[] {
    const words = query.normalize('NFKC').toLowerCase().split(/\s+/).filter(Boolean);
    return this.names()
      .filter((n) => words.every((w) => n.normalize('NFKC').toLowerCase().includes(w)))
      .slice(0, 30);
  }
  override renderSuggestion(name: string, el: HTMLElement): void {
    el.setText(name);
  }
  override selectSuggestion(name: string): void {
    const ctx = this.context;
    this.close();
    if (!ctx) return;
    const closed = ctx.editor.getLine(ctx.end.line).slice(ctx.end.ch).startsWith(']]');
    ctx.editor.replaceRange(closed ? name : `${name}]]`, ctx.start, ctx.end);
    ctx.editor.setCursor({ line: ctx.start.line, ch: ctx.start.ch + name.length + 2 });
  }
}

// ---- 本体が塊で描く所（コールアウトと表）の仕切り ----
//
// 本体は、編集欄の中でもコールアウトと表だけは HTML に描き、ほかのプラグインの後処理に、その中身を渡す。
// 金庫の編集欄の時だけ、本体の後処理だけを通す。

type Processor = (el: HTMLElement, ctx: unknown) => unknown;
interface PostContext {
  el: HTMLElement;
  addChild(child: Component): void;
}
type PostProcess = (this: unknown, app: object, ctx: PostContext, ...rest: unknown[]) => unknown;
/** 仕切った app → 描いた物の中の、秘密の値を伏せる */
const walled = new WeakMap<object, (ctx: PostContext) => void>();
let unwall: (() => void) | null = null;

interface Processors {
  postProcessors?: Processor[];
  unregisterPostProcessor(p: Processor): void;
  unregisterCodeBlockPostProcessor(lang: string): void;
}
/** 本体が作る「登録を外す」控えの形。この呼び出しだけでできている物に限る */
const UNDO = /^\(\)=>\{?(?:(?:[\w$]+\.unregister(?:CodeBlock)?PostProcessor\([\w$]+\)|this\.app\.workspace\.trigger\("post-processor-change"\))[,;]?)+\}?$/;
/**
 * プラグインが登録した後処理。本体は誰が登録したかを持たないので、プラグインごとの控えから聞き出す。
 * 控えが呼ぶ口を 3 つとも空にしてから呼ぶので、登録はそのまま残る。
 */
function pluginProcessors(app: App, self: Plugin, renderer: Processors): Set<Processor> {
  const found = new Set<Processor>();
  const { workspace } = app;
  const own = Object.getOwnPropertyDescriptor(workspace, 'trigger');
  const { unregisterPostProcessor, unregisterCodeBlockPostProcessor } = renderer;
  renderer.unregisterPostProcessor = (p) => void found.add(p);
  renderer.unregisterCodeBlockPostProcessor = () => undefined;
  workspace.trigger = () => undefined;
  try {
    const all = Object.values((app as unknown as { plugins: { plugins: Record<string, object> } }).plugins.plugins);
    for (const plugin of new Set([...all, self]))
      for (const undo of (plugin as { _events?: unknown[] })?._events ?? []) if (typeof undo === 'function' && UNDO.test(Function.prototype.toString.call(undo).replace(/\s+/g, ''))) (undo as () => void)();
  } finally {
    Object.assign(renderer, { unregisterPostProcessor, unregisterCodeBlockPostProcessor });
    if (own) Object.defineProperty(workspace, 'trigger', own);
    else delete (workspace as { trigger?: unknown }).trigger;
  }
  return found;
}
function wallRendering(app: App, self: Plugin): void {
  if (unwall) return;
  const view = MarkdownPreviewView as unknown as { postProcess?: PostProcess };
  const renderer = MarkdownPreviewRenderer as unknown as Processors;
  const { postProcess } = view;
  const fail = (): never => {
    throw new Error('コールアウトと表を、ほかのプラグインから仕切れません');
  };
  if (typeof postProcess !== 'function' || !Array.isArray(renderer.postProcessors) || typeof renderer.unregisterPostProcessor !== 'function' || typeof renderer.unregisterCodeBlockPostProcessor !== 'function') return fail();
  // 何もしない物を 1 つ登録して、それを見つけられる版かを確かめる
  const probe: Processor = () => undefined;
  self.registerMarkdownPostProcessor(probe as () => void);
  if (!renderer.postProcessors.includes(probe) || !pluginProcessors(app, self, renderer).has(probe)) return fail();

  let known: Processor[] = [];
  let ours: Processor[] = [];
  const wall: PostProcess = function (from, ctx, ...rest) {
    const cover = walled.get(from);
    if (!cover) return postProcess.call(this, from, ctx, ...rest);
    cover(ctx);
    const all = renderer.postProcessors!;
    // 表は 1 マスごとに呼ばれる。登録が変わった時だけ調べ直す
    if (all.length !== known.length || all.some((p, i) => p !== known[i])) {
      const theirs = pluginProcessors(app, self, renderer);
      known = [...all];
      ours = known.filter((p) => !theirs.has(p));
    }
    renderer.postProcessors = [...ours];
    try {
      return postProcess.call(this, from, ctx, ...rest);
    } finally {
      renderer.postProcessors = all;
    }
  };
  view.postProcess = wall;
  unwall = () => {
    // 後から別のプラグインが重ねていたら、触らない（金庫の外では、元のまま通すだけ）
    if (view.postProcess === wall) view.postProcess = postProcess;
    unwall = null;
  };
}
/** プラグインを止める時に、本体の描き方を元に戻す */
export const releaseRendering = (): void => unwall?.();

const SCHEME = String.raw`(?:[a-z][a-z0-9+.-]*:|[\\/]{2})`;
/** 画像を外部から読む書き方。文字参照や \ で隠した物も、外部とみなす */
const REMOTE_IMAGE = new RegExp(String.raw`!\[(?:\[|[^\]]{0,2000}\]\s*[([])\s*<?\s*(?:${SCHEME}|[^)\]\n]*[\\&])`, 'i');
const REMOTE_REF = new RegExp(String.raw`^[ \t>]*\[[^\]\n]+\]:\s*<?\s*(?:${SCHEME}|.*[\\&])`, 'im');
const EXTERNAL = new RegExp(`^\\s*${SCHEME}`, 'i');
/** 書き方の決まり（CommonMark）どおりに読む。どの宛先も、そのまま返させる */
const reader = new MarkdownIt({ html: false });
reader.validateLink = () => true;
reader.normalizeLink = (url) => url;
/** 記号の並びでは見落とす書き方（入れ子の [ ] など）も含めて、外部の画像があるか */
function remoteImage(text: string): boolean {
  if (!/!\[(?!\[)/.test(text)) return false;
  // 打つたびに調べるので、画像のある段落だけを読む
  for (const part of text.split(/\n[ \t>]*\n/)) {
    if (!/!\[(?!\[)/.test(part)) continue;
    for (const token of reader.parse(part, {}))
      for (const t of token.children ?? []) if (t.type === 'image' && EXTERNAL.test(String(t.attrGet('src') ?? ''))) return true;
  }
  return false;
}
const HTML = /<[a-z][^>]*=|<(?:style|link|script|iframe|object|embed|base|meta|svg|img|video|audio)\b/i;
/**
 * 整えて見せると、外部を読みに行くか、ほかのプラグインに中身を渡す書き方があるか。
 * ある間は、記号のままの表示（ソースモード）にする。
 */
export function unsafeToRender(text: string): boolean {
  if (/^---\r?\n/.test(text) || REMOTE_IMAGE.test(text) || HTML.test(text) || remoteImage(text)) return true;
  if (/!\[(?!\[)/.test(text) && REMOTE_REF.test(text)) return true;
  const known = (MarkdownPreviewRenderer as unknown as { codeBlockPostProcessors?: object }).codeBlockPostProcessors;
  for (const m of text.matchAll(/^(?:[^\S\n]|[>*+\-\d.)])*(?:`{3,}|~{3,})[^\S\n]*([^\s`~{]+)/gm)) {
    const lang = m[1]!;
    if (lang !== 'secret' && (!known || lang === 'query' || Object.hasOwn(known, lang) || Object.hasOwn(known, lang.toLowerCase()))) return true;
  }
  return false;
}

/** 使えるなら、編集欄を作る関数を返す。この版では使えない時は、理由（文）を返す */
export function obsidianEditor(plugin: Plugin, menu: (ev: MouseEvent, entries: MenuEntry[]) => void): ((parent: HTMLElement, options: EditorOptions) => NoteEditor) | string {
  const app = plugin.app as InternalApp;
  let Base: EditModeClass;
  try {
    Base = editModeClass(app);
    wallRendering(app, plugin);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  const config = (key: string): unknown => (app.vault as unknown as { getConfig(k: string): unknown }).getConfig(key);
  const workspace = app.workspace as InternalWorkspace;

  return (parent, options) => {
    const box = parent.createDiv({ cls: 'kinko-obsidian-editor' });
    let quiet = false;
    const cards = secretCards(options.secretCard, options.onTakeSecret);

    class KinkoEditMode extends Base {
      private plain(text: string): boolean {
        return !config('livePreview') || unsafeToRender(text);
      }
      override set(text: string, clear: boolean): void {
        this.sourceMode = this.plain(text);
        super.set(text, clear);
      }
      override getDynamicExtensions(): unknown[] {
        return [...super.getDynamicExtensions(), cards.extension, findMarks];
      }
      override toggleSource(): void {
        // 記号の表示をやめてよいのは、整えても外へ出ない本文の時だけ
        if (!this.sourceMode || !unsafeToRender(this.get())) super.toggleSource();
      }
      override onUpdate(update: { docChanged: boolean }, changed: boolean): void {
        super.onUpdate(update, changed);
        if (!update.docChanged) return;
        if (!quiet) options.onChange();
        options.onText();
      }
      override triggerClickableToken(token: Token): void {
        if (token.type === 'tag') options.openTag(token.text.replace(/^#/, ''));
        else options.openLink((token.type === 'internal-link' ? token.text : this.getClickableTokenHref?.(token)) ?? token.text);
      }
      override onEditorLinkMouseover(): void {}
      override onEditorDragStart(ev: DragEvent): void {
        ev.preventDefault();
      }
      override async onContextMenu(ev: MouseEvent): Promise<void> {
        if (Platform.isMobile) return; // スマホは、端末の選択のメニューに任せる
        ev.preventDefault();
        menu(ev, contextEntries(this.editor, this.cm.contentDOM.ownerDocument, () => insertSecret()));
      }
    }

    const owner = {
      app: sandbox(app, options),
      file: null,
      hoverPopover: null,
      editMode: null as EditMode | null,
      get editor(): Editor | undefined {
        return this.editMode?.editor;
      },
      getMode: () => 'source',
      toggleMode: options.onToggleMode,
      // 置き換えは本体の欄、探すだけの時は金庫の検索（曖昧検索）
      showSearch: (replace?: boolean) => (replace ? (options.onReplace(), owner.editMode?.showSearch(true)) : options.onFind()),
      save: options.onSave,
      saveImmediately: options.onSave,
      requestSave: () => undefined,
      syncScroll: () => undefined,
      onMarkdownFold: () => undefined,
      onMarkdownScroll: () => undefined,
    };
    const leaveActive = (): void => {
      if (workspace.activeEditor !== owner) return;
      if (workspace.unsetActiveEditor) workspace.unsetActiveEditor(owner);
      else workspace.activeEditor = null;
      app.mobileToolbar?.update();
    };

    // コールアウトの中の秘密の値も、伏せたカードで見せる
    walled.set(owner.app, (ctx) => {
      for (const code of ctx.el.querySelectorAll('pre > code[class~="language-secret" i]')) {
        const raw = code.textContent ?? '';
        const card = options.secretCard(raw, () => {
          const at = ed.cm.state.doc.toString().indexOf(raw.split('\n')[0]!);
          if (at < 0) return;
          ed.cm.dispatch({ selection: { anchor: at }, scrollIntoView: true });
          ed.focus();
        });
        code.parentElement!.replaceWith(card.el);
        const child = new Component();
        child.register(card.destroy);
        ctx.addChild(child);
      }
    });
    const ed = new KinkoEditMode(owner.app, box, owner);
    owner.editMode = ed;
    const destroy = (): void => {
      ed.editorSuggest.close();
      ed.unload();
      ed.destroy?.();
      forgetTyping(ed.cm);
      owner.editMode = null;
      leaveActive();
      box.remove();
    };
    try {
      const clip = ed.clipboardManager;
      if (ed.editorSuggest === workspace.editorSuggest || typeof clip?.['insertFiles'] !== 'function' || typeof clip['insertNativeClipboardFile'] !== 'function')
        throw new Error('編集部品の仕切りが効いていません');
      clip['insertFiles'] = (items: { name: string; extension: string; data?: ArrayBuffer | Promise<ArrayBuffer> }[]) => insertFiles(items);
      clip['insertNativeClipboardFile'] = forbidden;
      guardTyping(ed);
      ed.editorEl.toggleClass('is-readable-line-width', !!config('readableLineLength'));
      // 本体は、タブが切り替わると「いまの編集欄」を忘れる。書いている間は登録し直し、命令とホットキーを効かせ続ける
      // 背面へ回る時に、項目名の並んだ候補を閉じる（iOS は、離れる時に画面の写しを撮る）
      ed.registerDomEvent(document, 'visibilitychange', () => document.hidden && ed.editorSuggest.close());
      ed.registerEvent(
        workspace.on('active-leaf-change', () => {
          if (!ed.cm.hasFocus) return;
          workspace.activeEditor = owner;
          app.mobileToolbar?.update();
        }),
      );
      ed.load();
      ed.set(options.text, true);
      if (ed.get() !== options.text) throw new Error('編集部品に本文が入りません');
    } catch (e) {
      destroy();
      throw e;
    }

    async function insertFiles(items: { name: string; extension: string; data?: ArrayBuffer | Promise<ArrayBuffer> }[]): Promise<void> {
      const files: File[] = [];
      for (const i of items) {
        const data = await i.data;
        if (data) files.push(new File([data], i.name === 'Pasted image' ? `image.${i.extension}` : `${i.name}.${i.extension}`));
      }
      const names = await options.importFiles(files);
      if (names.length) ed.editor.replaceSelection(names.map((n) => `![[${n}]]`).join('\n'));
    }
    function insertSecret(atEnd = false): void {
      const { doc, selection } = ed.cm.state;
      const line = doc.lineAt(atEnd ? doc.length : selection.main.head);
      const empty = !line.text.trim();
      const from = empty ? line.from : line.to;
      const head = empty ? '```secret\nID: ' : '\n```secret\nID: ';
      ed.cm.dispatch({ changes: { from, to: line.to, insert: `${head}\nパスワード: \n\`\`\`\n` }, selection: { anchor: from + head.length }, scrollIntoView: true, userEvent: 'input' });
      ed.focus();
    }

    const slot = createDiv();
    (ed.sizerEl ?? ed.cm.scrollDOM).prepend(slot);

    return {
      slot,
      getText: () => ed.get(),
      setText(text, own = false) {
        // 本体の set は、記号の表示へ切り替える前に本文を入れるので、外部を読む本文がそのまま整えられてしまう
        quiet = true;
        swapText(ed.cm as unknown as EditorView, text, own);
        quiet = false;
      },
      focus: () => ed.focus(),
      rest() {
        ed.search?.hide?.(false);
        ed.cm.contentDOM.blur();
        ed.editorSuggest.close();
        leaveActive();
      },
      reveal() {
        if (ed.cm.hasFocus) ed.cm.dispatch({ selection: ed.cm.state.selection, scrollIntoView: true });
      },
      insertSecret,
      cursor: () => ed.cm.state.selection.main.head,
      put: (edit) => putText(ed.cm as unknown as EditorView, edit),
      find: editorFind({
        view: () => ed.cm as unknown as EditorView,
        hidden: (at) => cards.hidden((ed.cm as unknown as EditorView).state, at),
        uncover(range) {
          const editor: Highlights = ed.editor;
          if (!range) editor.removeHighlights?.(MATCH);
          else editor.addHighlights?.([{ from: editor.offsetToPos(range.from), to: editor.offsetToPos(range.to) }], MATCH, true, true);
        },
      }),
      destroy,
    };
  };
}

/** 打っている途中で、外部を読む書き方になったら、その変更を当てる前に記号の表示へ切り替える */
function guardTyping(ed: EditMode): void {
  const { cm } = ed;
  const pass = cm.dispatchTransactions;
  if (pass !== undefined && typeof pass !== 'function') throw new Error('編集部品の変更を受け取れません');
  cm.dispatchTransactions = (trs, view) => {
    const last = trs[trs.length - 1];
    if (!ed.sourceMode && last && trs.some((t) => t.docChanged) && unsafeToRender(last.newDoc.toString())) {
      const again = trs.map((t) => ({ changes: t.changes, selection: t.selection, scrollIntoView: t.scrollIntoView, annotations: Change.addToHistory.of((t as unknown as Change).annotation(Change.addToHistory) !== false), userEvent: 'input' }));
      ed.toggleSource();
      if (!ed.sourceMode) throw new Error('記号の表示に切り替えられません');
      for (const spec of again) cm.dispatch(spec);
      return;
    }
    if (pass) pass.call(cm, trs, view);
    else cm.update(trs);
  };
}

/** doc は、編集欄のある窓。別の窓に出したタブでは、本体の窓の document に頼むと、そちらの文字に効いてしまう */
function contextEntries(editor: Editor, doc: Document, insertSecret: () => void): MenuEntry[] {
  const has = editor.somethingSelected();
  const copy = (cut: boolean) => () => {
    editor.focus();
    doc.execCommand(cut ? 'cut' : 'copy');
  };
  const wrap = (mark: string) => () => {
    editor.replaceSelection(mark + editor.getSelection() + mark);
    editor.focus();
  };
  return [
    { title: '切り取り', icon: 'scissors', disabled: !has, run: copy(true) },
    { title: 'コピー', icon: 'copy', disabled: !has, run: copy(false) },
    {
      title: '貼り付け',
      icon: 'clipboard-paste',
      run: () => void (doc.defaultView ?? window).navigator.clipboard.readText().then((t) => (editor.replaceSelection(t), editor.focus()), () => undefined),
    },
    'line',
    { title: '太字', icon: 'bold', disabled: !has, run: wrap('**') },
    { title: '強調', icon: 'highlighter', disabled: !has, run: wrap('==') },
    { title: 'コード', icon: 'code', disabled: !has, run: wrap('`') },
    { title: '秘密の値の欄を入れる', icon: 'key-round', run: insertSecret },
  ];
}
