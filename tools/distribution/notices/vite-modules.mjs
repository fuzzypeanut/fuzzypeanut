// Lists the third-party packages in a frontend bundle with their license texts (notices.mjs).
// Usage: node vite-modules.mjs OUTPUT_JSON CONFIG... (run from the component directory after `npm ci`)
// Runs the component's own Vite builds, in order, from its locked node_modules, with one extra read-only plugin.
// Reviewed texts come from the component's own licenses directory, else from the one beside this file.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { bundled, importsOf } from './notices.mjs';

const [output, ...configs] = process.argv.slice(2);
if (!output || configs.length === 0) throw new Error('Usage: vite-modules.mjs OUTPUT_JSON CONFIG...');
const vite = await import(pathToFileURL(path.resolve('node_modules/vite/dist/node/index.js')).href);
const directories = ['licenses', 'web/licenses', fileURLToPath(new URL('./licenses', import.meta.url))];
const packages = new Map();

const collector = {
  name: 'fp-notice-modules',
  generateBundle(_options, bundle) {
    for (const chunk of Object.values(bundle)) {
      if (chunk.type !== 'chunk') continue;
      for (const { location, ...entry } of bundled(chunk, importsOf(this), directories)) {
        if (location) entry.path = path.resolve(location);
        const key = `${entry.name}@${entry.version}`;
        const known = packages.get(key);
        if (known) known.comments = [...new Set([...known.comments, ...entry.comments])];
        else packages.set(key, entry);
      }
    }
  },
};

for (const configFile of configs) {
  await vite.build({ configFile, logLevel: 'error', plugins: [collector] });
}
writeFileSync(output, JSON.stringify([...packages.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version)), null, 1));
