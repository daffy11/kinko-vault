import type { CopyEnd, KinkoHost, KinkoService, KinkoUi, MenuEntry } from '../../src/core/api.ts';
import type { KdfParams } from '../../src/core/crypto.ts';
import { sodiumKdf } from '../../src/core/kdf.ts';
import { createKinkoService } from '../../src/core/service.ts';
import { MemoryLocalState, MemoryStorage } from '../../src/core/storage.ts';
import { mountAuthView } from '../../src/ui/auth-view.ts';
import { mountKinko } from '../../src/ui/index.ts';
import { createItemScreen, type ItemScreen } from '../../src/ui/item-view.ts';
import { createOwnEditor } from '../../src/ui/own-editor.ts';
import { mountSearchSection } from '../../src/ui/search-section.ts';
import { mountTree } from '../../src/ui/tree.ts';
import { makeSamplePdf, makeSamplePng, makeSampleWav } from './fixtures.ts';
import { setHarnessIcon } from './icons.ts';

const DEMO_PW = 'correct horse battery staple';
const DEMO_PW2 = 'autumn river lantern pocket 2026';
const LIGHT_KDF: KdfParams = { v: 19, m_kib: 19456, t: 1, p: 1 };

interface DevicePair {
  storage: MemoryStorage;
  local: MemoryLocalState;
  service: KinkoService;
}

function syncMissingFiles(a: MemoryStorage, b: MemoryStorage): void {
  for (const [k, v] of a.files) {
    if (!b.files.has(k)) b.files.set(k, v);
  }
  for (const [k, v] of b.files) {
    if (!a.files.has(k)) a.files.set(k, v);
  }
}

let clockMs = 1_776_000_000_000;
function nextClock(): number {
  clockMs += 60_000;
  return clockMs;
}

async function createDevice(initialFiles?: Map<string, Uint8Array>): Promise<DevicePair> {
  const storage = new MemoryStorage(initialFiles ? new Map(initialFiles) : undefined);
  const local = new MemoryLocalState();
  const service = await createKinkoService({
    storage,
    local,
    kdf: sodiumKdf,
    kdfParams: LIGHT_KDF,
    now: nextClock,
  });
  return { storage, local, service };
}

interface HarnessController {
  ready: Promise<void>;
  demoPassword: string;
  demoPassword2: string;
  getService(): KinkoService;
  getUi(): KinkoUi;
  getPhase(): string;
  setTheme(theme: 'light' | 'dark'): void;
  setCover(on: boolean): void;
  openItemByName(name: string): boolean;
  /** 無ければ作る */
  addNote(name: string, text: string): Promise<void>;
  openSettings(): void;
  /** 解除の窓（main.ts の unlock と同じ組み方） */
  openUnlock(): void;
  getLastNotice(): string;
  getAllNotices(): string[];
  clearNotices(): void;
  closePopups(): void;
  getLastExternalUrl(): string;
  getLastExport(): { name: string; mime: string; size: number } | null;
  getClipboardText(): string;
  /** 時間が過ぎて、コピーした値が消えた事にする */
  endClipboard(result: CopyEnd): void;
  pushRemoteEdit(itemName: string, newText: string): Promise<void>;
  runReencryptAndOldEpochScenario(): Promise<void>;
  triggerRollbackScenario(): Promise<void>;
}

declare global {
  interface Window {
    __kinkoHarness?: HarnessController;
  }
}

