// クイックスイッチャー（下の 🔍）の候補に、金庫の項目を混ぜる。候補はメモリの中だけで作り、どこにも保存しない。
import { Keymap, prepareFuzzySearch, type App, type SuggestModal } from 'obsidian';
import type { Id, KinkoService, SearchHit } from './core/api.ts';
import { folderPath, shortName } from './ui/types.ts';

type Marks = [number, number][] | null;
interface ItemRow {
  type: 'kinko';
  id: Id;
  title: string;
  note: string;
  match: { score: number; matches: Marks } | null;
  noteMatches: Marks;
}
type Row = ItemRow | { type: 'kinko-locked'; query: string } | { type: string; match?: { score: number } | null };
interface Switcher extends SuggestModal<Row | null> {
  updateSuggestions?(): void;
}
interface SwitcherProto {
  getSuggestions(this: Switcher, query: string): Row[] | Promise<Row[]>;
  onChooseSuggestion(this: Switcher, row: Row | null, ev: MouseEvent | KeyboardEvent): void;
  [describe: symbol]: (this: Switcher, row: Row | null) => object;
}
type SwitcherInstance = { QuickSwitcherModal?: { prototype: SwitcherProto }; activeModal?: Switcher | null };

export interface Extension {
  problem: string | null;
  restore(): void;
}
/** 本文だけに当たった項目を差し込む位置と、その数。名前で当たった物を、先に見せる */
const BODY_AT = 5;
const BODY_MAX = 4;
/** 初めて探す時は、全部の本文を読むのに時間がかかる。この長さを過ぎたら、分かった分から出す */
const FIRST_WAIT_MS = 180;

