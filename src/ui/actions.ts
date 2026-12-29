// 項目の操作（作る・名前・移動・ごみ箱・取り込み・書き出し）。サイドバー・ノートの画面・一覧の画面で同じ物を使う。
import type { Id, ItemInfo, KinkoHost, KinkoService, MenuEntry, UiCommand } from '../core/api.ts';
import { freeName, importFiles, skippedNote } from './files.ts';
import type { ModalController } from './modal.ts';
import { TEMPLATES, templateText } from './templates.ts';
import { displayName, el, getErrorMessage, isTextItem } from './types.ts';

export interface ActionNav {
  open(id: Id, edit?: boolean): void;
  newNote(parentId: Id | null): void;
  openMerge(id: Id): void;
  openHistory(id: Id): void;
  /** 開いている画面の書きかけを、全部保存する。保存できなければ投げる */
  save(): Promise<void>;
  /** ごみ箱へ移した後 */
  removed?(): void;
  openTab?(id: Id): void;
  /** 普段のフォルダーに、項目を開くための小さなファイルを置く */
  putEntry?(item: ItemInfo): void;
}
/** 開いているノートの操作。mode が null なら、閲覧と編集の別が無い（Markdown でない）。run に無い操作は、いま使えない */
export interface NoteActs {
  mode: 'read' | 'edit' | null;
  run: Partial<Record<UiCommand, () => void>>;
}
/** ロック中の「…」。mode は、解除した時に開く形 */
export interface Later {
  mode: 'read' | 'edit';
  run(key: string): void;
}
export interface Actions {
  /** 取り込みのファイル選び。画面のどこかに置いておく。押した流れの中で開かないと、iPhone では開かない */
  picker: HTMLInputElement;
  addEntries(into: Id | null): MenuEntry[];
  /** 項目名だけを並べたノートを選んで作り、書ける形で開く */
  fromTemplate(into: Id | null): Promise<void>;
  /** 一覧の項目の、長押し（右クリック） */
  itemEntries(item: ItemInfo): MenuEntry[];
  /**
   * 開いている画面の「…」。並びと数は、いつ・何を開いていても同じ。item は、まだ保存していないノートでは null、note は、ノート以外では null。
   * later はロック中に渡す。どの操作も押せる形で並べ、押した操作の名前を渡す
   */
  hereEntries(item: ItemInfo | null, note: NoteActs | null, later?: Later): MenuEntry[];
  /** 金庫を変える操作を行い、失敗だけを知らせる */
  change(run: () => Promise<unknown>, done: string | (() => string), failed: string): Promise<boolean>;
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
    if (files.length) void takeFiles(pickInto, files);
  });

  async function change(run: () => Promise<unknown>, done: string | (() => string), failed: string): Promise<boolean> {
    const gen = generation();
    try {
      await run();
      if (!live(gen)) return false;
      const said = typeof done === 'string' ? done : done();
      if (said) host.notice(said);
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
    if (service.phase() !== 'unlocked') return host.notice('金庫がロックされたため、取り込みませんでした。解除して、もう一度選んでください。');
    let made: { id: Id }[];
    let n = 0;
    const skipped: string[] = [];
    try {
      made = await importFiles(service, parentId, files, { each: () => (n++, host.active?.()), skip: (name) => skipped.push(name) });
    } catch (e) {
      const why = service.phase() === 'unlocked' ? getErrorMessage(e, '') : '金庫がロックされました。';
      return host.notice(`${files.length} 件のうち ${n} 件を取り込んだ所で止まりました。${why}残りは、もう一度選んでください。`);
    }
    if (service.phase() !== 'unlocked') return;
    if (made.length) host.notice(`${made.length} 件を取り込みました。元のファイルは消していません。`);
    if (skipped.length) host.notice(skippedNote(skipped));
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
    const ids = family(item.id);
    const doors = (await host.entries?.count(ids).catch(() => 0)) ?? 0;
    if (service.phase() !== 'unlocked') return;
    const ok = await modal.confirm({
      title: 'ごみ箱へ移動',
      message: (item.kind === 'folder' ? `「${item.name}」を、中身ごとごみ箱へ移動します。` : `「${displayName(item)}」をごみ箱へ移動します。`) + (doors ? `ファイル一覧の入口 ${doors} 個も消えます。` : ''),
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
    if (!(await change(run, 'ごみ箱へ移動しました。', '移動できませんでした。'))) return;
    host.entries?.removed(ids);
    nav.removed?.();
  }
  async function fromTemplate(into: Id | null): Promise<void> {
    const gen = generation();
    const picked = await host.pick('どんなノートを作りますか', TEMPLATES.map((t) => ({ label: t.name, icon: t.icon, value: t })));
    if (!picked || !live(gen)) return;
    let id: Id | null = null;
    const made = await change(async () => (id = await service.createFile(into, freeName(service, into, `${picked.name}.md`), 'text/markdown', new TextEncoder().encode(templateText(picked.rows)))), '', 'ノートを作れませんでした。');
    if (made && id) nav.open(id, true);
  }
  async function duplicate(item: ItemInfo): Promise<void> {
    let id: Id | null = null;
    const run = async (): Promise<void> => {
      await nav.save();
      const now = service.item(item.id) ?? item;
      const stem = displayName(now);
      const data = await service.read(now.id);
      // 拡張子のある物は、その前に付ける
      const dot = stem === now.name ? now.name.lastIndexOf('.') : stem.length;
      const cut = dot > 0 ? dot : now.name.length;
      id = await service.createFile(now.parentId, freeName(service, now.parentId, `${now.name.slice(0, cut)} のコピー${now.name.slice(cut)}`), now.mime, data);
      data.fill(0);
    };
    if ((await change(run, '複製を作りました。', '複製を作れませんでした。')) && id) nav.open(id);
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
    let sent = false;
    await change(
      async () => {
        await nav.save();
        const data = await service.read(item.id);
        sent = await host.exportFile(item.name, item.mime ?? 'application/octet-stream', data).finally(() => data.fill(0));
      },
      () => (sent ? '書き出しました。' : ''),
      '書き出せませんでした。',
    );
  }

  const addEntries = (into: Id | null): MenuEntry[] => [
    { title: '新規ノート', icon: 'file-plus', run: () => nav.newNote(into) },
    { title: 'ひな形から作る…', icon: 'layout-template', run: () => void fromTemplate(into) },
    { title: '写真を追加', icon: 'image-plus', run: () => chooseFiles(into, 'image/*') },
    { title: 'ファイルを取り込む', icon: 'import', run: () => chooseFiles(into) },
    { title: '新規フォルダー', icon: 'folder-plus', run: () => void createFolder(into) },
  ];
  // 項目の並びと数は、いつ開いても変えない。いま使えない物は薄くし、わけを見出しに書く
  type Act = [key: string, title: string, icon: string, run: (item: ItemInfo) => void];
  const act = (key: string, title: string, icon: string, run: (() => void) | null | undefined): MenuEntry => (run ? { key, title, icon, run } : { key, title, icon, disabled: true });
  /** why は、使えない時に見出しへ添えるわけ */
  function common(item: ItemInfo | null, file: boolean, why = '', later?: Later): MenuEntry[] {
    const one = ([key, title, icon, run]: Act): MenuEntry => act(key, title, icon, later ? () => later.run(key) : item && (() => run(item)));
    const all = (acts: (Act | false | undefined)[]): MenuEntry[] => acts.flatMap((a) => (a ? [one(a)] : []));
    return [
      { heading: `整理${why}` },
      ...all([
        ['rename', '名前を変更', 'pencil', (i) => void rename(i)],
        ['move', 'フォルダーへ移動…', 'folder-input', (i) => void chooseFolder(i)],
        file && ['duplicate', '複製を作る', 'copy', (i) => void duplicate(i)],
        file && nav.putEntry && ['entry', 'ファイル一覧に入口を置く…', 'door-open', nav.putEntry],
      ]),
      ...(file
        ? [
            { heading: `履歴と書き出し${why}` },
            ...all([
              ['history', '以前の版を見る・戻す', 'history', (i) => nav.openHistory(i.id)],
              ['export', '暗号化を外して書き出す…', 'share', (i) => void exportItem(i)],
            ]),
          ]
        : []),
      'line',
      { ...(one(['remove', 'ごみ箱へ移動', 'trash-2', (i) => void remove(i)]) as Extract<MenuEntry, { title: string }>), tone: 'danger' },
    ];
  }
  function itemEntries(item: ItemInfo): MenuEntry[] {
    const now = service.item(item.id);
    if (!now) return [];
    const { openTab } = nav;
    if (now.kind === 'folder') return [{ heading: 'この中に追加' }, ...addEntries(now.id), ...common(now, false)];
    const text = isTextItem(now);
    return [
      ...(now.conflict ? [{ title: '2 つに分かれた版を統合', icon: 'git-merge', tone: 'warn' as const, run: () => nav.openMerge(now.id) }] : []),
      ...(text || openTab ? [{ heading: '開く' }] : []),
      ...(text ? [{ title: '編集で開く', icon: 'square-pen', run: () => nav.open(now.id, true) }] : []),
      ...(openTab ? [{ title: '新しいタブで開く', icon: 'file-plus-2', run: () => openTab(now.id) }] : []),
      ...common(now, true),
    ];
  }
  function hereEntries(item: ItemInfo | null, note: NoteActs | null, later?: Later): MenuEntry[] {
    const now = later ? null : item && service.item(item.id);
    const does = (command: UiCommand, title: string, icon: string): MenuEntry => act(command, title, icon, later ? () => later.run(command) : note?.run[command]);
    const why = later ? '（解除してから行います）' : !note ? (now ? '（ノートで使えます）' : '') : note.run.find ? '' : '（読み込めると使えます）';
    // 分かれた版の統合は、画面の上の帯にある
    return [
      { heading: `見る・書く${why}` },
      (later ?? note)?.mode === 'edit' ? does('toggle-mode', '閲覧に切り替える', 'book-open') : does('toggle-mode', '編集に切り替える', 'square-pen'),
      does('find', 'ページ内を検索', 'text-search'),
      does('insert-secret', '秘密の値の欄を入れる', 'key-round'),
      does('make-password', 'パスワードを作る…', 'dices'),
      ...common(now, true, !later && !now && note ? '（保存後に使えます）' : '', later),
    ];
  }

  return { picker, addEntries, fromTemplate, itemEntries, hereEntries, change, chooseFiles, takeFiles, move, exportItem };
}
