import {readFileSync} from 'node:fs';
import {defineConfig} from 'vite';
import {svelte} from '@sveltejs/vite-plugin-svelte';

export default defineConfig({
  base:'./',
  define:{__FP_NATIVE__:'true'},
  plugins:[svelte(),{
    name:'signed-spreadsheets-styles',
    enforce:'post',
    generateBundle(_options,bundle){
      const entry=bundle['main.js'];
      const styles=Object.values(bundle).filter(file=>file.type==='asset'&&file.fileName.endsWith('.css'));
      if (entry?.type!=='chunk'||styles.length!==1||styles[0].type!=='asset') throw new Error('Expected native module and stylesheet');
      const exported=entry.code.match(/export\s*\{\s*(\w+)\s+as\s+mount\s*\};?\s*$/);
      if (!exported || !exported[1]) throw new Error('Expected one native mount export');
      const ui=entry.code.slice(0,exported.index);
      const worker=readFileSync('dist-native-worker/worker.js','utf8');
      // Both execution paths are covered by the same signed entry digest.
      // The worker runs independently, without evaluating any Svelte DOM code.
      entry.code='let mount;\nif (typeof document === "undefined") {\n'+worker+
        '\n} else {\n'+ui+'\nconst sheetsStyles='+JSON.stringify(String(styles[0].source))+
        ';\nmount='+exported[1]+';\n}\nexport {mount};\n';
      delete bundle[styles[0].fileName];
      for (const name of Object.keys(bundle)) {
        if (name===entry.fileName) continue;
        if (entry.code.includes(name)) throw new Error('Unexpected external native asset: '+name);
        delete bundle[name];
      }
    },
  }],
  build:{
    outDir:'dist-native',
    target:'es2022',
    lib:{entry:'src/native.ts',formats:['es'],fileName:()=> 'main.js'},
    rollupOptions:{output:{inlineDynamicImports:true}},
  },
});
