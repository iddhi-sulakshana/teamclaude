import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { atomicConfigUpdate } from '../src/config.js';
import { WrongSeatError, refuseOtherSeat } from '../src/identity.js';

// A sign-in link made for one seat: whichever Claude account the browser signs
// in as, only that seat's tokens may be saved.

// Two logins of one person share a name (a Claude and a Codex one), so a seat is
// told by its entry id.
const accounts = [{ id: 'a1', name: 'a@x' }, { id: 'b1', name: 'a@x' }];

test('the expected seat passes; another seat or a new account is refused', () => {
  assert.doesNotThrow(() => refuseOtherSeat(accounts, 0, 'a1'));
  assert.throws(() => refuseOtherSeat(accounts, 1, 'a1'), WrongSeatError);
  assert.throws(() => refuseOtherSeat(accounts, -1, 'a1'), WrongSeatError);
  assert.doesNotThrow(() => refuseOtherSeat(accounts, -1, null), 'no seat expected: the dashboard may add accounts');
});

test('a refused login leaves the config file as it was', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-expected-seat-'));
  const path = join(dir, 'config.json');
  const before = process.env.TEAMCLAUDE_CONFIG;
  process.env.TEAMCLAUDE_CONFIG = path;
  try {
    // Compact and without ids, so any save at all would change the bytes.
    const bytes = JSON.stringify({ proxy: { port: 1, apiKey: 'k' }, accounts: [{ name: 'a@x', type: 'oauth', refreshToken: 'old' }] });
    await writeFile(path, bytes);
    await assert.rejects(atomicConfigUpdate(config => {
      refuseOtherSeat(config.accounts, -1, 'a1');
      config.accounts.push({ name: 'new' });
    }), WrongSeatError);
    assert.equal(await readFile(path, 'utf8'), bytes);
  } finally {
    if (before === undefined) delete process.env.TEAMCLAUDE_CONFIG; else process.env.TEAMCLAUDE_CONFIG = before;
    await rm(dir, { recursive: true, force: true });
  }
});
