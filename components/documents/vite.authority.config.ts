import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    outDir: 'dist-authority',
    target: 'es2022',
    lib: { entry: 'src/step-authority.ts', name: 'DocumentsAuthority', formats: ['iife'], fileName: () => 'authority.js' },
  },
});
