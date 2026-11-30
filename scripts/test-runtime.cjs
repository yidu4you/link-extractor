const { spawnSync } = require('node:child_process');
// Exercise the same Node/Undici version bundled in the desktop app.
const result = spawnSync(require('electron'), ['--test', 'test/core.test.cjs'], {
  stdio: 'inherit', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
});
if (result.error) { console.error(result.error.message); process.exit(1); }
process.exit(result.status ?? 1);
