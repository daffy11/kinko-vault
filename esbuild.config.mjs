import esbuild from 'esbuild';

const production = process.argv[2] === 'production';

/** Worker 用の束を作り、文字列として読み込ませる */
export const kdfWorker = {
  name: 'kdf-worker',
  setup(build) {
    build.onResolve({ filter: /^kinko:kdf-worker$/ }, () => ({ path: 'kdf-worker', namespace: 'kinko' }));
    build.onLoad({ filter: /.*/, namespace: 'kinko' }, async () => {
      const out = await esbuild.build({
        entryPoints: ['src/core/kdf-worker.ts'],
        bundle: true,
        minify: true,
        write: false,
        format: 'iife',
        platform: 'browser',
        target: 'es2022',
        external: ['crypto', 'fs', 'path'],
        legalComments: 'none',
      });
      return { contents: out.outputFiles[0].text, loader: 'text', watchFiles: ['src/core/kdf-worker.ts', 'src/core/kdf.ts'] };
    });
  },
};

const options = {
  entryPoints: ['src/main.ts'],
  outfile: 'main.js',
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  minify: production,
  sourcemap: production ? false : 'inline',
  legalComments: 'none',
  logLevel: 'info',
  banner: { js: '/* Kinko Vault. 同梱物の著作権表示は THIRD_PARTY_NOTICES.md */' },
  external: [
    'obsidian',
    'electron',
    '@codemirror/autocomplete',
    '@codemirror/collab',
    '@codemirror/commands',
    '@codemirror/language',
    '@codemirror/lint',
    '@codemirror/search',
    '@codemirror/state',
    '@codemirror/view',
    '@lezer/common',
    '@lezer/highlight',
    '@lezer/lr',
  ],
  plugins: [kdfWorker],
};

if (process.argv[1]?.endsWith('esbuild.config.mjs')) {
  if (production) await esbuild.build(options);
  else await (await esbuild.context(options)).watch();
}
