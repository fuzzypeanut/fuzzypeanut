import { defineConfig } from 'vite'
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte'
import { notices } from './notices.mjs'
export default defineConfig({plugins: [svelte({preprocess: vitePreprocess({script: true})}), notices()]})
