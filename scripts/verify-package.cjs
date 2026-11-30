const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const root = path.resolve(__dirname, '..');
const target = path.join(root, 'dist', 'win-unpacked');
const hash = filename => crypto.createHash('sha256').update(fs.readFileSync(filename)).digest('hex');
const pairs = [
  ['LICENSE', 'resources/licenses/LICENSE.txt'],
  ['THIRD_PARTY_NOTICES.txt', 'resources/licenses/THIRD_PARTY_NOTICES.txt'],
  ['THIRD_PARTY_SOURCES.md', 'resources/licenses/THIRD_PARTY_SOURCES.md'],
  ['USAGE_NOTICE.md', 'resources/licenses/USAGE_NOTICE.md'],
  ['node_modules/electron/dist/LICENSE', 'LICENSE.electron.txt'],
  ['node_modules/electron/dist/LICENSES.chromium.html', 'LICENSES.chromium.html'],
  ['node_modules/electron/dist/LICENSE', 'resources/licenses/LICENSE.electron.txt'],
  ['node_modules/electron/dist/LICENSES.chromium.html', 'resources/licenses/LICENSES.chromium.html']
];
for (const filename of fs.readdirSync(path.join(root, 'third-party-licenses'))) pairs.push([`third-party-licenses/${filename}`, `resources/licenses/third-party-licenses/${filename}`]);
for (const [source, output] of pairs) {
  if (hash(path.join(root, source)) !== hash(path.join(target, output))) throw new Error(`Missing or altered distribution notice: ${output}`);
}
console.log(`Verified ${pairs.length} packaged license/source-reference files against their originals.`);
