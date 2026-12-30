import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Same shape as cli-distribute.test.js: the real CLI against a throwaway
// TEAMCLAUDE_CONFIG, on a port nothing listens on.

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));

async function writeConfig(ask) {
  const path = join(await mkdtemp(join(tmpdir(), 'teamclaude-cli-ask-')), 'config.json');
  await writeFile(path, JSON.stringify({
    proxy: { port: 3, apiKey: 'tc-test', clientKeys: [{ name: 'phone', key: 'tc-phone' }, { name: 'laptop', key: 'tc-laptop' }], ...(ask ? { ask } : {}) },
    upstream: 'https://api.anthropic.com',
    upstreamProxy: false,
    accounts: [{ name: 'a@example.com', type: 'apikey', apiKey: 'k1' }],
  }));
  return path;
}

function runCli(configPath, ...cliArgs) {
  const child = spawn(process.execPath, [cliPath, 'ask', ...cliArgs], {
    env: { ...process.env, TEAMCLAUDE_CONFIG: configPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', c => { out += c; });
  child.stderr.on('data', c => { out += c; });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('CLI did not exit')); }, 10_000);
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, out }); });
  });
}

const stored = async path => JSON.parse(await readFile(path, 'utf8')).proxy.ask;

test('ask with no argument reports the switch and who may use it', async () => {
  const off = await runCli(await writeConfig());
  assert.equal(off.code, 0, off.out);
  assert.match(off.out, /Ask: off/);
  assert.match(off.out, /Allowed keys: none/);
  const on = await runCli(await writeConfig({ enabled: true, clients: ['phone'] }));
  assert.match(on.out, /Ask: on/);
  assert.match(on.out, /Allowed keys: phone/);
});

test('ask on and off flip the switch and keep the rest', async () => {
  const path = await writeConfig({ clients: ['phone'], uid: 65534 });
  assert.equal((await runCli(path, 'on')).code, 0);
  assert.deepEqual(await stored(path), { clients: ['phone'], uid: 65534, enabled: true });
  assert.equal((await runCli(path, 'off')).code, 0);
  assert.deepEqual(await stored(path), { clients: ['phone'], uid: 65534, enabled: false });
});

test('ask allow and deny edit the list by key name', async () => {
  const path = await writeConfig();
  assert.equal((await runCli(path, 'allow', 'phone')).code, 0);
  assert.equal((await runCli(path, 'allow', 'phone')).code, 0, 'again is not an error');
  assert.equal((await runCli(path, 'allow', 'laptop')).code, 0);
  assert.deepEqual((await stored(path)).clients, ['phone', 'laptop']);
  assert.notEqual((await stored(path)).enabled, true, 'allowing a key does not switch it on');
  assert.equal((await runCli(path, 'deny', 'phone')).code, 0);
  assert.deepEqual((await stored(path)).clients, ['laptop']);
});

test('ask refuses a key name that does not exist, and an unknown word', async () => {
  const path = await writeConfig();
  const typo = await runCli(path, 'allow', 'fone');
  assert.equal(typo.code, 1);
  assert.match(typo.out, /no user named "fone"/);
  const unlisted = await runCli(path, 'deny', 'phone');
  assert.equal(unlisted.code, 1);
  assert.match(unlisted.out, /"phone" is not allowed/);
  const usage = await runCli(path, 'maybe');
  assert.equal(usage.code, 1);
  assert.match(usage.out, /Usage: teamclaude ask/);
  assert.equal(await stored(path), undefined);
});

test('ask keeps what the running server wrote while it waited to save', async () => {
  const path = await writeConfig();
  // The server holds the config lock while it saves a refreshed token.
  const lock = `${path}.lock`;
  await writeFile(lock, String(process.pid));
  const run = runCli(path, 'allow', 'phone');
  await new Promise(resolve => setTimeout(resolve, 1500));
  const config = JSON.parse(await readFile(path, 'utf8'));
  config.accounts[0].apiKey = 'refreshed';
  await writeFile(path, JSON.stringify(config));
  await rm(lock);
  const { code, out } = await run;
  assert.equal(code, 0, out);
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(saved.accounts[0].apiKey, 'refreshed');
  assert.deepEqual(saved.proxy.ask.clients, ['phone']);
});
