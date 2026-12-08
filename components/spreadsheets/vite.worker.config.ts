import {defineConfig} from 'vite';

export default defineConfig({
  build:{
    outDir:'dist-native-worker',
    target:'es2022',
    lib:{entry:'src/io/xlsx.worker.ts',formats:['iife'],name:'SpreadsheetsWorker',fileName:()=> 'worker.js'},
    rollupOptions:{output:{inlineDynamicImports:true}},
  },
});
