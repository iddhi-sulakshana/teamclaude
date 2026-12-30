import http from 'node:http';

// A Bot API server of our own: enough of getMe, getUpdates and sendMessage for
// the bot to run against, with the calls it got kept for the test to read. It
// lives outside test/ for the same reason spawn-server.js does.

const TOKEN = '123456789:AAfake-token_for-tests-0123456789abc';

/**
 * @returns {Promise<{ apiBase: string, token: string, sent: { method: string, params: any }[], polls: () => number, messages: () => any[], push: (message: any) => void, failNext: (status: number, body: any, method?: string) => void, until: (check: () => any, ms?: number) => Promise<any>, stop: () => Promise<void> }>}
 */
export async function startFakeTelegram() {
  /** @type {{ method: string, params: any }[]} */
  const sent = [];
  /** @type {{ update_id: number, message: any }[]} */
  let queue = [];
  /** @type {{ status: number, body: any, method?: string }[]} */
  const failures = [];
  /** @type {Set<() => void>} */
  const waiting = new Set();
  let polls = 0;
  let nextUpdate = 1;
  let nextMessage = 1000;

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const answer = (/** @type {number} */ status, /** @type {any} */ body) => {
        if (res.writableEnded) return;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(typeof body === 'string' ? body : JSON.stringify(body));
      };
      const match = /^\/bot([^/]+)\/(\w+)$/.exec(req.url || '');
      if (!match || match[1] !== TOKEN) { answer(404, { ok: false, error_code: 404, description: 'Not Found' }); return; }
      const method = match[2];
      const params = raw ? JSON.parse(raw) : {};
      if (method === 'getUpdates') polls++; else sent.push({ method, params });

      const failure = failures.findIndex(f => !f.method || f.method === method);
      if (failure >= 0) {
        const { status, body } = failures.splice(failure, 1)[0];
        answer(status, body);
        return;
      }
      if (method === 'getMe') { answer(200, { ok: true, result: { id: 1, is_bot: true, username: 'test_bot' } }); return; }
      if (method === 'sendMessage') { answer(200, { ok: true, result: { message_id: nextMessage++, chat: { id: params.chat_id } } }); return; }
      if (method !== 'getUpdates') { answer(200, { ok: true, result: true }); return; }

      // The long poll: everything from `offset` on, or a wait for the next push.
      queue = queue.filter(u => u.update_id >= (params.offset || 0));
      const deliver = () => { waiting.delete(deliver); clearTimeout(timer); answer(200, { ok: true, result: queue }); };
      const timer = setTimeout(deliver, queue.length ? 0 : (params.timeout || 0) * 1000);
      res.on('close', () => { waiting.delete(deliver); clearTimeout(timer); });
      if (!queue.length) waiting.add(deliver);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());

  return {
    apiBase: `http://127.0.0.1:${port}`,
    token: TOKEN,
    sent,
    polls: () => polls,
    messages: () => sent.filter(c => c.method === 'sendMessage').map(c => c.params),
    push(message) {
      queue.push({ update_id: nextUpdate++, message });
      for (const deliver of [...waiting]) deliver();
    },
    failNext(status, body, method) { failures.push({ status, body, method }); },
    async until(check, ms = 5000) {
      const deadline = Date.now() + ms;
      for (;;) {
        const value = await check();
        if (value) return value;
        if (Date.now() > deadline) throw new Error(`not within ${ms} ms: ${check}`);
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    },
    stop: () => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
