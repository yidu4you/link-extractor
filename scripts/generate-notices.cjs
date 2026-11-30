const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8').trim();
// Ensure the actual Electron distribution is available, including its original notices.
require('electron');
const pkg = JSON.parse(read('package.json'));
const lock = JSON.parse(read('package-lock.json'));
const upstream = JSON.parse(read('third-party-licenses/sources.json'));
const blocks = [`Third-party notices for Link Extractor / DLC Downloader ${pkg.version}\n\nThe application's own code is MIT licensed; these components retain their own terms.\nSee THIRD_PARTY_SOURCES.md for upstream sources. This file is generated from installed production packages and preserved upstream notices.`];
let count = 0;
for (const [location, metadata] of Object.entries(lock.packages).sort(([a],[b]) => a.localeCompare(b))) {
  if (!location || metadata.dev) continue;
  const component = JSON.parse(read(`${location}/package.json`));
  const key = `${component.name}@${component.version}`;
  if (component.version !== metadata.version) throw new Error(`Installed version differs from lockfile: ${key}`);
  const ownLicense = fs.readdirSync(path.join(root, location)).find(n => /^licen[cs]e(?:\.txt|\.md)?$/i.test(n));
  const fallback = upstream[key];
  if (!ownLicense && !fallback) throw new Error(`Missing license text for ${key}`);
  const license = read(ownLicense ? `${location}/${ownLicense}` : `third-party-licenses/${fallback.file}`);
  const repository = typeof component.repository === 'string' ? component.repository : component.repository?.url || '';
  blocks.push(`${key}\nLicense: ${component.license || 'See text below'}\nSource: ${repository}\n${fallback ? `License source: ${fallback.source}\nGit blob: ${fallback.gitBlob}\n` : ''}\n${license}`);
  count++;
}
const electron = JSON.parse(read('node_modules/electron/package.json'));
blocks.push(`Electron ${electron.version}\nSource: https://github.com/electron/electron/tree/v${electron.version}\n\n${read('node_modules/electron/dist/LICENSE')}\n\nElectron/Chromium bundled-component notices are provided separately in LICENSES.chromium.html. They are not relicensed under this app's MIT license.`);
const dlc = upstream['dlc-decrypter@0.2.1'];
blocks.push(`dlc-decrypter 0.2.1 (reference implementation for the JavaScript DLC decoder)\nLicense source: ${dlc.source}\nGit blob: ${dlc.gitBlob}\n\n${read(`third-party-licenses/${dlc.file}`)}`);
for (const file of ['NSIS-COPYING.txt', '7zip-LICENSE.txt', 'LGPL-2.1.txt']) blocks.push(`${file}\nPortable wrapper / packaging component notice; see THIRD_PARTY_SOURCES.md.\n\n${read(`third-party-licenses/${file}`)}`);
fs.writeFileSync(path.join(root, 'THIRD_PARTY_NOTICES.txt'), blocks.join('\n\n' + '='.repeat(72) + '\n\n') + '\n');
console.log(`Generated notices for ${count} production npm packages, Electron, DLC reference and wrapper components.`);
