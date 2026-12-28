// 項目の操作（作る・名前・移動・ごみ箱・取り込み・書き出し）。サイドバー・ノートの画面・一覧の画面で同じ物を使う。
import type { Id, ItemInfo, KinkoHost, KinkoService, MenuEntry } from '../core/api.ts';
import { importFiles } from './files.ts';
import type { ModalController } from './modal.ts';
import { displayName, el, getErrorMessage, isTextItem } from './types.ts';

export interface ActionNav {
  open(id: Id, edit?: boolean): void;
  newNote(parentId: Id | null): void;
  openMerge(id: Id): void;
  openHistory(id: Id): void;
  /** その項目を、いま開いて見ているか */
  showing?(id: Id): boolean;
  /** 開いている画面の書きかけを、全部保存する。保存できなければ投げる */
  save(): Promise<void>;
  /** ごみ箱へ移した後 */
  removed?(): void;
  /** 場所によって足す操作。例: 新しいタブで開く */
  extra?(item: ItemInfo): MenuEntry[];
}
export interface Actions {
  /** 取り込みのファイル選び。画面のどこかに置いておく。押した流れの中で開かないと、iPhone では開かない */
  picker: HTMLInputElement;
  addEntries(into: Id | null): MenuEntry[];
  itemEntries(item: ItemInfo): MenuEntry[];
  /** 金庫を変える操作を行い、失敗だけを知らせる */
  change(run: () => Promise<unknown>, done: string, failed: string): Promise<boolean>;
  chooseFiles(parentId: Id | null, accept?: string): void;
  takeFiles(parentId: Id | null, files: File[]): Promise<void>;
  move(id: Id, to: Id | null): Promise<unknown>;
  exportItem(item: ItemInfo): Promise<void>;
}

