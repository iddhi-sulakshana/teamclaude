// POST /teamclaude/ask: one question, one answer, for a caller that has no
// Claude Code of its own. The server runs the genuine CLI (`claude -p`) pointed
// back at THIS proxy with the caller's own key, as the forecast's Explain does
// (forecast-explain.js), so the request is routed, limited and metered exactly
// like that caller's Claude Code would be.
//
// Off unless `proxy.ask.enabled` is true, and then only for the client keys
// `proxy.ask.clients` names: it turns a key into a plain HTTP API, which
// docs/compliance.md has a word about.
//
// The prompt may quote text other people wrote, so the CLI is given nothing to
// act with: no tools (or web search alone, when the caller asks for it), no
// MCP servers, no settings, no saved session, an empty directory, none of the
// server's environment, and never root. The text itself is not logged, and
// what has to be a file lives in memory where the system has a place for that,
// for as long as the run does.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chown, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { safeLine } from './safe-text.js';

export const ASK_PATH = '/teamclaude/ask';

const DEFAULT_MODEL = 'sonnet';
const DEFAULT_SYSTEM = 'Answer the request directly, in plain text.';
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
/** An alias or a model id, `[1m]` included. Never a leading dash: it is an argument of its own. */
const MODEL = /^[a-z0-9][\w.:@/-]{0,99}(\[\w{1,8}\])?$/i;

const MAX_BODY = 256 * 1024;
/** Longer than any line the CLI prints for a full-length answer. */
const MAX_LINE = 8 * 1024 * 1024;
const MAX_TIMEOUT_SECONDS = 600;
const RUN_PREFIX = 'teamclaude-ask-';
/** Past the longest run there can be: a directory this old was left by a server that was killed. */
const STALE_MS = 2 * MAX_TIMEOUT_SECONDS * 1000;

/**
 * @typedef {{ enabled: boolean, clients: string[], maxParallel: number, timeoutMs: number, uid: number|null, gid: number|null, command: string }} AskConfig
 * @typedef {{ prompt: string, system: string|null, model: string, effort: string|null, stream: boolean, webSearch: boolean }} AskRequest
 * @typedef {{ input_tokens: number, output_tokens: number, cache_read_input_tokens: number, cache_creation_input_tokens: number }} AskUsage
 * @typedef {{ text: string, model: string|null, stop_reason: string|null, webUsed: boolean, usage: AskUsage }} AskAnswer
 * @typedef {{ key: string, request: AskRequest, signal?: AbortSignal, onText?: (text: string) => void }} AskCall
 */

export class AskError extends Error {
  /** @param {number} status @param {string} message */
  constructor(status, message) {
    super(message);
    this.name = 'AskError';
    this.status = status;
  }
}

/**
 * `proxy.ask` with every value usable. Only a literal `true` switches it on.
 * @param {any} raw
 * @returns {AskConfig}
 */
export function askConfig(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  const whole = (/** @type {unknown} */ v, /** @type {number} */ min, /** @type {number} */ max) =>
    (typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : null);
  return {
    enabled: o.enabled === true,
    clients: (Array.isArray(o.clients) ? o.clients : [])
      .filter((/** @type {unknown} */ c) => typeof c === 'string' && c.trim())
      .map((/** @type {string} */ c) => c.trim()),
    maxParallel: whole(o.maxParallel, 1, 50) ?? 2,
    timeoutMs: (whole(o.timeoutSeconds, 1, MAX_TIMEOUT_SECONDS) ?? 90) * 1000,
    uid: whole(o.uid, 0, 2 ** 32 - 2),
    gid: whole(o.gid, 0, 2 ** 32 - 2),
    command: typeof o.command === 'string' && o.command.trim() ? o.command.trim() : 'claude',
  };
}

/**
 * @param {any} body the parsed request body
 * @returns {AskRequest}
 */
