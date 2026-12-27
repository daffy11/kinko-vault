// リリースのタグと、3 つのファイルに書いた版がそろっているか確かめる。使い方: node tools/check-version.mjs 0.1.0
import { readFileSync } from 'node:fs';
const read = (f) => JSON.parse(readFileSync(f, 'utf8'));
const tag = process.argv[2];
const manifest = read('manifest.json');
const found = { 'package.json': read('package.json').version, 'manifest.json': manifest.version, 'versions.json': read('versions.json')[tag] === manifest.minAppVersion ? tag : undefined };
const wrong = Object.entries(found).filter(([, v]) => v !== tag);
for (const [f, v] of wrong) console.error(`${f} の版が、タグ ${tag} と合いません（${v ?? '記載なし'}）`);
process.exit(wrong.length ? 1 : 0);
