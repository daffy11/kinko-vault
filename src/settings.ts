import { Platform, PluginSettingTab, Setting, normalizePath, type App } from 'obsidian';
import type KinkoPlugin from './main.ts';

export interface KinkoSettings {
  folder: string;
  idleMinutes: number;
  hideSeconds: number;
  clipboardSeconds: number;
  retentionDays: number;
}
export const DEFAULTS: KinkoSettings = { folder: 'Kinko', idleMinutes: 5, hideSeconds: 60, clipboardSeconds: 30, retentionDays: 30 };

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
          const next = normalizePath(folder.trim());
          if (!next || next === '/' || next.startsWith('.') || next.split('/').includes('..')) return this.plugin.notice('このフォルダー名は使えません。');
          if (await this.plugin.changeFolder(next)) this.plugin.notice(`金庫のフォルダーを「${next}」にしました。`);
        }),
      );

    const number = (key: Exclude<keyof KinkoSettings, 'folder'>, name: string, desc: string, min: number, max: number): void => {
      new Setting(containerEl)
        .setName(name)
        .setDesc(desc)
        .addText((t) => {
          t.inputEl.type = 'number';
          t.inputEl.min = String(min);
          t.inputEl.max = String(max);
          t.setValue(String(s[key])).onChange(async (v) => {
            const n = Number(v);
            if (v.trim() === '' || !Number.isInteger(n) || n < min || n > max) return;
            s[key] = n;
            await this.plugin.saveData(s);
          });
        });
    };
    number('idleMinutes', '操作しない時に自動でロック（分）', '1〜240。', 1, 240);
    number('hideSeconds', '画面を離れた時に自動でロック（秒）', '0〜3600。0 はすぐにロックします。離れている間は、この秒数に関係なく中身を隠します。', 0, 3600);
    number('clipboardSeconds', 'コピーした値を消すまで（秒）', '5〜600。iPhone では自動で消せないことがあります。Windows のクリップボード履歴（Win+V）に残った分は消せません。', 5, 600);
    number('retentionDays', '古い版を残す日数', '0〜3650。0 は消しません。最新の版と、分岐している版は消えません。', 0, 3650);
  }
}
