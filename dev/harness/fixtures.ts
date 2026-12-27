// 確認用ページのための純粋なバイナリ素材生成（外部ネットワーク不使用）

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = (CRC_TABLE[(c ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let s1 = 1;
  let s2 = 0;
  for (let i = 0; i < bytes.length; i++) {
    s1 = (s1 + (bytes[i] ?? 0)) % 65521;
    s2 = (s2 + s1) % 65521;
  }
  return ((s2 << 16) | s1) >>> 0;
}

function u32be(n: number): Uint8Array {
  return new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function zlibStore(raw: Uint8Array): Uint8Array {
  const chunks: Uint8Array[] = [new Uint8Array([0x78, 0x01])];
  let pos = 0;
  while (pos < raw.length) {
    const end = Math.min(raw.length, pos + 65535);
    const len = end - pos;
    const isFinal = end >= raw.length ? 1 : 0;
    const nlen = ~len & 0xffff;
    chunks.push(
      new Uint8Array([isFinal, len & 0xff, (len >>> 8) & 0xff, nlen & 0xff, (nlen >>> 8) & 0xff]),
    );
    chunks.push(raw.subarray(pos, end));
    pos = end;
  }
  chunks.push(u32be(adler32(raw)));
  return concatBytes(chunks);
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = new TextEncoder().encode(type);
  const crcInput = concatBytes([typeBytes, data]);
  return concatBytes([u32be(data.length), typeBytes, data, u32be(crc32(crcInput))]);
}

/** 識別しやすい幾何学模様の有効な PNG 画像を生成 */
export function makeSamplePng(width = 360, height = 220): Uint8Array {
  const rowSize = 1 + width * 4;
  const raw = new Uint8Array(rowSize * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowSize;
    raw[rowStart] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const idx = rowStart + 1 + x * 4;
      const border = x < 8 || y < 8 || x >= width - 8 || y >= height - 8;
      const headerBand = y >= 8 && y < 48;
      const cardRect = x >= 24 && x < 120 && y >= 68 && y < 184;
      const line1 = x >= 140 && x < 320 && y >= 78 && y < 94;
      const line2 = x >= 140 && x < 280 && y >= 112 && y < 126;
      const line3 = x >= 140 && x < 305 && y >= 144 && y < 158;
      const seal = Math.hypot(x - 300, y - 178) < 18;

      let r = 244;
      let g = 246;
      let b = 251;
      if (border) {
        r = 68;
        g = 86;
        b = 186;
      } else if (headerBand) {
        r = 88;
        g = 108;
        b = 212;
      } else if (cardRect) {
        r = 216;
        g = 224;
        b = 244;
      } else if (seal) {
        r = 214;
        g = 94;
        b = 94;
      } else if (line1 || line2 || line3) {
        r = 148;
        g = 160;
        b = 184;
      }
      raw[idx] = r;
      raw[idx + 1] = g;
      raw[idx + 2] = b;
      raw[idx + 3] = 255;
    }
  }

  const ihdr = concatBytes([
    u32be(width),
    u32be(height),
    new Uint8Array([8, 6, 0, 0, 0]), // 8-bit RGBA
  ]);
  const idat = zlibStore(raw);
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  return concatBytes([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', new Uint8Array())]);
}

/** pdf.js で確実に 2 ページ描画できる有効な PDF-1.4 を生成 */
export function makeSamplePdf(): Uint8Array {
  const enc = new TextEncoder();
  const page1Stream = [
    'q',
    '0.95 0.96 0.99 rg 36 690 540 72 re f',
    '0.28 0.36 0.78 rg 36 756 540 6 re f',
    '0.12 0.14 0.18 rg',
    'BT /F1 20 Tf 52 720 Td (Kinko Vault Sample PDF - Page 1) Tj ET',
    'BT /F1 12 Tf 52 650 Td (Confidential Contract Preview rendered inside canvas only.) Tj ET',
    'BT /F1 12 Tf 52 628 Td (Plaintext bytes stay inside encrypted vault memory.) Tj ET',
    '0.84 0.86 0.92 RG 1 w 36 580 540 1 re S',
    'BT /F1 11 Tf 52 552 Td (Article 1: Zero-knowledge client-side AES-256-GCM encryption.) Tj ET',
    'BT /F1 11 Tf 52 532 Td (Article 2: Canvas is cleared synchronously upon vault lock.) Tj ET',
    'Q',
  ].join('\n');

  const page2Stream = [
    'q',
    '0.95 0.98 0.96 rg 36 690 540 72 re f',
    '0.16 0.56 0.36 rg 36 756 540 6 re f',
    '0.12 0.14 0.18 rg',
    'BT /F1 20 Tf 52 720 Td (Kinko Vault Sample PDF - Page 2) Tj ET',
    'BT /F1 12 Tf 52 650 Td (Lazy rendering via IntersectionObserver for visible pages.) Tj ET',
    'Q',
  ].join('\n');

  const objects: string[] = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>\nendobj\n',
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `6 0 obj\n<< /Length ${page1Stream.length} >>\nstream\n${page1Stream}\nendstream\nendobj\n`,
    `7 0 obj\n<< /Length ${page2Stream.length} >>\nstream\n${page2Stream}\nendstream\nendobj\n`,
  ];

  let body = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(body.length);
    body += obj;
  }
  const xrefPos = body.length;
  body += `xref\n0 ${objects.length + 1}\n`;
  body += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i++) {
    body += `${String(offsets[i] ?? 0).padStart(10, '0')} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return enc.encode(body);
}

/** 短い正弦波の有効な WAV 音声を生成 */
export function makeSampleWav(durationSec = 0.6): Uint8Array {
  const sampleRate = 8000;
  const numSamples = Math.floor(sampleRate * durationSec);
  const dataSize = numSamples * 2;
  const buf = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buf);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const sample = Math.sin(2 * Math.PI * 440 * t) * 0.2;
    view.setInt16(44 + i * 2, Math.floor(sample * 32767), true);
  }
  return new Uint8Array(buf);
}
