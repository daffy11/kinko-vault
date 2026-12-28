// 検索で使う「読み → 漢字」の表 src/core/yomi-data.ts を作る。
// 元は Unicode の Unihan データベース（https://www.unicode.org/Public/UCD/latest/ucd/Unihan.zip）。
// 使い方: node tools/make-yomi.mjs <Unihan.zip を展開したフォルダー>
import fs from 'node:fs';

const dir = process.argv[2];
if (!dir) throw new Error('Unihan を展開したフォルダーを渡してください');

const m = {}; for (const f of fs.readdirSync(dir)) if (f.endsWith('.txt')) for (const l of fs.readFileSync(`${dir}/${f}`, 'utf8').split('\n')) { if (l[0] !== 'U') continue; const [u, k, v] = l.split('\t'); (m[k] ??= {})[String.fromCodePoint(parseInt(u.slice(2), 16))] = v; }
const R = 'kya:きゃ kyu:きゅ kyo:きょ sha:しゃ shu:しゅ sho:しょ cha:ちゃ chu:ちゅ cho:ちょ nya:にゃ nyu:にゅ nyo:にょ hya:ひゃ hyu:ひゅ hyo:ひょ mya:みゃ myu:みゅ myo:みょ rya:りゃ ryu:りゅ ryo:りょ gya:ぎゃ gyu:ぎゅ gyo:ぎょ ja:じゃ ju:じゅ jo:じょ bya:びゃ byu:びゅ byo:びょ pya:ぴゃ pyu:ぴゅ pyo:ぴょ shi:し chi:ち tsu:つ ka:か ki:き ku:く ke:け ko:こ sa:さ su:す se:せ so:そ ta:た te:て to:と na:な ni:に nu:ぬ ne:ね no:の ha:は hi:ひ fu:ふ he:へ ho:ほ ma:ま mi:み mu:む me:め mo:も ya:や yu:ゆ yo:よ ra:ら ri:り ru:る re:れ ro:ろ wa:わ wo:を ga:が gi:ぎ gu:ぐ ge:げ go:ご za:ざ ji:じ zu:ず ze:ぜ zo:ぞ da:だ de:で do:ど ba:ば bi:び bu:ぶ be:べ bo:ぼ pa:ぱ pi:ぴ pu:ぷ pe:ぺ po:ぽ a:あ i:い u:う e:え o:お n:ん'.split(' ').map((x) => x.split(':'));
const kana = (s) => { let o = ''; s = s.toLowerCase(); while (s) { if (s[0] === s[1] && !'aiueon'.includes(s[0])) { o += 'っ'; s = s.slice(1); continue; } const r = R.find(([k]) => s.startsWith(k)); if (!r) return ''; o += r[1]; s = s.slice(r[0].length); } return o; };
const hira = (s) => s.replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
const by = new Map(); const kun = new Map(); let n = 0; const add = (M, r, c) => { if (r) M.set(r, (M.get(r) ?? '') + c); };
for (const c of new Set([...Object.keys(m.kJoyoKanji), ...Object.keys(m.kJinmeiyoKanji)])) { if (c.length > 1 || !m.kJapanese[c]) continue; n++;
  const all = m.kJapanese[c].split(' '); const on = all.filter((x) => /^[ァ-ヶー]+$/.test(x)).map(hira); const ku = all.filter((x) => /^[ぁ-ん]+$/.test(x));
  const o2 = (m.kJapaneseOn[c] ?? '').split(' ').map(kana); const k2 = (m.kJapaneseKun[c] ?? '').split(' ').map(kana); const pick = (a, b) => { const r = a.filter((x) => b.includes(x)); return r.length ? r : a.slice(0, 2); };
  for (const x of new Set(pick(on, o2))) add(by, x, c); for (const x of new Set(pick(ku, k2))) add(kun, x, c); }
// 異体字: 常用・人名用でない字を、同じ意味の常用字へ
const joyo = m.kJoyoKanji; const va = {}; for (const [c, v] of Object.entries(m.kJinmeiyoKanji)) { const t = /U\+([0-9A-F]+)/.exec(v)?.[1]; if (t && c.length === 1) va[c] = String.fromCodePoint(parseInt(t, 16)); }
for (const x of ['髙高', '﨑崎', '濵浜', '濱浜', '邊辺', '邉辺', '齋斉', '斎斉', '齊斉', '嶋島', '嶌島', '冨富', '桒桑', '德徳', '栁柳', '圡土', '澤沢', '廣広', '櫻桜', '眞真', '龍竜', '籠篭', '塚塚', '祐祐', '付附', '證証', '寳宝', '曾曽', '瀨瀬', '繩縄', '壽寿', '國国', '惠恵', '學学', '會会', '鐵鉄', '發発', '號号', '擔担']) if (x[0] !== x[1]) va[x[0]] = x[1];
const ser = (M) => [...M].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([r, c]) => r + c).join('|');
const out = `// tools/make-yomi.mjs が作ったファイル。手で直さない。元は Unicode Unihan（Unicode License V3）。
/** 音読み → 漢字 */
export const ON =
  '${ser(by)}';
/** 訓読み（送り仮名を含む） → 漢字 */
export const KUN =
  '${ser(kun)}';
/** 異体字・旧字と、ふだんの字の組 */
export const VARIANTS =
  '${Object.entries(va).flat().join('')}';
`;
fs.writeFileSync(new URL('../src/core/yomi-data.ts', import.meta.url), out);
console.log('漢字', n, '音', by.size, '訓', kun.size, '異体字', Object.keys(va).length, '大きさ', out.length);
