// Lists the npm packages whose code or styles are in a frontend bundle.
// Usage: node vite-modules.mjs OUTPUT_JSON CONFIG... (run from the component directory after `npm ci`)
// Runs the component's own Vite builds, in order, from its locked node_modules, with one extra read-only plugin
// that records every module rendered into an output chunk. Stylesheets count even though their JavaScript is empty,
// because their content (for example a bundled font) is in the bundle.
// Some packages ship a pre-built bundle that already contains their dependencies (for example exceljs or jszip).
// A rendered package none of whose runtime dependencies is rendered is treated as one, and the runtime dependency
// closure that package-lock.json records for it is listed too, marked as embedded in it.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [output, ...configs] = process.argv.slice(2);
if (!output || configs.length === 0) throw new Error('Usage: vite-modules.mjs OUTPUT_JSON CONFIG...');
const vite = await import(pathToFileURL(path.resolve('node_modules/vite/dist/node/index.js')).href);
const rendered = new Set(); // package directories relative to the component, as package-lock.json names them

function record(id) {
  const file = id.replace(/^\0/, '').split('?')[0];
  const at = file.lastIndexOf('/node_modules/');
  if (at < 0) return; // first-party source
  const parts = file.slice(at + '/node_modules/'.length).split('/');
  const root = file.slice(0, at) + '/node_modules/' + parts.slice(0, parts[0].startsWith('@') ? 2 : 1).join('/');
  rendered.add(path.relative(process.cwd(), root));
}

const collector = {
  name: 'fp-notice-modules',
  generateBundle(_options, bundle) {
    for (const chunk of Object.values(bundle)) {
      if (chunk.type !== 'chunk') continue;
      for (const [id, module] of Object.entries(chunk.modules)) {
        if (module.renderedLength > 0 || /\.css($|\?)/.test(id)) record(id);
      }
    }
  },
};

for (const configFile of configs) {
  await vite.build({ configFile, logLevel: 'error', plugins: [collector] });
}

const lock = JSON.parse(readFileSync('package-lock.json', 'utf8')).packages;
// Node resolution over the lock file: the nearest node_modules directory that holds the dependency.
function resolve(from, name) {
  for (let base = from; ; base = base.slice(0, Math.max(base.lastIndexOf('/node_modules/'), 0))) {
    const candidate = (base ? base + '/' : '') + 'node_modules/' + name;
    if (lock[candidate] && existsSync(candidate)) return candidate;
    if (!base) return null;
  }
}
const runtime = (location) => Object.keys({ ...lock[location]?.dependencies, ...lock[location]?.optionalDependencies })
  .map((name) => resolve(location, name)).filter(Boolean);

const listed = new Map([...rendered].map((location) => [location, null]));
for (const location of rendered) {
  const dependencies = runtime(location);
  if (dependencies.length === 0 || dependencies.some((d) => rendered.has(d))) continue;
  const queue = [...dependencies];
  while (queue.length) {
    const next = queue.shift();
    if (listed.has(next)) continue;
    listed.set(next, location);
    queue.push(...runtime(next));
  }
}

const packages = [...listed].map(([location, embeddedIn]) => {
  const manifest = JSON.parse(readFileSync(path.join(location, 'package.json'), 'utf8'));
  const entry = { name: manifest.name, version: manifest.version, path: path.resolve(location) };
  if (embeddedIn) entry.embeddedIn = embeddedIn.replace(/^.*node_modules\//, '');
  return entry;
});
writeFileSync(output, JSON.stringify(packages.sort((a, b) => a.path.localeCompare(b.path)), null, 1));
