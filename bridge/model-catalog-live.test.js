import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

// Explicit opt-in on an admitted test venue with its existing provider login.
// No prompt, login, credential copy or settings write is performed.
test('selected real adapter returns its current model catalog', {
  skip: process.env.ASK_REAL_CATALOG_TEST !== '1', timeout: 20000,
}, () => {
  const harness = process.env.ASK_AGENT || 'codex';
  assert.ok(['codex', 'claude'].includes(harness));
  const env = { ...process.env, ASK_MODEL: '', ASK_REASONING_EFFORT: '' };
  delete env.ASK_ACP_COMMAND;
  delete env.ASK_CODEX_ACP_COMMAND;
  delete env.ASK_CLAUDE_ACP_COMMAND;
  const result = spawnSync(process.execPath,
    [fileURLToPath(new URL('./bridge.js', import.meta.url)), '--model-catalog', harness],
    { env, encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const events = result.stdout.trim().split('\n').map(JSON.parse);
  const catalog = events.find(event => event.type === 'model_catalog');
  assert.ok(catalog && catalog.models.length > 0, result.stdout);
  assert.ok(catalog.models.every(model => model.label && model.value));
  assert.equal(new Set(catalog.models.map(model => model.value)).size, catalog.models.length);
});
