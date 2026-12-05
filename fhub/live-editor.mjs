import * as monaco from 'monaco-editor/esm/vs/editor/editor.main.js';
import * as Y from 'yjs';

window.MonacoEnvironment = {
  getWorker: (_id, label) => {
    const name = ['typescript','javascript'].includes(label) ? 'typescript' :
      ['css','scss','less'].includes(label) ? 'css' : ['html','handlebars','razor'].includes(label) ? 'html' :
      label === 'json' ? 'json' : 'editor';
    return new Worker(new URL(name + '.worker.js', import.meta.url), { type: 'module' });
  },
};
monaco.languages.typescript.javascriptDefaults.setCompilerOptions({
  allowJs:true, allowNonTsExtensions:true, jsx:monaco.languages.typescript.JsxEmit.Preserve,
});
monaco.languages.typescript.typescriptDefaults.setCompilerOptions({ jsx:monaco.languages.typescript.JsxEmit.Preserve });

export { monaco, Y };
