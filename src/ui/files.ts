// 金庫へファイルを入れる時の、名前の決め方と読み込み。
import type { Id, KinkoService } from '../core/api.ts';
import { formatDateTime, normalizeLookupName } from './types.ts';

/** 同じフォルダー（everywhere なら金庫の全部）に同じ名前があれば、番号を付ける。self は、名前を変える項目そのもの */
export function freeName(service: KinkoService, parentId: Id | null, name: string, { everywhere = false, self }: { everywhere?: boolean; self?: Id } = {}): string {
  const taken = new Set(service.items().flatMap((i) => (i.id !== self && (everywhere || i.parentId === parentId) ? [normalizeLookupName(i.name)] : [])));
  const dot = name.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  let out = name;
  for (let n = 2; taken.has(normalizeLookupName(out)); n++) out = `${stem} ${n}${ext}`;
  return out;
}

/** 名前に使えない文字を除く。検索の語や見出しを、そのまま名前にする時に使う */
export const safeName = (text: string): string => text.replace(/[\\/:*?"<>|#^[\]\p{Cc}]+/gu, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+|\.+$/g, '').slice(0, 80).trim();

/** 入れた項目の id と名前。unique は、本文に埋め込む時に、同じ名前の別の物を指さないようにする。each は、1 件入れるたびに呼ぶ。skip は、読めない物（フォルダーなど）を飛ばした時に呼ぶ */
export async function importFiles(service: KinkoService, parentId: Id | null, files: File[], { unique = false, each, skip }: { unique?: boolean; each?(): void; skip?(name: string): void } = {}): Promise<{ id: Id; name: string }[]> {
  const out: { id: Id; name: string }[] = [];
  for (const file of files) {
    // 貼り付けた画像は、どれも image.png という名前で届く
    const pasted = /^image\.(png|jpe?g|gif|webp|heic)$/i.exec(file.name);
    const name = freeName(service, parentId, pasted ? `画像 ${formatDateTime(Date.now()).replace(/[/:]/g, '-')}.${pasted[1]!.toLowerCase()}` : file.name, { everywhere: unique });
    const read = await file.arrayBuffer().catch(() => null);
    if (!read) {
      skip?.(file.name);
      continue;
    }
    const data = new Uint8Array(read);
    out.push({ id: await service.createFile(parentId, name, file.type || null, data), name });
    data.fill(0);
    each?.();
  }
  return out;
}

/** 飛ばした物の知らせ */
export function skippedNote(names: string[]): string {
  const shown = names.slice(0, 5).join('、');
  return `読めないため、${names.length} 件は取り込んでいません（${shown}${names.length > 5 ? ' など' : ''}）。フォルダーは、中のファイルを選んでください。`;
}
