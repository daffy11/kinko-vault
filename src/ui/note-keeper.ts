// 別の項目へ移ったノートを、書きかけの保存が終わるまで、裏で生かしておく。
// 保存を待たずに次を見せるため。保存も退避もできなければ持ち続け、ロックを止める（中身を失わない）。
import type { Id, KinkoHost } from '../core/api.ts';
import type { NoteViewHandle } from './note-view.ts';
import { wipeEl } from './types.ts';

export interface KeptNote {
  /** ノートの画面を入れてある箱。ノートごとに 1 つ */
  box: HTMLElement;
  view: NoteViewHandle;
}
export interface NoteKeeper {
  /** 画面から外す。書きかけが無ければ、その場で片付ける */
  leave(note: KeptNote): void;
  /** まだ裏にあるノートを、続きから見せるために取り出す */
  take(id: Id): KeptNote | null;
  flush(orStash?: boolean): Promise<void>;
  /** ロックした時。平文を、同期的に全部捨てる */
  wipe(): void;
}

export function createNoteKeeper(host: KinkoHost): NoteKeeper {
  const kept = new Set<KeptNote>();
  const drop = (note: KeptNote): void => {
    wipeEl(note.box);
    note.view.destroy();
  };
  return {
    leave(note) {
      note.box.remove();
      if (!note.view.dirty()) return drop(note);
      kept.add(note);
      note.view
        .flush()
        .catch(() => note.view.flush(true))
        .then(
          () => kept.delete(note) && drop(note),
          () => kept.has(note) && host.notice('書きかけを保存できず、この端末にも残せませんでした。元のノートを開くと、続きが出ます。'),
        );
    },
    take(id) {
      for (const note of kept)
        if (note.view.itemId() === id) {
          kept.delete(note);
          return note;
        }
      return null;
    },
    async flush(orStash) {
      await Promise.all([...kept].map((note) => note.view.flush(orStash)));
    },
    wipe() {
      for (const note of kept) drop(note);
      kept.clear();
    },
  };
}
