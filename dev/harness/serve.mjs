import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const DIST_DIR = path.join(__dirname, 'dist');
const BUNDLE_PATH = path.join(DIST_DIR, 'harness.js');

const nodeStubPlugin = {
  name: 'harness-node-stubs',
  setup(build) {
    build.onResolve({ filter: /^(node:)?(crypto|fs|path|os|stream|util)$/ }, (args) => ({
      path: args.path,
      namespace: 'node-stub',
    }));
    build.onLoad({ filter: /.*/, namespace: 'node-stub' }, () => ({
      contents: 'export default {};',
      loader: 'js',
    }));
  },
};

export async function buildHarness() {
  await fs.mkdir(DIST_DIR, { recursive: true });
  await esbuild.build({
    entryPoints: [path.join(__dirname, 'harness.ts')],
    outfile: BUNDLE_PATH,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    sourcemap: 'inline',
    plugins: [nodeStubPlugin],
    logLevel: 'silent',
  });
}

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

export async function startHarnessServer(port = Number(process.env.PORT || 4173)) {
  await buildHarness();

  const routes = new Map([
    ['/', path.join(__dirname, 'index.html')],
    ['/index.html', path.join(__dirname, 'index.html')],
    ['/phone.html', path.join(__dirname, 'phone.html')],
    ['/theme.css', path.join(__dirname, 'theme.css')],
    ['/menu.css', path.join(__dirname, 'menu.css')],
    ['/obsidian-frame.css', path.join(__dirname, 'obsidian-frame.css')],
    ['/harness.js', BUNDLE_PATH],
    ['/styles.css', path.join(ROOT, 'styles.css')],
    ['/pdfjs/pdf.mjs', path.join(ROOT, 'node_modules/pdfjs-dist/build/pdf.mjs')],
    ['/pdfjs/pdf.worker.mjs', path.join(ROOT, 'node_modules/pdfjs-dist/build/pdf.worker.mjs')],
  ]);

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const filePath = routes.get(urlObj.pathname);
      if (!filePath) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      const data = await fs.readFile(filePath);
      const ext = path.extname(filePath);
      res.writeHead(200, {
        'Content-Type': MIME_BY_EXT[ext] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      res.end(data);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(String(err));
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const baseUrl = `http://127.0.0.1:${actualPort}`;

  return {
    baseUrl,
    port: actualPort,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const srv = await startHarnessServer();
  process.stdout.write(`Kinko Vault ハーネスを起動しました: ${srv.baseUrl}/?devtools=1\n`);
  const stop = async () => {
    await srv.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void stop());
  process.on('SIGTERM', () => void stop());
}