export function parseAskRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AskError(400, 'the body must be a JSON object');
  const { prompt, system = null, model = DEFAULT_MODEL, effort = null, stream = false, webSearch = false } = body;
  if (typeof prompt !== 'string' || !prompt.trim()) throw new AskError(400, '"prompt" must be a non-empty string');
  if (system !== null && typeof system !== 'string') throw new AskError(400, '"system" must be a string');
  if (typeof model !== 'string' || !MODEL.test(model)) throw new AskError(400, '"model" must be a model id or alias');
  if (effort !== null && !EFFORTS.includes(effort)) throw new AskError(400, `"effort" must be one of ${EFFORTS.join(', ')}`);
  if (typeof stream !== 'boolean') throw new AskError(400, '"stream" must be true or false');
  if (typeof webSearch !== 'boolean') throw new AskError(400, '"webSearch" must be true or false');
  return { prompt, system, model, effort, stream, webSearch };
}

/**
 * The CLI's arguments. Never the prompt or the system prompt: every user on
 * the machine can read a process's arguments.
 * @param {AskRequest} request
 * @param {string} systemFile
 */
function askArgs(request, systemFile) {
  return [
    '-p',
    // --bare drops the most, WebSearch included. With a search, the next two do
    // its work: no customizations, and no file outside the empty directory.
    ...(request.webSearch
      ? ['--safe-mode', '--restricted', '--tools', 'WebSearch', '--allowedTools', 'WebSearch', '--permission-mode', 'dontAsk']
      : ['--bare', '--tools', '']),
    '--model', request.model,
    ...(request.effort ? ['--effort', request.effort] : []),
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--system-prompt-file', systemFile,
    '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
  ];
}

/**
 * The CLI's whole environment: what it needs to run and to reach this proxy,
 * and nothing of the server's own.
 * @param {{ port: number, key: string, home: string }} opts
 * @returns {NodeJS.ProcessEnv}
 */
function askEnv({ port, key, home }) {
  return {
    PATH: process.env.PATH,
    LANG: process.env.LANG || 'C.UTF-8',
    HOME: home,
    TMPDIR: home,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
    ANTHROPIC_API_KEY: key,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    // Or an "@/path" in the prompt is replaced with that file's contents, with
    // no tool involved: a line in a quoted chat could read the server's files.
    CLAUDE_CODE_DISABLE_ATTACHMENTS: '1',
    // The proxy already retries and fails over; the CLI's own ten retries only
    // turn a refusal the caller could act on into a timeout.
    CLAUDE_CODE_MAX_RETRIES: '1',
  };
}

/** Reads the CLI's stream-json: text as it comes, then the closing result line. */
class AnswerReader {
  /** @param {(text: string) => void} onText */
  constructor(onText) {
    this.onText = onText;
    this.pending = '';
    /** @type {string|null} the model that answered, not the one that was asked for */
    this.model = null;
    /** Whether a tool was called. The usage counters stay at zero for a search the CLI made. */
    this.toolUsed = false;
    /** @type {any} */
    this.result = null;
  }

  /** @param {string} chunk */
  feed(chunk) {
    const lines = (this.pending + chunk).split('\n');
    this.pending = lines.pop() ?? '';
    for (const line of lines) this.line(line);
  }

  end() {
    this.line(this.pending);
    this.pending = '';
  }

  /** @param {string} line */
  line(line) {
    /** @type {any} */
    let msg;
    try { msg = JSON.parse(line); } catch { return; } // a warning printed between the events
    if (msg?.type === 'result') { this.result = msg; return; }
    if (msg?.type === 'assistant' && Array.isArray(msg.message?.content)) {
      this.toolUsed ||= msg.message.content.some((/** @type {any} */ block) => /tool_use$/.test(block?.type));
    }
    if (msg?.type !== 'stream_event') return;
    const event = msg.event;
    if (event?.type === 'message_start' && typeof event.message?.model === 'string') this.model = event.message.model;
    if (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta' && event.delta.text) this.onText(event.delta.text);
  }

  /** @returns {AskAnswer|null} */
  answer() {
    const r = this.result;
    if (!r || r.is_error || typeof r.result !== 'string' || !r.result) return null;
    const count = (/** @type {string} */ field) => (Number.isFinite(r.usage?.[field]) ? r.usage[field] : 0);
    return {
      text: r.result,
      model: this.model,
      stop_reason: typeof r.stop_reason === 'string' ? r.stop_reason : null,
      webUsed: this.toolUsed, // web search is the only tool there is
      usage: {
        input_tokens: count('input_tokens'),
        output_tokens: count('output_tokens'),
        cache_read_input_tokens: count('cache_read_input_tokens'),
        cache_creation_input_tokens: count('cache_creation_input_tokens'),
      },
    };
  }
}

/** @param {string} text */
const lastLine = text => safeLine(text.trim().split('\n').pop() ?? '', 300);

export class AskRunner {
  /**
   * @param {object} opts
   * @param {number} opts.port             this proxy's port, which the CLI is pointed at
   * @param {() => unknown} opts.getConfig `proxy.ask`, read on every call so a reload applies
   * @param {() => number|undefined} [opts.getuid]
   * @param {string} [opts.baseDir]        where the run directories go
   */
  constructor({ port, getConfig, getuid = () => process.getuid?.(), baseDir = existsSync('/dev/shm') ? '/dev/shm' : tmpdir() }) {
    this.port = port;
    this.getConfig = getConfig;
    this.getuid = getuid;
    this.baseDir = baseDir;
    this.running = 0;
  }

