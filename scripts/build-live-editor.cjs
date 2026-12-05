const esbuild = require('esbuild');
const path = require('node:path');
const sources = {
  editor: 'monaco-editor/esm/vs/editor/editor.worker.js',
  typescript: 'monaco-editor/esm/vs/language/typescript/ts.worker.js',
  css: 'monaco-editor/esm/vs/language/css/css.worker.js',
  html: 'monaco-editor/esm/vs/language/html/html.worker.js',
  json: 'monaco-editor/esm/vs/language/json/json.worker.js',
};
esbuild.build({
  entryPoints: [
    { in: 'fhub/live-editor.mjs', out: 'live-editor' },
    { in: 'fhub/runtime-terminal.mjs', out: 'runtime-terminal' },
    ...Object.entries(sources).map(([out, mod]) => ({ in: require.resolve(mod), out: out + '.worker' })),
  ],
  bundle: true, minify: true, splitting: true, outdir: path.join('fhub', 'generated'), format: 'esm',
  target: 'chrome120', loader: { '.ttf': 'file' }, legalComments: 'linked',
}).catch(() => { process.exitCode = 1; });
