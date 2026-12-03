const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const { test } = require('node:test');

// Execute the production QML handlers with UI/process doubles so the startup
// failure -> settings -> restart -> same draft sequence also runs in CI.
const source = readFileSync(`${__dirname}/../Conversation.qml`, 'utf8');
function method(name) {
  const start = source.indexOf(`  function ${name}(`);
  assert.ok(start >= 0, name);
  const end = source.indexOf('\n  }', start) + 4;
  return source.slice(start, end);
}
function conversation(model) {
  const sent = [], transcript = [];
  const state = {
    opened: true, sessionLost: false, waiting: false, bridgeReady: false,
    steeringSupported: false, steeringPending: false, startupDraft: null,
    modelName: model, queuedPrompt: '', queuedImages: [], imageAttachments: [],
    prompt: { text: '  Keep this exact draft  ', forceActiveFocus() {} },
    agent: { running: true, write(line) { sent.push(JSON.parse(line)); } },
    messages: { append(row) { transcript.push(row); }, get count() { return transcript.length; } },
    Qt: { callLater(fn) { fn(); } },
    isAtEnd() { return false; }, clearPermissions() {}, finishImagePrompt() {},
    sessionRestartRequested() { state.modelName = 'gpt-5.6-luna'; },
  };
  state.root = state;
  vm.createContext(state);
  vm.runInContext(['submit', 'startPrompt', 'sendQueuedPrompt', 'handleAgentLine', 'restartSession']
    .map(method).join('\n'), state);
  return { state, sent, transcript };
}
for (const model of ['gpt-5.6-sol', 'gpt-6-astra']) {
  test(`${model} missing: retain draft and submit it after choosing an offered model`, () => {
    const { state: s, sent, transcript } = conversation(model);
    s.submit();
    assert.equal(s.prompt.text, '  Keep this exact draft  ');
    assert.equal(transcript.length, 0);
    assert.equal(sent.length, 0);
    s.handleAgentLine(JSON.stringify({ type: 'fatal', message: `The saved model (${model}) is unavailable. Choose another value or the harness default in Ask Settings (Ctrl+,).` }));
    s.agent.running = false;
    assert.equal(s.sessionLost, true);
    assert.match(s.statusText, /Choose another/);
    assert.equal(s.prompt.text, '  Keep this exact draft  ');
    s.restartSession();
    assert.equal(s.modelName, 'gpt-5.6-luna');
    s.submit();
    s.handleAgentLine('{"type":"ready","permissionMode":"permission"}');
    assert.equal(s.prompt.text, '');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].text, 'Keep this exact draft');
    assert.equal(transcript.filter(row => row.role === 'You').length, 1);
  });
}
test('editing during startup leaves the new draft for explicit submission', () => {
  const { state: s, sent } = conversation('gpt-5.6-luna');
  s.submit();
  s.prompt.text = 'Changed draft';
  s.handleAgentLine('{"type":"ready"}');
  assert.equal(s.prompt.text, 'Changed draft');
  assert.equal(sent.length, 0);
  s.submit();
  assert.equal(sent[0].text, 'Changed draft');
});

test('startup failure also retains the original attachment bytes', () => {
  const { state: s } = conversation('gpt-6-astra');
  const images = [{ mimeType: 'image/png', data: 'fixture-bytes' }];
  s.imageAttachments = images;
  s.submit();
  s.handleAgentLine('{"type":"fatal","message":"Choose another model"}');
  assert.equal(s.imageAttachments, images);
  assert.equal(s.imageAttachments[0].data, 'fixture-bytes');
});

const settingsSource = readFileSync(`${__dirname}/../Settings.qml`, 'utf8');
test('a missing saved model has no silently selected replacement in Settings', () => {
  const start = settingsSource.indexOf('  function syncModelIndex(');
  const end = settingsSource.indexOf('\n  }', start) + 4;
  const s = { agent: 'codex', model: 'gpt-6-astra',
    modelChoices: [{ label: 'Default', value: '' }, { label: 'Luna', value: 'gpt-5.6-luna' }],
    modelSelect: { currentIndex: 0 } };
  vm.createContext(s);
  vm.runInContext(settingsSource.slice(start, end), s);
  s.syncModelIndex();
  assert.equal(s.modelSelect.currentIndex, -1);
  assert.equal(s.model, 'gpt-6-astra');
  s.model = 'gpt-5.6-luna';
  s.syncModelIndex();
  assert.equal(s.modelSelect.currentIndex, 1);
});
