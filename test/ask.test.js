import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { askConfig, parseAskRequest, AskRunner, AskError } from '../src/ask.js';

// A stand-in for the claude CLI that prints what `--output-format stream-json
// --include-partial-messages` prints (captured from 2.1.296). What it does is
// picked by the prompt; "report" answers with everything it was given.
const FAKE_CLI = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
const say = o => process.stdout.write(JSON.stringify(o) + '\\n');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => { input += d; }).on('end', () => {
  const prompt = input.trim();
  if (prompt === 'hang') { setInterval(() => {}, 1000); return; }
  if (prompt === 'silent') return;
  if (prompt === 'crash') { console.error('warming up'); console.error('cannot start'); process.exit(3); }
  if (prompt === 'fail') {
    say({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'API Error: 429' }] } });
    say({ is_error: true, subtype: 'success', result: 'API Error: 429 pool is spent', usage: {}, type: 'result' });
    process.exitCode = 1;
    return;
  }
  if (prompt === 'search') {
    const call = { type: 'tool_use', name: 'WebSearch', input: { query: 'node' } };
    say({ type: 'stream_event', event: { type: 'message_start', message: { model: 'claude-served-1' } } });
    say({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Let me check.' } } });
    say({ type: 'assistant', message: { model: 'claude-served-1', content: [{ type: 'text', text: 'Let me check.' }] } });
    say({ type: 'assistant', message: { model: 'claude-served-1', content: [call] } });
    say({ type: 'user', message: { content: [{ type: 'tool_result', content: 'Web search results' }] } });
    say({ type: 'result', is_error: false, stop_reason: 'end_turn', num_turns: 2, result: 'Node 26.', usage: { server_tool_use: { web_search_requests: 0 } } });
    return;
  }
  const text = prompt === 'report'
    ? JSON.stringify({
      args, input, cwd: process.cwd(), files: fs.readdirSync('.'), env: process.env,
      system: fs.readFileSync(args[args.indexOf('--system-prompt-file') + 1], 'utf8'),
    })
    : 'Red and blue \\u{1F535}.';
  const cut = Math.floor(text.length / 2);
  say({ type: 'system', subtype: 'init', model: 'asked-for' });
  say({ type: 'stream_event', event: { type: 'message_start', message: { model: 'claude-served-1' } } });
  say({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hmm' } } });
  for (const part of [text.slice(0, cut), text.slice(cut)]) {
    say({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: part } } });
  }
  say({ stop_reason: 'end_turn', usage: { input_tokens: 52, output_tokens: 8, cache_read_input_tokens: 3, cache_creation_input_tokens: 1, service_tier: 'standard' }, is_error: false, subtype: 'success', result: text, type: 'result' });
});
`;

/** Run `fn` with a runner on the fake CLI, in a base directory of its own. */
async function withRunner(ask, fn, { getuid = () => 1000 } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'teamclaude-ask-test-'));
  const baseDir = join(root, 'runs');
  const command = join(root, 'claude');
  await mkdir(baseDir);
  await writeFile(command, FAKE_CLI);
  await chmod(command, 0o755);
  const runner = new AskRunner({ port: 3456, getConfig: () => ({ enabled: true, clients: ['phone'], command, ...ask }), getuid, baseDir });
  try {
    await fn(runner, baseDir);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const ask = (runner, prompt, extra = {}) => {
  const { signal, onText, ...request } = extra;
  return runner.ask({ key: 'tc-phone', request: parseAskRequest({ prompt, ...request }), signal, onText });
};
const failsWith = (status, message) => err => err instanceof AskError && err.status === status && message.test(err.message);

test('ask is off unless enabled is literally true', () => {
  for (const raw of [undefined, null, {}, { enabled: 'true' }, { enabled: 1 }, []]) {
    assert.equal(askConfig(raw).enabled, false, JSON.stringify(raw));
  }
  assert.equal(askConfig({ enabled: true }).enabled, true);
});

test('unusable ask settings fall back to the defaults', () => {
  const defaults = { enabled: false, clients: [], maxParallel: 2, timeoutMs: 90_000, uid: null, gid: null, command: 'claude' };
  assert.deepEqual(askConfig(undefined), defaults);
  assert.deepEqual(askConfig({ clients: 'phone', maxParallel: 0, timeoutSeconds: -1, uid: -5, gid: 'x', command: ' ' }), defaults);
  assert.deepEqual(
    askConfig({ clients: [' phone ', '', 7], maxParallel: 4, timeoutSeconds: 30, uid: 65534, gid: 65534, command: '/opt/claude' }),
    { enabled: false, clients: ['phone'], maxParallel: 4, timeoutMs: 30_000, uid: 65534, gid: 65534, command: '/opt/claude' },
  );
});

test('a request needs a prompt and well-formed options', () => {
  assert.deepEqual(parseAskRequest({ prompt: 'hi' }), { prompt: 'hi', system: null, model: 'sonnet', effort: null, stream: false, webSearch: false });
  assert.deepEqual(
    parseAskRequest({ prompt: 'hi', system: 's', model: 'claude-opus-5-5[1m]', effort: 'low', stream: true, webSearch: true }),
    { prompt: 'hi', system: 's', model: 'claude-opus-5-5[1m]', effort: 'low', stream: true, webSearch: true },
  );
  for (const [body, message] of [
    [null, /JSON object/], [[], /JSON object/], [{}, /"prompt"/], [{ prompt: '  ' }, /"prompt"/], [{ prompt: 7 }, /"prompt"/],
    [{ prompt: 'x', system: 7 }, /"system"/], [{ prompt: 'x', effort: 'huge' }, /"effort"/], [{ prompt: 'x', stream: 'yes' }, /"stream"/], [{ prompt: 'x', webSearch: 1 }, /"webSearch"/],
    // A model is an argument of its own; one that reads as a flag must not be.
    [{ prompt: 'x', model: '--mcp-config' }, /"model"/], [{ prompt: 'x', model: 'a b' }, /"model"/],
  ]) {
    assert.throws(() => parseAskRequest(body), failsWith(400, message), JSON.stringify(body));
  }
});

test('an answer carries the text, the model that served it and its usage', async () => {
  await withRunner({}, async runner => {
    assert.deepEqual(await ask(runner, 'colours'), {
      text: 'Red and blue \u{1F535}.', model: 'claude-served-1', stop_reason: 'end_turn', webUsed: false,
      usage: { input_tokens: 52, output_tokens: 8, cache_read_input_tokens: 3, cache_creation_input_tokens: 1 },
    });
  });
});

test('text is handed over as it arrives, without the thinking', async () => {
  await withRunner({}, async runner => {
    const parts = [];
    const answer = await ask(runner, 'colours', { onText: t => parts.push(t) });
    assert.equal(parts.length, 2);
    assert.equal(parts.join(''), answer.text);
  });
});

test('the CLI is locked down and runs on the caller\'s key', async () => {
  process.env.ASK_TEST_SECRET = 'server-secret';
  try {
    await withRunner({}, async runner => {
      const seen = JSON.parse((await ask(runner, 'report', { system: 'Be brief.', effort: 'low', model: 'haiku' })).text);
      const after = flag => seen.args[seen.args.indexOf(flag) + 1];
      assert.equal(after('--tools'), '');
      for (const flag of ['-p', '--bare', '--strict-mcp-config', '--no-session-persistence', '--disable-slash-commands']) {
        assert.ok(seen.args.includes(flag), flag);
      }
      assert.equal(after('--model'), 'haiku');
      assert.equal(after('--effort'), 'low');
      assert.equal(seen.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:3456');
      assert.equal(seen.env.ANTHROPIC_API_KEY, 'tc-phone');
      assert.equal(seen.env.ASK_TEST_SECRET, undefined, 'the server\'s environment is not passed on');
      assert.deepEqual(seen.files, [], 'an empty working directory');
      assert.ok(seen.env.HOME && seen.env.HOME !== process.env.HOME);
    });
  } finally {
    delete process.env.ASK_TEST_SECRET;
  }
});

test('web search gives the CLI that one tool and no way to read a file', async () => {
  await withRunner({}, async runner => {
    const report = async webSearch => JSON.parse((await ask(runner, 'report', { webSearch })).text);
    const [plain, web] = [await report(false), await report(true)];
    const after = (seen, flag) => seen.args[seen.args.indexOf(flag) + 1];
    assert.equal(after(plain, '--tools'), '');
    assert.ok(!plain.args.includes('--allowedTools'));
    assert.equal(after(web, '--tools'), 'WebSearch');
    assert.equal(after(web, '--allowedTools'), 'WebSearch');
    assert.equal(after(web, '--permission-mode'), 'dontAsk');
    // --bare has no WebSearch to give; these two stand in for what it leaves out.
    for (const flag of ['--safe-mode', '--restricted', '--strict-mcp-config', '--no-session-persistence', '--disable-slash-commands']) {
      assert.ok(web.args.includes(flag), flag);
    }
    assert.ok(!web.args.includes('--bare'));
    // Outside --bare the CLI swaps an "@/path" in the prompt for that file's
    // contents, tools or no tools.
    for (const seen of [plain, web]) assert.equal(seen.env.CLAUDE_CODE_DISABLE_ATTACHMENTS, '1');
  });
});

test('an answer says whether the web was used, and leaves out what came before the search', async () => {
  await withRunner({}, async runner => {
    const searched = await ask(runner, 'search', { webSearch: true });
    assert.equal(searched.webUsed, true);
    assert.equal(searched.text, 'Node 26.');
    assert.equal((await ask(runner, 'colours', { webSearch: true })).webUsed, false, 'allowed, but not used');
  });
});

test('private text reaches the CLI by file and stdin, never as an argument', async () => {
  await withRunner({}, async runner => {
    const seen = JSON.parse((await ask(runner, 'report', { system: 'private system' })).text);
    assert.equal(seen.system, 'private system');
    assert.equal(seen.input.trim(), 'report');
    assert.ok(!seen.args.some(a => a.includes('private system') || a.includes('report')), seen.args.join(' '));
    // The CLI takes a prompt that starts with "/" for a command and answers it
    // itself; a line break in front makes it text for the model.
    assert.ok(seen.input.startsWith('\n'));
  });
});

test('nothing is left behind by a run that ends, fails or is cut off', async () => {
  await withRunner({ timeoutSeconds: 1 }, async (runner, baseDir) => {
    await ask(runner, 'colours');
    await assert.rejects(ask(runner, 'fail'));
    await assert.rejects(ask(runner, 'hang'));
    assert.deepEqual(await readdir(baseDir), []);
  });
});

test('directories a killed server left behind are swept, running ones are not', async () => {
  await withRunner({}, async (runner, baseDir) => {
    const old = new Date(Date.now() - 3600_000);
    for (const name of ['teamclaude-ask-old', 'teamclaude-ask-fresh', 'someone-elses']) await mkdir(join(baseDir, name));
    await utimes(join(baseDir, 'teamclaude-ask-old'), old, old);
    await utimes(join(baseDir, 'someone-elses'), old, old);
    await ask(runner, 'colours');
    assert.deepEqual((await readdir(baseDir)).sort(), ['someone-elses', 'teamclaude-ask-fresh']);
  });
});

test('failures become readable errors', async () => {
  await withRunner({ timeoutSeconds: 1 }, async runner => {
    await assert.rejects(ask(runner, 'fail'), failsWith(502, /API Error: 429 pool is spent/));
    await assert.rejects(ask(runner, 'crash'), failsWith(502, /cannot start/));
    await assert.rejects(ask(runner, 'silent'), failsWith(502, /no answer/));
    await assert.rejects(ask(runner, 'hang'), failsWith(504, /within 1 second/));
  });
  await withRunner({ command: '/nonexistent/claude' }, async runner => {
    await assert.rejects(ask(runner, 'colours'), failsWith(503, /not found on the server/));
  });
});

test('no more than maxParallel run at once, and a finished run frees its place', async () => {
  await withRunner({ maxParallel: 1 }, async runner => {
    const stop = new AbortController();
    const first = ask(runner, 'hang', { signal: stop.signal });
    await assert.rejects(ask(runner, 'colours'), failsWith(429, /1 .*already running/));
    stop.abort();
    await assert.rejects(first, failsWith(499, /cancelled/));
    assert.equal((await ask(runner, 'colours')).stop_reason, 'end_turn');
  });
});

test('as root it refuses to run without an unprivileged user to run as', async () => {
  for (const ids of [{}, { uid: 0, gid: 0 }, { uid: 65534 }, { uid: 65534, gid: 0 }]) {
    await withRunner(ids, async runner => {
      await assert.rejects(ask(runner, 'colours'), failsWith(503, /proxy\.ask\.uid/), JSON.stringify(ids));
    }, { getuid: () => 0 });
  }
});

test('the run directory is private to the user the CLI runs as', async () => {
  await withRunner({}, async (runner, baseDir) => {
    const stop = new AbortController();
    const run = ask(runner, 'hang', { signal: stop.signal });
    let names = [];
    for (let i = 0; i < 200 && !names.length; i++) {
      names = await readdir(baseDir);
      await new Promise(r => setTimeout(r, 5));
    }
    assert.equal((await stat(join(baseDir, names[0]))).mode & 0o777, 0o700);
    stop.abort();
    await assert.rejects(run);
  });
});
