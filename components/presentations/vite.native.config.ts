import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

export default defineConfig({
  base: './',
  define: { 'process.env.NODE_ENV': JSON.stringify('production'), __FP_PRESENTATIONS_HOSTED__: 'true' },
  plugins: [svelte(), {
    name: 'signed-presentations-styles',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const entry = bundle['main.js'];
      const styles = Object.values(bundle).filter(asset => asset.type === 'asset' && asset.fileName.endsWith('.css'));
      if (entry?.type !== 'chunk' || styles.length !== 1 || styles[0].type !== 'asset') {
        throw new Error('The signed module must contain one stylesheet');
      }
      entry.code += '\nconst presentationsStyles = ' + JSON.stringify(String(styles[0].source)) + ';\n';
      delete bundle[styles[0].fileName];
      if (Object.keys(bundle).length !== 1) throw new Error('Unexpected unsigned asset');
    },
  }],
  build: {
    outDir: 'dist-native',
    target: 'es2022',
    lib: { entry: 'src/native.ts', formats: ['es'], fileName: () => 'main.js' },
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
});