  /**
   * @param {AskCall} call
   * @returns {Promise<AskAnswer>}
   */
  async ask(call) {
    const config = askConfig(this.getConfig());
    /** @type {{ uid: number, gid: number }|null} */
    let runAs = null;
    if (this.getuid() === 0) {
      if (!config.uid || !config.gid) {
        throw new AskError(503, 'this server runs as root; set proxy.ask.uid and proxy.ask.gid to an unprivileged user for Claude to run as');
      }
      runAs = { uid: config.uid, gid: config.gid };
    }
    if (this.running >= config.maxParallel) {
      throw new AskError(429, `${this.running} ask ${this.running === 1 ? 'request is' : 'requests are'} already running; try again shortly`);
    }
    this.running++;
    /** @type {string|null} */
    let dir = null;
    try {
      await this.sweep();
      dir = await mkdtemp(join(this.baseDir, RUN_PREFIX)); // 0700
      const cwd = join(dir, 'work');
      const systemFile = join(dir, 'system.txt');
      await mkdir(cwd);
      await writeFile(systemFile, call.request.system || DEFAULT_SYSTEM, { mode: 0o600 });
      if (runAs) for (const path of [systemFile, cwd, dir]) await chown(path, runAs.uid, runAs.gid);
      return await this.run(config, call, { cwd, home: dir, systemFile, runAs });
    } finally {
      this.running--;
      if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    }
  }

  /** Remove what runs of a server that was killed left behind. */
  async sweep() {
    for (const name of await readdir(this.baseDir).catch(() => /** @type {string[]} */ ([]))) {
      if (!name.startsWith(RUN_PREFIX)) continue;
      const path = join(this.baseDir, name);
      const age = await stat(path).then(s => Date.now() - s.mtimeMs, () => 0);
      if (age > STALE_MS) await rm(path, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * @param {AskConfig} config
   * @param {AskCall} call
   * @param {{ cwd: string, home: string, systemFile: string, runAs: { uid: number, gid: number }|null }} place
   * @returns {Promise<AskAnswer>}
   */
  run(config, { key, request, signal, onText = () => {} }, { cwd, home, systemFile, runAs }) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(new AskError(499, 'cancelled by the caller')); return; }
      const reader = new AnswerReader(onText);
      let stderr = '';
      /** @type {AskError|null} why the run was stopped, when it did not stop by itself */
      let stopped = null;
      const child = spawn(config.command, askArgs(request, systemFile), {
        cwd, env: askEnv({ port: this.port, key, home }), stdio: ['pipe', 'pipe', 'pipe'], ...runAs,
      });
      /** @param {AskError} why */
      const stop = why => { stopped ??= why; child.kill('SIGKILL'); };
      const seconds = config.timeoutMs / 1000;
      const timer = setTimeout(() => stop(new AskError(504, `Claude did not answer within ${seconds} second${seconds === 1 ? '' : 's'}`)), config.timeoutMs);
      const onAbort = () => stop(new AskError(499, 'cancelled by the caller'));
      signal?.addEventListener('abort', onAbort, { once: true });
      const settled = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); };

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (/** @type {string} */ chunk) => {
        if (stopped) return;
        reader.feed(chunk);
        if (reader.pending.length > MAX_LINE) stop(new AskError(502, 'the Claude Code CLI printed more than an answer'));
      });
      child.stderr.on('data', (/** @type {string} */ chunk) => { stderr = (stderr + chunk).slice(-4096); });
      child.once('error', err => {
        settled();
        const { code } = /** @type {{ code?: string }} */ (err);
        reject(code === 'ENOENT'
          ? new AskError(503, 'Claude Code CLI not found on the server')
          : new AskError(503, `could not start the Claude Code CLI (${safeLine(code || 'unknown error', 40)})`));
      });
      child.once('close', code => {
        settled();
        if (stopped) { reject(stopped); return; }
        reader.end();
        const answer = reader.answer();
        if (answer) { resolve(answer); return; }
        const said = typeof reader.result?.result === 'string' ? reader.result.result : stderr;
        reject(new AskError(502, lastLine(said) || `Claude gave no answer (exit code ${code})`));
      });
      // A CLI that exits without reading closes the pipe under us; how it
      // ended is the report, not the EPIPE.
      child.stdin.on('error', () => {});
      // The line break keeps a prompt that starts with "/" a prompt: the CLI
      // takes it for a command otherwise, and answers it itself.
      child.stdin.end('\n' + request.prompt);
    });
  }
}