/** generation は、ロックのたびに変わる数。前の世代の非同期処理は、結果を捨てる */
export function createActions(service: KinkoService, host: KinkoHost, modal: ModalController, nav: ActionNav, generation: () => number): Actions {
  const live = (gen: number): boolean => gen === generation() && service.phase() === 'unlocked';

  const picker = el('input', 'kinko-picker');
  picker.type = 'file';
  picker.multiple = true;
  picker.tabIndex = -1;
  let pickInto: Id | null = null;
  picker.addEventListener('change', () => {
    const files = [...(picker.files ?? [])];
    picker.value = '';
    if (files.length && service.phase() === 'unlocked') void takeFiles(pickInto, files);
  });

  async function change(run: () => Promise<unknown>, done: string, failed: string): Promise<boolean> {
    const gen = generation();
    try {
      await run();
      if (!live(gen)) return false;
      if (done) host.notice(done);
      return true;
    } catch (e) {
      if (gen === generation()) host.notice(getErrorMessage(e, failed));
      return false;
    }
  }
  function chooseFiles(parentId: Id | null, accept = ''): void {
    // iPhone では、押した画面（サイドバーは別の画面）と同じ所にある部品しか、ファイル選びを開けない
    const { activeDocument: doc } = window as Window & { activeDocument?: Document };
    if (doc && picker.ownerDocument !== doc) doc.body.append(picker);
    pickInto = parentId;
    picker.accept = accept;
    picker.value = '';
    picker.click();
  }
  async function takeFiles(parentId: Id | null, files: File[]): Promise<void> {
    let made: { id: Id }[] = [];
    if (!(await change(async () => (made = await importFiles(service, parentId, files)), '', '取り込めませんでした。'))) return;
    host.notice(`${made.length} 件を取り込みました。元のファイルは消していません。`);
    if (made.length === 1) nav.open(made[0]!.id);
  }
  async function createFolder(parentId: Id | null): Promise<void> {
    const name = await modal.prompt({ title: '新規フォルダー', label: 'フォルダーの名前', confirmLabel: '作る' });
    if (name) await change(() => service.createFolder(parentId, name), '', 'フォルダーを作れませんでした。');
  }
  async function rename(item: ItemInfo): Promise<void> {
    // .md は一覧で省いているので、ここでも見せずに、保存する時に付け直す
    const shown = displayName(item);
    const ext = item.name.slice(shown.length);
    const next = await modal.prompt({ title: '名前を変更', label: '新しい名前', initialValue: shown, confirmLabel: '変更する' });
    if (next && next !== shown) await change(() => service.rename(item.id, next + (ext && !next.toLowerCase().endsWith(ext.toLowerCase()) ? ext : '')), '', '名前を変えられませんでした。');
  }
  /** 自分と、その中身。移動先に選べない */
  function family(id: Id): Set<Id> {
    const items = service.items();
    const inside = new Set<Id>([id]);
    for (let size = 0; size !== inside.size; ) {
      size = inside.size;
      for (const i of items) if (i.parentId && inside.has(i.parentId)) inside.add(i.id);
    }
    return inside;
  }
  async function move(id: Id, to: Id | null): Promise<unknown> {
    if (service.item(id)?.parentId === to || (to && family(id).has(to))) return;
    return change(() => service.move(id, to), '移動しました。', '移動できませんでした。');
  }
  async function chooseFolder(item: ItemInfo): Promise<void> {
    const gen = generation();
    const items = service.items();
    const inside = family(item.id);
    const byId = new Map(items.map((i) => [i.id, i]));
    const path = (i: ItemInfo): string => {
      const up = i.parentId ? byId.get(i.parentId) : null;
      return up ? `${path(up)} › ${i.name}` : i.name;
    };
    const folders = items
      .filter((i) => i.kind === 'folder' && !inside.has(i.id) && i.id !== item.parentId)
      .map((i) => ({ label: path(i), icon: 'folder', value: i.id as Id | null }))
      .sort((a, b) => a.label.localeCompare(b.label, 'ja', { numeric: true }));
    if (item.parentId !== null) folders.unshift({ label: '最上位', icon: 'home', value: null });
    if (!folders.length) return host.notice('移動先のフォルダーがありません。「＋」からフォルダーを作れます。');
    const to = await host.pick('移動先のフォルダー', folders);
    if (to !== undefined && live(gen)) await move(item.id, to);
  }
  async function remove(item: ItemInfo): Promise<void> {
    const days = host.settings().retentionDays;
    const ok = await modal.confirm({
      title: 'ごみ箱へ移動',
      message: item.kind === 'folder' ? `「${item.name}」を、中身ごとごみ箱へ移動します。` : `「${displayName(item)}」をごみ箱へ移動します。`,
      warning: days ? `金庫の「ごみ箱」から戻せます。${days} 日ほど過ぎると、戻せなくなります。` : '金庫の「ごみ箱」から戻せます。',
      confirmLabel: 'ごみ箱へ移動',
      danger: true,
    });
    if (!ok || service.phase() !== 'unlocked') return;
    // 書きかけを先に保存する。後から保存されると、消した物が分岐として戻ってくる
    const run = async (): Promise<void> => {
      await nav.save();
      await service.remove(item.id);
    };
    if (await change(run, 'ごみ箱へ移動しました。', '移動できませんでした。')) nav.removed?.();
  }
  async function exportItem(item: ItemInfo): Promise<void> {
    const ok = await modal.confirm({
      title: '端末へ書き出す（平文）',
      message: `「${displayName(item)}」を、暗号化を外して端末へ書き出します。`,
      warning: '書き出したファイルは、誰でも開けます。使い終わったら、端末から消してください。',
      confirmLabel: '平文のまま書き出す',
      danger: true,
    });
    if (!ok || service.phase() !== 'unlocked') return;
    await change(
      async () => {
        await nav.save();
        const data = await service.read(item.id);
        await host.exportFile(item.name, item.mime ?? 'application/octet-stream', data);
        data.fill(0);
      },
      '書き出しました。',
      '書き出せませんでした。',
    );
  }

  const addEntries = (into: Id | null): MenuEntry[] => [
    { title: into ? 'ここに新規ノート' : '新規ノート', icon: 'file-plus', run: () => nav.newNote(into) },
    { title: into ? 'ここに写真を追加' : '写真を追加', icon: 'image-plus', run: () => chooseFiles(into, 'image/*') },
    { title: into ? 'ここにファイルを取り込む' : 'ファイルを取り込む', icon: 'import', run: () => chooseFiles(into) },
    { title: into ? 'ここに新規フォルダー' : '新規フォルダー', icon: 'folder-plus', run: () => void createFolder(into) },
  ];
  function itemEntries(item: ItemInfo): MenuEntry[] {
    const now = service.item(item.id);
    if (!now) return [];
    const file = now.kind === 'file';
    const showing = nav.showing?.(now.id) ?? false;
    const extra = nav.extra?.(now) ?? [];
    return [
      ...(now.conflict ? ([{ title: '分岐を統合', icon: 'git-merge', tone: 'warn', run: () => nav.openMerge(now.id) }, 'line'] as MenuEntry[]) : []),
      ...(file ? [] : ([...addEntries(now.id), 'line'] as MenuEntry[])),
      ...(file && isTextItem(now) && !showing ? [{ title: '編集で開く', icon: 'square-pen', run: () => nav.open(now.id, true) }] : []),
      { title: '名前を変更', icon: 'pencil', run: () => void rename(now) },
      { title: 'フォルダーへ移動', icon: 'folder-input', run: () => void chooseFolder(now) },
      ...(file
        ? [
            { title: '版の履歴', icon: 'history', run: () => nav.openHistory(now.id) },
            { title: '端末へ書き出す（平文）', icon: 'share', run: () => void exportItem(now) },
          ]
        : []),
      ...extra,
      'line',
      { title: 'ごみ箱へ移動', icon: 'trash-2', tone: 'danger', run: () => void remove(now) },
    ];
  }

  return { picker, addEntries, itemEntries, change, chooseFiles, takeFiles, move, exportItem };
}