async function boot(): Promise<void> {
  const params = new URLSearchParams(window.location.search);
  const initialTheme = params.get('theme') === 'dark' ? 'dark' : 'light';
  const mobile = params.get('mobile') === '1';
  const scenario = params.get('scenario') ?? 'demo';
  const showDevBar = params.get('devtools') === '1';

  const setTheme = (theme: 'light' | 'dark') => {
    document.documentElement.classList.toggle('theme-dark', theme === 'dark');
    document.documentElement.classList.toggle('theme-light', theme === 'light');
  };
  setTheme(initialTheme);

  let lastNotice = '';
  const allNotices: string[] = [];
  let lastExternalUrl = '';
  let lastExport: { name: string; mime: string; size: number } | null = null;
  let clipboardText = '';
  let toastTimer: number | null = null;

  const toastEl = document.getElementById('harness-toast');
  function showToast(msg: string): void {
    lastNotice = msg;
    allNotices.push(msg);
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.classList.add('is-shown');
    if (toastTimer !== null) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      toastEl.classList.remove('is-shown');
    }, 2600);
  }

  let pdfjsCache: unknown = null;
  let endCopy: ((result: CopyEnd) => void) | null = null;
  const popups = new Set<HTMLElement>();
  const sheets = new Set<() => void>();
  const closePopups = (): void => {
    for (const p of popups) p.remove();
    popups.clear();
  };
  function popup(cls: string): HTMLElement {
    closePopups();
    const box = document.createElement('div');
    box.className = cls;
    popups.add(box);
    document.body.append(box);
    return box;
  }
  document.addEventListener(
    'pointerdown',
    (e) => {
      if (popups.size && ![...popups].some((p) => p.contains(e.target as Node))) closePopups();
    },
    true,
  );
  function menu(at: MouseEvent | HTMLElement, entries: MenuEntry[]): void {
    const box = popup('menu');
    for (const e of entries) {
      const row = document.createElement('div');
      box.append(row);
      if (e === 'line') {
        row.className = 'menu-separator';
        continue;
      }
      if ('heading' in e) {
        row.className = 'menu-item is-label';
        row.textContent = e.heading;
        continue;
      }
      row.className = `menu-item tappable${e.tone === 'danger' ? ' is-warning' : ''}${e.disabled ? ' is-disabled' : ''}`;
      const icon = document.createElement('div');
      icon.className = 'menu-item-icon';
      setHarnessIcon(icon, e.icon);
      const title = document.createElement('div');
      title.className = 'menu-item-title';
      title.textContent = e.title;
      row.append(icon, title);
      if (e.checked) {
        const check = document.createElement('div');
        check.className = 'menu-item-icon mod-checked';
        setHarnessIcon(check, 'check');
        row.append(check);
      }
      if (!e.disabled)
        row.addEventListener('click', () => {
          closePopups();
          e.run?.();
        });
    }
    const r = at instanceof MouseEvent ? { right: at.clientX + box.offsetWidth, bottom: at.clientY } : at.getBoundingClientRect();
    box.style.left = `${Math.max(4, r.right - box.offsetWidth)}px`;
    box.style.top = `${Math.max(4, Math.min(r.bottom + 2, innerHeight - box.offsetHeight - 4))}px`;
  }

  const host: KinkoHost = {
    mobile,
    settings: () => ({ idleMinutes: 5, hideSeconds: 60, retentionDays: 30, openIn: params.get('open') === 'read' ? 'read' : 'edit' }),
    notice: showToast,
    async copySecret(text) {
      clipboardText = text;
      endCopy?.('changed');
      const end = new Promise<CopyEnd>((done) => (endCopy = done));
      return { seconds: mobile ? 0 : 30, end };
    },
    menu,
    pick: (placeholder, options) =>
      new Promise((done) => {
        const box = popup('prompt');
        const input = document.createElement('input');
        input.type = 'text';
        input.placeholder = placeholder;
        box.append(input);
        for (const o of options) {
          const row = document.createElement('div');
          row.className = 'suggestion-item';
          row.textContent = o.label;
          row.addEventListener('click', () => {
            closePopups();
            done(o.value);
          });
          box.append(row);
        }
      }),
    sheet({ title, onClose }) {
      // Obsidian の Modal と同じ入れ子とクラス名
      const container = document.createElement('div');
      container.className = 'modal-container mod-dim kinko-sheet-space';
      const bg = document.createElement('div');
      bg.className = 'modal-bg';
      const modal = document.createElement('div');
      modal.className = 'modal kinko-sheet';
      const x = document.createElement('div');
      x.className = 'modal-header-button mod-raised clickable-icon';
      x.setAttribute('aria-label', '閉じる');
      setHarnessIcon(x, 'x');
      const header = document.createElement('div');
      header.className = 'modal-header';
      const titleEl = document.createElement('div');
      titleEl.className = 'modal-title';
      titleEl.textContent = title;
      header.append(titleEl);
      const contentEl = document.createElement('div');
      contentEl.className = 'modal-content';
      const body = document.createElement('div');
      body.className = `kinko-root${mobile ? ' kinko-is-mobile' : ''}`;
      contentEl.append(body);
      modal.append(x, header, contentEl);
      container.append(bg, modal);
      document.body.append(container);
      const onKey = (e: KeyboardEvent): void => void (e.key === 'Escape' && close());
      let open = true;
      const close = (): void => {
        if (!open) return;
        open = false;
        document.removeEventListener('keydown', onKey, true);
        sheets.delete(close);
        container.remove();
        onClose();
      };
      sheets.add(close);
      document.addEventListener('keydown', onKey, true);
      x.addEventListener('click', close);
      bg.addEventListener('click', close);
      return { body, close };
    },
    closePopups() {
      closePopups();
      for (const close of [...sheets]) close();
    },
    showLock(onLock) {
      const actions = document.querySelector('.view-actions');
      if (!actions) return false;
      actions.replaceChildren();
      if (onLock) {
        const b = document.createElement('button');
        b.className = 'clickable-icon view-action';
        b.setAttribute('aria-label', '金庫をロック');
        setHarnessIcon(b, 'lock');
        b.addEventListener('click', onLock);
        actions.append(b);
      }
      return true;
    },
    // ?editor=native: 中身は自前の編集欄のまま、入れ子とクラス名だけを、本体の編集部品と同じにする（余白の規則を試すため）
    createEditor(parent, options) {
      if (params.get('editor') !== 'native') return null;
      const made = createOwnEditor(parent, options, { ...host, mobile: false });
      const box = parent.querySelector<HTMLElement>('.kinko-own-editor')!;
      const source = document.createElement('div');
      source.className = 'markdown-source-view cm-s-obsidian mod-cm6 is-live-preview';
      box.className = 'kinko-obsidian-editor';
      source.append(...box.childNodes);
      box.append(source);
      Object.assign(source.querySelector<HTMLElement>('.cm-scroller')!.style, { flexWrap: 'wrap', alignContent: 'flex-start' });
      source.querySelector<HTMLElement>('.kinko-head-slot')!.style.flex = '0 0 100%';
      source.querySelector<HTMLElement>('.cm-content')!.style.cssText += ';width:100%;flex:0 0 100% !important';
      return made;
    },
    async exportFile(name: string, mime: string, data: Uint8Array): Promise<boolean> {
      lastExport = { name, mime, size: data.byteLength };
      return true;
    },
    openExternal(url: string): void {
      lastExternalUrl = url;
      showToast(`外部リンクを開きます: ${url}`);
    },
    async loadPdfJs(): Promise<unknown> {
      if (pdfjsCache) return pdfjsCache;
      const pdfUrl = '/pdfjs/pdf.mjs';
      const mod = (await import(/* @vite-ignore */ pdfUrl)) as {
        GlobalWorkerOptions?: { workerSrc: string };
      };
      if (mod.GlobalWorkerOptions) {
        mod.GlobalWorkerOptions.workerSrc = '/pdfjs/pdf.worker.mjs';
      }
      pdfjsCache = mod;
      return mod;
    },
    setIcon: setHarnessIcon,
  };

  const devA = await createDevice();
  let devB: DevicePair | null = null;
  let sampleNoteId: string | null = null;

  const enc = new TextEncoder();

  if (scenario === 'missing') {
    await devA.service.create(DEMO_PW);
    devA.service.lock();
    devA.storage.files.clear();
    await devA.service.refresh();
  } else if (scenario === 'absent') {
    // そのまま未作成状態
  } else {
    // 実中核で金庫を作成し、各種データを構築する
    await devA.service.create(DEMO_PW);

    if (scenario !== 'minimal') {
      const personalDir = await devA.service.createFolder(null, '個人メモ');
      const docsDir = await devA.service.createFolder(null, '証明書・資料');
      const subDir = await devA.service.createFolder(docsDir, '契約');

      // 画像・PDF・音声・汎用バイナリ
      await devA.service.createFile(docsDir, 'パスポート写し.png', 'image/png', makeSamplePng());
      await devA.service.createFile(subDir, '賃貸契約書サンプル.pdf', 'application/pdf', makeSamplePdf());
      await devA.service.createFile(docsDir, '音声メモ.wav', 'audio/wav', makeSampleWav());
      await devA.service.createFile(
        docsDir,
        '秘密鍵バックアップ.bin',
        'application/octet-stream',
        Uint8Array.from({ length: 4096 }, (_, i) => (i * 17) & 0xff),
      );

      // 複数版の履歴があるノート
      const checklistId = await devA.service.createFile(
        personalDir,
        '移行チェックリスト.md',
        'text/markdown',
        enc.encode('# 移行チェックリスト\n\n- [ ] パスフレーズを控える\n- [ ] 端末 A で同期確認\n'),
      );
      const rev1 = devA.service.item(checklistId)!.revId;
      await devA.service.write(
        checklistId,
        rev1,
        enc.encode('# 移行チェックリスト\n\n- [x] パスフレーズを控える\n- [x] 端末 A で同期確認\n- [ ] 端末 B で復号テスト\n'),
      );

      // 長い名前のノート（レイアウト崩れ確認用）
      await devA.service.createFile(
        personalDir,
        'とても長いファイル名でも一覧や見出しがはみ出さずに省略表示されるか確認するメモ_2026年度版.md',
        'text/markdown',
        enc.encode('# 長い名前の表示確認\n\n狭い画面でも崩れずに読めることを確かめます。\n'),
      );

      // プレビュー・埋め込み・外部画像遮断・secret カード検証用ノート
      const richMarkdown = [
        '# アカウントと秘密メモ',
        '',
        '#銀行 #認証 関連ノート: [[移行チェックリスト]] ／ [公式サイト](https://example.org)',
        '',
        '## 認証情報（secret ブロック）',
        '',
        '```secret',
        '銀行ログインID: kinko-user-2026',
        'ワンタイム復旧コード: X9K2-M7P4-Q8R1-Z5T3',
        'APIトークン: demo-token-998877665544',
        '```',
        '',
        '## 金庫内の画像埋め込み',
        '',
        '![[パスポート写し.png]]',
        '',
        '## 外部画像の遮断テスト',
        '',
        '![](https://example.com/external-tracker.png)',
        '',
        '> このメモの平文は Kinko Vault 画面内だけで復号され、Obsidian の標準検索には渡されません。',
      ].join('\n');

      sampleNoteId = await devA.service.createFile(
        personalDir,
        'アカウントと秘密メモ.md',
        'text/markdown',
        enc.encode(richMarkdown),
      );

      // ゴミ箱用の項目
      const trashId = await devA.service.createFile(
        personalDir,
        '古い下書き.md',
        'text/markdown',
        enc.encode('削除済みテスト項目'),
      );
      await devA.service.remove(trashId);

      // 端末 B を同期して分岐・迷子・同期待ちを本物の中核で作る
      devB = await createDevice(devA.storage.files);
      await devB.service.unlock(DEMO_PW);

      // 分岐するノート
      const sharedId = await devA.service.createFile(
        personalDir,
        '共同編集メモ.md',
        'text/markdown',
        enc.encode('# 緊急連絡先\n\n第一連絡先: 03-0000-1111\n備考: 初期メモ\n'),
      );
      syncMissingFiles(devA.storage, devB.storage);
      await devB.service.refresh();

      // 端末 A と端末 B が同じ元版から別々に編集
      const revA0 = devA.service.item(sharedId)!.revId;
      const revB0 = devB.service.item(sharedId)!.revId;
      await devA.service.write(
        sharedId,
        revA0,
        enc.encode('# 緊急連絡先\n\n第一連絡先: 03-0000-2222（端末Aで更新）\n備考: 初期メモ\n'),
      );
      await devB.service.write(
        sharedId,
        revB0,
        enc.encode('# 緊急連絡先\n\n第一連絡先: 03-0000-3333（端末Bで更新）\n備考: 休日窓口を追加\n'),
      );

      // 迷子項目: 端末 A がフォルダーを削除、端末 B がそのフォルダー内にファイル作成
      const tempFolder = await devA.service.createFolder(null, '一時フォルダー');
      syncMissingFiles(devA.storage, devB.storage);
      await devB.service.refresh();
      await devA.service.remove(tempFolder);
      await devB.service.createFile(tempFolder, '迷子になったメモ.md', 'text/markdown', enc.encode('親が消えた項目'));

      // 同期（分岐と迷子を反映）
      syncMissingFiles(devA.storage, devB.storage);
      await devA.service.refresh();
      await devB.service.refresh();

      // 同期待ち項目: 端末 B が作ったファイルの meta だけを A に写し、data を欠落させる
      await devB.service.createFile(
        docsDir,
        '同期待ちファイル.bin',
        'application/octet-stream',
        Uint8Array.from({ length: 2048 }, (_, i) => i & 0xff),
      );
      for (const [path, raw] of devB.storage.files) {
        if (!devA.storage.files.has(path) && !path.includes('/data/')) {
          devA.storage.files.set(path, raw);
        }
      }
      await devA.service.refresh();

      if (scenario === 'reencrypt') {
        // 同期待ちファイルの data も揃えてから本物の全再暗号化＋旧世代変更の警告を発生させる
        syncMissingFiles(devA.storage, devB.storage);
        await devA.service.refresh();
        await devB.service.write(
          sampleNoteId,
          devB.service.item(sampleNoteId)!.revId,
          enc.encode(`${richMarkdown}\n\n旧世代の端末 B からの追記`),
        );
        await devA.service.reencryptAll(DEMO_PW, DEMO_PW2);
        syncMissingFiles(devA.storage, devB.storage);
        await devA.service.refresh();
      } else if (scenario === 'locked') {
        devA.service.lock();
      }
    }
  }

  const appEl = document.getElementById('app');
  if (!appEl) throw new Error('#app が見つかりません');

  const ui = params.get('view') === 'tab' ? await mountTab() : mountKinko(appEl, devA.service, host);

  /** 普段のタブで開いた画面と、サイドバーの木・標準の検索の欄（#side と #find があれば） */
  async function mountTab(): Promise<KinkoUi> {
    const { service } = devA;
    const unlock = (): void => void service.unlock(DEMO_PW);
    const named = (name: string): string | undefined => service.items().find((i) => i.name === name)?.id;
    // 作っている途中にも changed が来る
    let made: ItemScreen | null = null;
    const screen: ItemScreen = createItemScreen(appEl!, service, host, {
      unlock,
      open: (id) => void screen.show({ id }),
      openTag: () => undefined,
      exportItem: () => undefined,
      changed: () => document.querySelector('.view-header-title')?.replaceChildren(made?.title() || '金庫'),
    });
    made = screen;
    const side = document.getElementById('side');
    if (side) {
      const box = document.createElement('div');
      box.className = `kinko-tree${mobile ? ' kinko-is-mobile' : ''}`;
      side.prepend(box);
      const tree = mountTree(box, service, host, { open: true, expanded: new Set() }, {
        open: (id) => void screen.show({ id }),
        itemMenu: (item, at) => host.menu(at, [{ title: `操作: ${item.name}`, icon: 'pencil' }]),
        rootMenu: (at) => host.menu(at, [{ title: '新規ノート', icon: 'file-plus', run: () => void screen.show({ parentId: null, name: '' }) }]),
        addMenu: (at) => host.menu(at, [{ title: '新規ノート', icon: 'file-plus', run: () => void screen.show({ parentId: null, name: '' }) }]),
        unlock,
        lock: () => service.lock(),
        importFiles: () => undefined,
        move: (id, to) => void service.move(id, to),
        sort: () => 'alphabetical',
        resized: () => undefined,
      });
      service.on((ev) => ev.type !== 'progress' && tree.refresh());
    }
    const find = document.getElementById('find');
    if (find) {
      const input = document.createElement('input');
      input.type = 'search';
      input.setAttribute('aria-label', '標準の検索');
      const box = document.createElement('div');
      box.className = `kinko-search-section${mobile ? ' kinko-is-mobile' : ''}`;
      find.append(input, box);
      const section = mountSearchSection(box, service, host, { open: (id) => void screen.show({ id }), unlock });
      input.addEventListener('input', () => section.search(input.value));
    }
    const first = params.get('item') ?? 'アカウントと秘密メモ.md';
    const id = service.phase() === 'unlocked' ? named(first) : undefined;
    if (id) await screen.show({ id });
    return screen;
  }

  if (showDevBar) {
    const bar = document.getElementById('harness-bar');
    if (bar) {
      bar.classList.add('is-visible');
      const lightBtn = document.createElement('button');
      lightBtn.textContent = '明テーマ';
      lightBtn.onclick = () => setTheme('light');
      const darkBtn = document.createElement('button');
      darkBtn.textContent = '暗テーマ';
      darkBtn.onclick = () => setTheme('dark');
      const coverOn = document.createElement('button');
      coverOn.textContent = '覆い ON';
      coverOn.onclick = () => ui.cover(true);
      const coverOff = document.createElement('button');
      coverOff.textContent = '覆い OFF';
      coverOff.onclick = () => ui.cover(false);
      bar.append(lightBtn, darkBtn, coverOn, coverOff);
    }
  }

  const controller: HarnessController = {
    ready: Promise.resolve(),
    demoPassword: DEMO_PW,
    demoPassword2: DEMO_PW2,
    getService: () => devA.service,
    getUi: () => ui,
    getPhase: () => devA.service.phase(),
    setTheme,
    setCover: (on) => ui.cover(on),
    openItemByName(name: string): boolean {
      const found = devA.service.items().find((it) => it.name === name);
      if (!found) return false;
      ui.open(found.id);
      return true;
    },
    async addNote(name, text) {
      if (!devA.service.items().some((i) => i.name === name)) await devA.service.createFile(null, name, 'text/markdown', enc.encode(text));
    },
    openUnlock(): void {
      const { service } = devA;
      const phase = service.phase() === 'absent' ? 'absent' : 'locked';
      const sheet = host.sheet({ title: phase === 'absent' ? '金庫を作る' : '金庫を開く', onClose: () => auth.destroy() });
      sheet.body.closest('.modal')!.classList.add('kinko-unlock', ...(phase === 'absent' ? ['mod-create'] : []));
      const auth = mountAuthView(sheet.body, phase, service, host, () => 0, true);
    },
    openSettings(): void {
      document.querySelector<HTMLElement>('.kinko-more')?.click();
      [...document.querySelectorAll<HTMLElement>('.menu-item')].find((m) => m.textContent?.startsWith('金庫の設定'))?.click();
    },
    getLastNotice: () => lastNotice,
    getAllNotices: () => allNotices.slice(),
    clearNotices: () => {
      allNotices.length = 0;
    },
    closePopups,
    getLastExternalUrl: () => lastExternalUrl,
    getLastExport: () => lastExport,
    getClipboardText: () => clipboardText,
    endClipboard(result) {
      if (result === 'cleared') clipboardText = '';
      endCopy?.(result);
      endCopy = null;
    },
    async pushRemoteEdit(itemName: string, newText: string): Promise<void> {
      if (!devB) throw new Error('devB が初期化されていません');
      syncMissingFiles(devA.storage, devB.storage);
      await devB.service.refresh();
      const target = devB.service.items().find((it) => it.name === itemName);
      if (!target) throw new Error(`remote item not found: ${itemName}`);
      await devB.service.write(target.id, target.revId, enc.encode(newText));
      syncMissingFiles(devA.storage, devB.storage);
      await devA.service.refresh();
    },
    async runReencryptAndOldEpochScenario(): Promise<void> {
      if (!devB) return;
      syncMissingFiles(devA.storage, devB.storage);
      await devA.service.refresh();
      const target = devA.service.items().find((it) => it.name === 'アカウントと秘密メモ.md');
      if (target) {
        const bRev = devB.service.item(target.id)?.revId;
        if (bRev) {
          await devB.service.write(target.id, bRev, enc.encode('# 旧世代の端末 B で書いた変更\n'));
        }
      }
      await devA.service.reencryptAll(DEMO_PW, DEMO_PW2);
      syncMissingFiles(devA.storage, devB.storage);
      await devA.service.refresh();
    },
    async triggerRollbackScenario(): Promise<void> {
      // 現在のストレージから最新の meta ファイルを 1 つ隠して refresh することで本物の rollback 警告を出す
      const id = await devA.service.createFile(null, 'ロールバック確認.md', 'text/markdown', enc.encode('v1'));
      const r1 = devA.service.item(id)!.revId;
      const beforeKeys = new Set(devA.storage.files.keys());
      await devA.service.write(id, r1, enc.encode('v2'));
      for (const k of [...devA.storage.files.keys()]) {
        if (!beforeKeys.has(k)) {
          devA.storage.files.delete(k);
        }
      }
      await devA.service.refresh();
    },
  };

  window.__kinkoHarness = controller;
}

void boot();
