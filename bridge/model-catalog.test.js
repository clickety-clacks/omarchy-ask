import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const bridge = fileURLToPath(new URL("./bridge.js", import.meta.url));
const adapter = `
const [harness, log] = process.argv.slice(1);
const save = message => appendFileSync(log, JSON.stringify(message) + "\\n");
const send = message => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
const specificModel = harness + "-catalog-id";
const models = {
  id: "provider-model", type: "select", category: "model", name: "Model",
  currentValue: "provider-default",
  options: [{ group: "Available", name: "Available", options: [
    { name: "Provider default", value: "provider-default" },
    { name: harness + " advertised label", value: specificModel }
  ] }]
};
const effort = {
  id: "thinking", type: "select", category: "thought_level", name: "Thinking",
  currentValue: "low", options: [{ name: "Low", value: "low" }]
};
const updatedEfforts = {
  ...effort, options: [{ name: "High", value: "high" }], currentValue: "high"
};
save({
  codexConfig: process.env.CODEX_CONFIG || null,
  autoAuth: process.env.DEFAULT_AUTH_REQUEST || null,
});
const input = createInterface({ input: process.stdin });
for await (const line of input) {
  const message = JSON.parse(line);
  save(message);
  const { id, method, params } = message;
  const version = params?.protocolVersion;
  if (method === "initialize") send({ id, result: { protocolVersion: version } });
  if (method === "session/new") send({ id, result: {
    sessionId: "fixture", configOptions: [models, effort],
    modes: { currentModeId: "default", availableModes: [
      { id: "default", name: "Ask", _meta: { kind: "standard" } }
    ] }
  } });
  if (method === "session/set_config_option") send({ id, result: {
    configOptions: [models, updatedEfforts]
  } });
  if (method === "session/prompt") send({ id, result: { stopReason: "end_turn" } });
  if (method === "session/set_mode") send({ id, result: {} });
  if (method === "session/close") send({ id, result: {} });
}
`;

async function exercise(t, harness, settings, catalog = false, text = "") {
  const home = mkdtempSync(join(tmpdir(), "ask-catalog-"));
  const log = join(home, "adapter.log");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const command = JSON.stringify([process.execPath, "--input-type=module", "-e",
    'import { appendFileSync } from "node:fs"; import { createInterface } from "node:readline";'
      + adapter, harness, log]);
  const child = spawn(process.execPath, [bridge, ...(catalog ? ["--model-catalog", harness] : [])], {
    env: {
      HOME: home,
      ASK_AGENT: catalog ? "wrong-harness" : harness,
      ASK_ACP_COMMAND: command,
      CODEX_PATH: process.execPath,
      CLAUDE_CODE_EXECUTABLE: process.execPath,
      CODEX_CONFIG: '{"model":"provider-default"}',
      DEFAULT_AUTH_REQUEST: '{"methodId":"fixture-login"}',
      ...settings,
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => child.kill());
  const exited = new Promise(resolve => child.once("exit", resolve));
  const events = [];
  for await (const line of createInterface({ input: child.stdout })) {
    const event = JSON.parse(line);
    events.push(event);
    if (event.type === "ready" && text) {
      child.stdin.write(JSON.stringify({ type: "prompt", text }) + "\n");
    } else if (event.type === "ready" || event.type === "done") child.stdin.write('{"type":"close"}\n');
  }
  const exit = await exited;
  const [environment, ...messages] = readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
  return { events, exit, environment, messages };
}

for (const harness of ["codex", "claude"]) {
  test(`${harness} catalog displays only the adapter's grouped model options`, { timeout: 5000 }, async t => {
    const { events, exit, messages, environment } = await exercise(t, harness, {
      ASK_MODEL: "obsolete", ASK_REASONING_EFFORT: "high", ASK_PERMISSION_MODE: "yolo",
    }, true);
    assert.equal(exit, 0);
    assert.deepEqual(events, [{ type: "model_catalog", models: [
      { label: "Provider default", value: "provider-default" },
      { label: harness + " advertised label", value: harness + "-catalog-id" },
    ] }]);
    assert.deepEqual(messages.map(message => message.method), ["initialize", "session/new", "session/close"]);
    assert.equal(messages[1].params._meta, undefined);
    assert.equal(environment.codexConfig, '{"model":"provider-default"}');
    assert.equal(environment.autoAuth, null);
  });

  test(`${harness} applies the advertised model before its supported thinking level`, { timeout: 5000 }, async t => {
    const { events, exit, messages, environment } = await exercise(t, harness, {
      ASK_MODEL: harness + "-catalog-id", ASK_REASONING_EFFORT: "high",
    });
    assert.equal(exit, 0);
    assert.equal(events[0].type, "ready");
    assert.equal(messages.find(message => message.method === "session/new").params._meta, undefined);
    assert.deepEqual(messages.filter(message => message.method === "session/set_config_option")
      .map(message => [message.params.configId, message.params.value]), [
      ["provider-model", harness + "-catalog-id"], ["thinking", "high"],
    ]);
    assert.equal(environment.codexConfig, '{"model":"provider-default"}');
    assert.equal(environment.autoAuth, '{"methodId":"fixture-login"}');
  });
}

for (const model of ["gpt-5.6-sol", "gpt-6-astra"])
test(`${model} unavailable stops before a prompt or model override`, { timeout: 5000 }, async t => {
  const { events, exit, messages } = await exercise(t, "claude", { ASK_MODEL: model });
  assert.equal(exit, 1);
  assert.equal(events[0].type, "fatal");
  assert.match(events[0].message, /saved model .* unavailable.*Ask Settings/);
  assert.deepEqual(messages.map(message => message.method), ["initialize", "session/new", "session/set_mode", "session/close"]);
});

test("an unset model leaves the runtime harness default in effect", { timeout: 5000 }, async t => {
  const { events, exit, messages } = await exercise(t, "codex", {});
  assert.equal(exit, 0);
  assert.equal(events[0].type, "ready");
  assert.deepEqual(messages.map(message => message.method), ["initialize", "session/new", "session/set_mode", "session/close"]);
});

test("an offered replacement model submits the retained draft through ACP", { timeout: 5000 }, async t => {
  const { events, exit, messages } = await exercise(t, "codex", {
    ASK_MODEL: "codex-catalog-id", ASK_REASONING_EFFORT: "high",
  }, false, "Retained draft");
  assert.equal(exit, 0);
  assert.ok(events.some(event => event.type === "done"));
  assert.deepEqual(messages.find(message => message.method === "session/prompt").params.prompt,
    [{ type: "text", text: "Retained draft" }]);
});