export function extendSwitcher(
  app: App,
  on: {
    service(): KinkoService;
    enabled(): boolean;
    open(id: Id, newTab: boolean): void;
    /** 解除の窓を出す。解除できたら true */
    unlock(): Promise<boolean>;
    /** ロックした時と、背面へ回った時に閉じる物として登録する。戻り値で外す */
    popup(close: () => void): () => void;
  },
): Extension {
  const instance = (app as unknown as { internalPlugins?: { getPluginById?(id: string): { instance?: SwitcherInstance } | null } }).internalPlugins?.getPluginById?.('switcher')?.instance;
  const proto = instance?.QuickSwitcherModal?.prototype;
  const describe = proto && Object.getOwnPropertySymbols(proto).find((s) => s.description === 'describePromptRow');
  if (!proto || !describe || typeof proto.getSuggestions !== 'function' || typeof proto.onChooseSuggestion !== 'function')
    return { problem: 'クイックスイッチャーに、候補を足す口がありません', restore: () => undefined };

  const known = ['getSuggestions', 'onChooseSuggestion', 'onClose', describe] as const;
  const before = new Map<PropertyKey, PropertyDescriptor | undefined>(known.map((k) => [k, Object.getOwnPropertyDescriptor(proto, k)]));
  const base = { getSuggestions: proto.getSuggestions, choose: proto.onChooseSuggestion, describe: proto[describe]! };
  const onClose = (proto as unknown as { onClose?(): void }).onClose;
  /** 窓ごとの、いちばん新しい候補。打っている途中に古い答えが遅れて届いても、新しい方を見せる */
  const latest = new WeakMap<object, Promise<Row[]>>();
  const closers = new WeakMap<object, () => void>();

  function toRow(hit: SearchHit, fuzzy: ReturnType<typeof prepareFuzzySearch>): ItemRow | null {
    const item = on.service().item(hit.itemId);
    if (item?.kind !== 'file') return null;
    const title = shortName(item);
    const path = folderPath(on.service(), item);
    const match = fuzzy(title);
    const place = path ? `金庫 › ${path}` : '金庫';
    const note = !match && hit.excerpt ? `${place} ・ ${hit.excerpt}` : place;
    return { type: 'kinko', id: item.id, title, note, match, noteMatches: match ? null : hit.marks(note) };
  }
  /** 普段のノートと近い順に混ぜる。名前で当たらない物（読み・本文・打ち間違い）は、上から 5 番目の後ろにまとめる */
  function mix(rows: Row[], hits: SearchHit[], query: string): Row[] {
    const fuzzy = prepareFuzzySearch(query);
    const mine = hits.flatMap((h) => toRow(h, fuzzy) ?? []);
    const named = mine.filter((r) => r.match).sort((a, b) => b.match!.score - a.match!.score);
    const out: Row[] = [];
    for (const row of rows) {
      while (named.length && named[0]!.match!.score >= ((row as { match?: { score: number } | null }).match?.score ?? -Infinity)) out.push(named.shift()!);
      out.push(row);
    }
    out.push(...named);
    out.splice(Math.min(out.length, BODY_AT), 0, ...mine.filter((r) => !r.match).slice(0, BODY_MAX));
    return out;
  }
  async function search(modal: Switcher, query: string): Promise<SearchHit[]> {
    let partial: SearchHit[] = [];
    let late = false;
    const all = on.service().search(query, undefined, (hits) => (partial = hits));
    const wait = new Promise<null>((done) => window.setTimeout(() => done(null), FIRST_WAIT_MS));
    const first = await Promise.race([all, wait]);
    if (first) return first;
    late = true;
    void all.then(
      () => late && modal.inputEl.isConnected && modal.inputEl.value.trim() === query && modal.updateSuggestions?.(),
      () => undefined,
    );
    return partial;
  }
  async function newest(modal: Switcher, mine: Promise<Row[]>): Promise<Row[]> {
    latest.set(modal, mine);
    for (let now = mine; ; ) {
      const rows = await now;
      const next = latest.get(modal)!;
      if (next === now) return rows;
      now = next;
    }
  }

  proto.getSuggestions = function (raw) {
    const rows = base.getSuggestions.call(this, raw);
    // このクラスを継いだ、ほかのプラグインの窓には混ぜない
    if (Object.getPrototypeOf(this) !== proto || !Array.isArray(rows) || !on.enabled()) return rows;
    const query = raw.trim();
    const service = on.service();
    const phase = service.phase();
    if (phase === 'locked') return [...rows.slice(0, this.limit - 1), { type: 'kinko-locked', query }];
    if (phase !== 'unlocked' || !query) return rows;
    if (!closers.has(this)) closers.set(this, on.popup(() => this.close()));
    return newest(this, search(this, query).then((hits) => (service.phase() === 'unlocked' ? mix(rows, hits, query) : rows), () => rows));
  };
  proto[describe] = function (row) {
    if (row?.type === 'kinko-locked') return { title: '金庫の中も探す…', matches: null, icon: 'lucide-lock', label: '解除して表示', sectionStart: true };
    if (row?.type !== 'kinko') return base.describe.call(this, row);
    const { title, note, match, noteMatches } = row as ItemRow;
    return { title, matches: match?.matches ?? null, note, noteMatches, icon: 'lucide-lock' };
  };
  proto.onChooseSuggestion = function (row, ev) {
    if (row?.type === 'kinko') return on.open((row as ItemRow).id, !!Keymap.isModEvent(ev));
    if (row?.type !== 'kinko-locked') return base.choose.call(this, row, ev);
    const { query } = row as { query: string };
    void on.unlock().then((ok) => {
      if (!ok) return;
      (app as unknown as { commands: { executeCommandById(id: string): void } }).commands.executeCommandById('switcher:open');
      const input = instance?.activeModal?.inputEl;
      if (!input || !query) return;
      input.value = query;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  (proto as unknown as { onClose(): void }).onClose = function (this: Switcher) {
    closers.get(this)?.();
    closers.delete(this);
    latest.delete(this);
    onClose?.call(this);
  };

  return {
    problem: null,
    restore() {
      for (const [key, d] of before)
        if (d) Object.defineProperty(proto, key, d);
        else delete (proto as unknown as Record<PropertyKey, unknown>)[key];
    },
  };
}
