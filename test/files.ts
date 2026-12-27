import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/** 実際のフォルダーを、MemoryStorage 用の Map に読み込む */
export function loadDir(root: string): Map<string, Uint8Array> {
  return new Map(
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name))
      .map((p) => [relative(root, p).split(sep).join('/'), new Uint8Array(readFileSync(p))]),
  );
}
