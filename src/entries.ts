// 普段のフォルダーに置いた、入口のファイルの片付け。金庫の中のノートをごみ箱へ入れたら入口も消し、戻したら置き直す。
//
// 「見つからない」だけでは消さない。同期の途中では、入口が先に届き、中身がまだのことがある。
// ごみ箱へ移した記録がある物だけを消す。
import type { App, TFile } from 'obsidian';
import type { Id, KinkoService } from './core/api.ts';

const EXT = 'kinko';
export const ENTRY_VIEW = 'kinko-entry';
const YEAR = 365 * 86_400_000;
/** 入口のファイルの中身。項目の番号だけで、名前も本文も入れない */
export const entryText = (id: Id): string => JSON.stringify({ kinko: 1, item: id }) + '\n';
export function readEntry(text: string): Id | null {
  try {
    const { kinko, item } = JSON.parse(text) as { kinko?: unknown; item?: unknown };
    return kinko === 1 && typeof item === 'string' && /^[0-9a-f]{32}$/.test(item) ? item : null;
  } catch {
    return null;
  }
}
interface Kept {
  id: Id;
  path: string;
}
function parseKept(text: string | null): Kept[] {
  try {
    const list = JSON.parse(text ?? '[]') as Kept[];
    return Array.isArray(list) ? list.filter((k) => typeof k?.id === 'string' && typeof k.path === 'string' && k.path.endsWith(`.${EXT}`)) : [];
  } catch {
    return [];
  }
}

export class Entries {
  private readonly app: App;
  private readonly service: () => KinkoService;
  private readonly notice: (message: string) => void;
  private readonly seen = new WeakMap<TFile, { mtime: number; id: Id | null }>();
  /** この端末で、いま捨てた物。時刻を比べずに消す */
  private readonly gone = new Set<Id>();
  private timer: number | null = null;
  private last: Promise<void> = Promise.resolve();

  constructor(app: App, service: () => KinkoService, notice: (message: string) => void) {
    this.app = app;
    this.service = service;
    this.notice = notice;
  }
  private async all(): Promise<{ file: TFile; id: Id }[]> {
    const { vault } = this.app;
    const out: { file: TFile; id: Id }[] = [];
    for (const file of vault.getFiles()) {
      if (file.extension !== EXT) continue;
      let known = this.seen.get(file);
      if (known?.mtime !== file.stat.mtime) {
        const text = await vault.read(file).catch(() => null);
        // 読めなかった物は、次にまた読む
        if (text === null) continue;
        known = { mtime: file.stat.mtime, id: readEntry(text) };
        this.seen.set(file, known);
      }
      if (known.id) out.push({ file, id: known.id });
    }
    return out;
  }
  async count(ids: Set<Id>): Promise<number> {
    return (await this.all()).filter((e) => ids.has(e.id)).length;
  }
  /** 空いている名前で置く */
  async put(folder: string, stem: string, id: Id): Promise<void> {
    const { vault } = this.app;
    const path = (n: number): string => `${folder ? `${folder}/` : ''}${stem}${n > 1 ? ` ${n}` : ''}.${EXT}`;
    let n = 1;
    while (vault.getAbstractFileByPath(path(n))) n++;
    await vault.create(path(n), entryText(id));
  }
  /** 一覧が変わるたびに呼ぶ。続けて呼ばれた分は、まとめて 1 回にする */
  soon(gone?: Iterable<Id>): void {
    for (const id of gone ?? []) this.gone.add(id);
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      this.timer = null;
      this.last = this.last.then(() => this.sweep()).catch(() => undefined);
    }, 200);
  }
  stop(): void {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    this.gone.clear();
  }
  private async sweep(): Promise<void> {
    const s = this.service();
    const open = (): boolean => s === this.service() && s.phase() === 'unlocked';
    if (!open()) return;
    const files = await this.all();
    let stored = await s.kept();
    if (!open()) return;
    // 別の端末で捨てた物でも、入口のタブで開いて書いている間は、閉じずに残す
    const busy = new Set(this.app.workspace.getLeavesOfType(ENTRY_VIEW).map((l) => l.getViewState().state?.file));
    // 捨てた後に置き直した入口も、残す
    const doomed = files.filter(({ file, id }) => {
      const at = s.removedAt(id);
      return at !== null && (this.gone.has(id) || (file.stat.mtime < at && !busy.has(file.path)));
    });
    this.gone.clear();
    const trash = new Set(s.trash().map((i) => i.id));
    // 忘れるのは、捨てて 1 年たち、戻せなくなった物だけ。見つからないだけなら、まだ届いていないのかもしれない
    const old = (id: Id): boolean => !trash.has(id) && Date.now() - (s.removedAt(id) ?? Infinity) > YEAR;
    let kept = [...parseKept(stored).filter((k) => !old(k.id) && !doomed.some((d) => d.id === k.id && d.file.path === k.path)), ...doomed.map((d) => ({ id: d.id, path: d.file.path }))];
    const save = async (): Promise<void> => {
      const text = kept.length ? JSON.stringify(kept) : null;
      if (text === stored || !open()) return;
      await s.keep(text);
      stored = text;
    };
    // 消す前に、場所を覚える。覚えられなければ、消さない
    await save();
    let removed = 0;
    for (const { file } of doomed) {
      if (!open()) return;
      await this.app.fileManager.trashFile(file).then(() => removed++, () => undefined);
    }
    if (removed) this.notice(`ファイル一覧の入口も ${removed} 個消しました。ごみ箱から戻すと、入口も戻ります。`);
    let placed = 0;
    for (const k of kept.filter((k) => s.item(k.id))) {
      if (!open()) return;
      // 別の端末が戻した物や、前に途中まで戻した物を、二重に置かない
      if (!files.some((f) => f.id === k.id)) {
        const cut = k.path.lastIndexOf('/');
        const folder = cut > 0 && this.app.vault.getAbstractFileByPath(k.path.slice(0, cut)) ? k.path.slice(0, cut) : '';
        const done = await this.put(folder, k.path.slice(cut + 1, -EXT.length - 1), k.id).then(() => true, () => false);
        // 置けなかった物は、次にまた試す
        if (!done) continue;
        placed++;
      }
      kept = kept.filter((x) => x !== k);
      await save();
    }
    if (placed) this.notice(`ファイル一覧の入口も ${placed} 個戻しました。`);
  }
}
