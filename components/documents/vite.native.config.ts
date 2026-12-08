import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import pkg from './package.json' with { type: 'json' };

export default defineConfig({
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  plugins: [svelte(), {
    name: 'documents-signed-styles',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const entry = bundle['main.js'];
      const assets = Object.values(bundle).filter(asset => asset.type === 'asset' && asset.fileName.endsWith('.css'));
      const css = assets[0];
      if (entry?.type !== 'chunk' || assets.length !== 1 || css.type !== 'asset') throw new Error('Expected a single Documents module and stylesheet.');
      entry.code += '\nconst documentsStyles = ' + JSON.stringify(String(css.source) +
        '\n:scope:not(.fp-documents-library-host) { height: calc(100dvh - 5rem); min-height: 25rem; color: var(--text, var(--fp-text)); font: inherit; }\n.fp-app { --fp-accent: var(--accent, #125b50); --fp-on-accent: var(--on-accent, #fff); --fp-border: var(--divider, #d5dfe5); }') + ';\n';
      delete bundle[css.fileName];
      if (Object.keys(bundle).length !== 1) throw new Error('Unexpected unsigned Documents asset');
    },
  }],
  build: {
    rollupOptions: { output: { inlineDynamicImports: true } },
    outDir: 'dist-native', target: 'es2022',
    lib: { entry: 'src/native.ts', formats: ['es'], fileName: () => 'main.js' },
  },
});
