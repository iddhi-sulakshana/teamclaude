import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnServer, closedPort } from '../test-helpers/spawn-server.js';

// The real server with a shell script for a claude CLI: the settings are read
// on a reload, the run is wired up, and under root (CI containers, a server
// deployed as root) the CLI really does run as the configured user.

const NOBODY = 65534;
const FAKE_CLI = `#!/bin/sh
cat > /dev/null
printf '{"type":"stream_event","event":{"type":"message_start","message":{"model":"claude-served-1"}}}\\n'
printf '{"type":"result","is_error":false,"stop_reason":"end_turn","result":"uid %s gid %s groups %s home %s","usage":{}}\\n' "$(id -u)" "$(id -g)" "$(id -G)" "$(test -w "$HOME" && echo writable)"
`;

test('a running server picks ask up on reload and runs the CLI unprivileged', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-ask-e2e-'));
  const command = join(dir, 'claude');
  await writeFile(command, FAKE_CLI);
  await chmod(command, 0o755);
  await chmod(dir, 0o755);
  const deadPort = await closedPort();
  const server = await spawnServer({
    config: () => ({
      proxy: { apiKey: 'tc-test', clientKeys: [{ name: 'phone', key: 'tc-phone' }] },
      upstream: `http://127.0.0.1:${deadPort}`,
      upstreamProxy: false,
      accounts: [{ name: 'a@example.com', type: 'apikey', apiKey: 'k1' }],
    }),
  });
  const ask = () => fetch(`http://127.0.0.1:${server.port}/teamclaude/ask`, {
    method: 'POST', headers: { 'x-api-key': 'tc-phone' }, body: JSON.stringify({ prompt: 'who' }),
  });
  try {
    assert.equal((await ask()).status, 404, 'off by default');

    const onDisk = JSON.parse(await readFile(server.configPath, 'utf8'));
    onDisk.proxy.ask = { enabled: true, clients: ['phone'], command, uid: NOBODY, gid: NOBODY };
    await writeFile(server.configPath, JSON.stringify(onDisk));
    assert.equal((await fetch(`http://127.0.0.1:${server.port}/teamclaude/reload`, { method: 'POST' })).status, 200);

    const res = await ask();
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    const root = process.getuid?.() === 0;
    const uid = root ? NOBODY : process.getuid?.();
    const gid = root ? NOBODY : process.getgid?.();
    assert.match(body.text, new RegExp(`^uid ${uid} gid ${gid} .*home writable$`));
    if (root) assert.match(body.text, new RegExp(`groups ${NOBODY} home`), 'root\'s groups are dropped too');
  } finally {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
