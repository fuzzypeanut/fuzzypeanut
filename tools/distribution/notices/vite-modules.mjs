// Lists the npm packages whose code or styles are in a frontend bundle.
// Usage: node vite-modules.mjs OUTPUT_JSON CONFIG... (run from the component directory after `npm ci`)
// Runs the component's own Vite builds, in order, from its locked node_modules, with one extra read-only plugin
// that records every module rendered into an output chunk. Stylesheets count even though their JavaScript is empty,
// because their content (for example a bundled font) is in the bundle.
// Some packages ship a pre-built bundle that already contains their dependencies (for example exceljs or jszip).
// A rendered package whose own modules import none of its runtime dependencies is treated as one, and the runtime
// dependency closure that package-lock.json records for it is listed too, marked as embedded in it. That a dependency
// is rendered says nothing: the application may import it itself, as Spreadsheets does with a dependency of exceljs.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [output, ...configs] = process.argv.slice(2);
if (!output || configs.length === 0) throw new Error('Usage: vite-modules.mjs OUTPUT_JSON CONFIG...');
const vite = await import(pathToFileURL(path.resolve('node_modules/vite/dist/node/index.js')).href);
// Package directories relative to the component, as package-lock.json names them, each with the packages it imports.
const rendered = new Map();

function packageOf(id) {
  const file = id.replace(/^\0/, '').split('?')[0];
  const at = file.lastIndexOf('/node_modules/');
  if (at < 0) return null; // first-party source
  const parts = file.slice(at + '/node_modules/'.length).split('/');
  const root = file.slice(0, at) + '/node_modules/' + parts.slice(0, parts[0].startsWith('@') ? 2 : 1).join('/');
  return path.relative(process.cwd(), root);
}

function record(id, module) {
  const location = packageOf(id);
  if (!location) return;
  if (!rendered.has(location)) rendered.set(location, new Set());
  for (const imported of [...(module?.importedIds ?? []), ...(module?.dynamicallyImportedIds ?? [])]) {
    rendered.get(location).add(packageOf(imported));
  }
}

const collector = {
  name: 'fp-notice-modules',
  generateBundle(_options, bundle) {
    for (const chunk of Object.values(bundle)) {
      if (chunk.type !== 'chunk') continue;
      for (const [id, module] of Object.entries(chunk.modules)) {
        if (module.renderedLength > 0 || /\.css($|\?)/.test(id)) record(id, this.getModuleInfo(id));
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
  // A package limited to an operating system or processor is a native Node addon, which no bundle contains.
  .map((name) => resolve(location, name)).filter((found) => found && !lock[found].cpu && !lock[found].os);

const listed = new Map([...rendered.keys()].map((location) => [location, null]));
for (const [location, imported] of rendered) {
  const dependencies = runtime(location);
  if (dependencies.length === 0 || dependencies.some((d) => imported.has(d))) continue;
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
