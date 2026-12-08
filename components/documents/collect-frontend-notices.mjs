import { readFileSync, readdirSync } from 'node:fs';

const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
const notices = [];
for (const [location, entry] of Object.entries(lock.packages)) {
  if (!location || entry.dev) continue;
  const files = readdirSync(location).filter(name => /^(licen[cs]e|notice|copying)(?:[.-].*)?$/i.test(name)).sort();

  const name = location.slice(location.lastIndexOf('node_modules/') + 'node_modules/'.length);
  notices.push(`${name} ${entry.version} (${entry.license})`);
  if (name === 'isarray' && entry.version === '1.0.0') {
    const readme = readFileSync(location + '/README.md', 'utf8');
    const license = readme.split('## License\n')[1];
    if (!license) throw new Error('isarray README has no license section');
    notices.push('README.md license section\n' + license.trim());
  } else if (!files.length) notices.push('License text absent from the installed package. Review upstream notices before distribution.');
  for (const file of files) notices.push(`${file}\n${readFileSync(`${location}/${file}`, 'utf8').trimEnd()}`);
}
process.stdout.write('Documents frontend dependency notices\n\n' + notices.join('\n\n') + '\n');