/**
 * Serve POST /teamclaude/ask. The caller's key has already passed the proxy's
 * own gates (a disabled or paused user never gets here).
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {object} opts
 * @param {unknown} opts.settings       `proxy.ask`
 * @param {string|null} opts.client     the name the caller's key authenticated as
 * @param {string} opts.key             that key
 * @param {((call: AskCall) => Promise<AskAnswer>)|undefined} opts.ask
 * @param {(req: import('node:http').IncomingMessage, limit: number) => Promise<string>} opts.readBody
 */
export async function serveAsk(req, res, { settings, client, key, ask, readBody }) {
  /** @param {number} status @param {object} body */
  const json = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const config = askConfig(settings);
  if (!config.enabled) { json(404, { ok: false, error: 'ask is turned off' }); return; }
  if (!client || !config.clients.includes(client)) { json(403, { ok: false, error: 'this key is not allowed to use ask' }); return; }
  if (!ask) { json(501, { ok: false, error: 'ask not supported' }); return; }

  /** @type {AskRequest} */
  let request;
  try {
    request = parseAskRequest(JSON.parse(await readBody(req, MAX_BODY)));
  } catch (err) {
    const { message } = /** @type {Error} */ (err);
    if (err instanceof AskError) json(err.status, { ok: false, error: message });
    else if (message === 'body too large') json(413, { ok: false, error: 'request body too large' });
    else json(400, { ok: false, error: 'invalid request body' });
    return;
  }

  // The status line waits for the first text, so a run that fails before it
  // says anything is still an ordinary HTTP error.
  /** @param {string} event @param {object} data */
  const send = (event, data) => {
    if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const hungUp = new AbortController();
  res.once('close', () => { if (!res.writableFinished) hungUp.abort(); });
  const startedAt = Date.now();
  const took = () => `${((Date.now() - startedAt) / 1000).toFixed(1)}s`;
  const who = safeLine(client, 64);
  try {
    const answer = await ask({
      key, request, signal: hungUp.signal,
      onText: request.stream ? text => send('text', { text }) : undefined,
    });
    console.log(`[TeamClaude] Ask by "${who}": ${safeLine(answer.model ?? 'unknown model', 80)}, ${took()}`);
    if (request.stream) { send('done', { ok: true, ...answer }); res.end(); } else json(200, { ok: true, ...answer });
  } catch (err) {
    // An AskError's message is written for the caller, and may quote what the
    // CLI said; the log gets the status alone. Anything else may name paths,
    // so the caller gets none of it.
    const known = err instanceof AskError;
    const status = known ? err.status : 500;
    const body = { ok: false, error: known ? err.message : 'ask failed' };
    console.error(`[TeamClaude] Ask by "${who}" failed: ${status}, ${took()}${known ? '' : ` (${safeLine(/** @type {any} */ (err)?.code ?? 'unexpected error', 40)})`}`);
    if (hungUp.signal.aborted) return;
    if (res.headersSent) { send('error', body); res.end(); } else json(status, body);
  }
}
