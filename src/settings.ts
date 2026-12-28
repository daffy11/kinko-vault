import { Platform, PluginSettingTab, Setting, normalizePath, type App } from 'obsidian';
import type KinkoPlugin from './main.ts';

export interface KinkoSettings {
  folder: string;
  idleMinutes: number;
  hideSeconds: number;
  clipboardSeconds: number;
  retentionDays: number;
  /** Obsidian の編集部品を使う。使えない版では、自動で自前の編集欄になる */
  nativeEditor: boolean;
}
export const DEFAULTS: KinkoSettings = { folder: 'Kinko', idleMinutes: 5, hideSeconds: 60, clipboardSeconds: 30, retentionDays: 30, nativeEditor: true };
type NumberKey = 'idleMinutes' | 'hideSeconds' | 'clipboardSeconds' | 'retentionDays';
const LIMITS: Record<NumberKey, [number, number]> = { idleMinutes: [1, 240], hideSeconds: [0, 3600], clipboardSeconds: [5, 600], retentionDays: [0, 3650] };
const inLimits = (key: NumberKey, n: unknown): n is number => Number.isInteger(n) && (n as number) >= LIMITS[key][0] && (n as number) <= LIMITS[key][1];

/** 金庫のフォルダーに使える名前か。使えれば整えた形、使えなければ null */
export function usableFolder(name: unknown): string | null {
  if (typeof name !== 'string') return null;
  const path = normalizePath(name.trim());
  return path && path !== '/' && !path.startsWith('.') && !path.split('/').includes('..') ? path : null;
}

/** 保存されている設定を読む。範囲の外の値は、自動ロックが効かなくなるなどの元になるので、初めの値に戻す */
export function readSettings(raw: unknown): KinkoSettings {
  const from = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const out = { ...DEFAULTS, folder: usableFolder(from['folder']) ?? DEFAULTS.folder, nativeEditor: from['nativeEditor'] !== false };
  for (const key of Object.keys(LIMITS) as NumberKey[]) if (inLimits(key, from[key])) out[key] = from[key];
  return out;
}

export class KinkoSettingTab extends PluginSettingTab {
  private readonly plugin: KinkoPlugin;
  constructor(app: App, plugin: KinkoPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }
  override display(): void {
    const { containerEl } = this;
    const s = this.plugin.settings;
    containerEl.empty();

    new Setting(containerEl)
      .setName('金庫を開く')
      .setDesc(
        Platform.isPhone
          ? '画面の下の「☰」を押して出る「金庫を開く」や、ファイルの長押しからも開けます。'
          : '左端の金庫のアイコンや、ファイルの右クリックからも開けます。',
      )
      .addButton((b) =>
        b
          .setButtonText('金庫を開く')
          .setCta()
          .onClick(() => {
            // 設定の画面を閉じないと、開いた金庫が後ろに隠れる（公開の型には無いので、無くても動くようにする）
            (this.app as App & { setting?: { close?(): void } }).setting?.close?.();
            void this.plugin.activate();
          }),
      );

    let folder = s.folder;
    new Setting(containerEl)
      .setName('金庫のフォルダー')
      .setDesc('暗号化したファイルだけが入ります。全部の端末で同じ場所にしてください。変えても、中のファイルは移動しません。')
      .addText((t) => t.setValue(folder).onChange((v) => (folder = v)))
      .addButton((b) =>
        b.setButtonText('変更').onClick(async () => {
          const next = usableFolder(folder);
          if (!next) return this.plugin.notice('このフォルダー名は使えません。');
          if (await this.plugin.changeFolder(next)) this.plugin.notice(`金庫のフォルダーを「${next}」にしました。`);
        }),
      );

    const reason = this.plugin.editorProblem();
    new Setting(containerEl)
      .setName('Obsidian の編集欄を使う')
      .setDesc(
        reason
          ? `いまの Obsidian では使えないため、金庫の編集欄を使っています（${reason}）。`
          : 'ライブプレビュー・スマホの編集バー・ホットキーが、普段のノートと同じになります。オフにすると、金庫の簡単な編集欄を使います。動きがおかしい時に試してください。',
      )
      .addToggle((t) =>
        t
          .setValue(s.nativeEditor && !reason)
          .setDisabled(!!reason)
          .onChange(async (v) => {
            s.nativeEditor = v;
            await this.plugin.saveData(s);
          }),
      );

    const number = (key: NumberKey, name: string, desc: string): void => {
      const [min, max] = LIMITS[key];
      new Setting(containerEl)
        .setName(name)
        .setDesc(desc)
        .addText((t) => {
          t.inputEl.type = 'number';
          t.inputEl.min = String(min);
          t.inputEl.max = String(max);
          t.setValue(String(s[key])).onChange(async (v) => {
            const n = Number(v);
            if (v.trim() === '' || !inLimits(key, n)) return;
            s[key] = n;
            await this.plugin.saveData(s);
          });
        });
    };
    number('idleMinutes', '操作しない時に自動でロック（分）', '1〜240。保存できない書きかけは、暗号化してこの端末に残してからロックします。');
    number('hideSeconds', '画面を離れた時に自動でロック（秒）', '0〜3600。0 はすぐにロックします。離れている間は、この秒数に関係なく中身を隠します。');
    number('clipboardSeconds', 'コピーした値を消すまで（秒）', '5〜600。iPhone では、ほかのアプリへ移ると自動では消せません。Windows のクリップボード履歴（Win+V）に残った分も消せません。');
    number('retentionDays', '古い版を残す日数', '0〜3650。0 は消しません。最新の版と、分岐している版は消えません。ごみ箱の物も、この日数を過ぎると戻せなくなります。');
  }
}
