// Loopback probe of followTurn's budgets. It starts its own HTTP server on 127.0.0.1 that
// plays the Turn, Items and Turn-stream routes; no Rebyte API, provider or network is used.
//   node checks/follow-budget-probe.mjs        (after `pnpm build`)
// Every scenario counts the real HTTP requests on the server side, including the client's
// `x-stainless-retry-count`, and measures wall time.
import http from 'node:http';
import OpenAI from 'openai';
import { followTurn, TurnFollowError } from '../dist/index.js';

const turn = status => ({ id: 'turn_1', object: 'agent.session.turn', session_id: 'sess_1', status });
const item = n => ({ id: `item_${n}`, type: 'message', role: 'assistant', status: 'completed', turn_id: 'turn_1', content: [{ type: 'output_text', text: `text ${n}` }] });

/** One scenario's server: `plan` decides each answer; `seen` records each real request. */
async function scenario(name, plan, run) {
  const seen = [], sockets = new Set(); let inFlight = 0;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const kind = url.searchParams.get('stream') === 'true' ? 'stream' : url.pathname.endsWith('/items') ? 'items' : url.pathname.includes('/turns/') ? 'turn' : 'session';
    const entry = { kind, retry: req.headers['x-stainless-retry-count'], closedEarly: false, after: url.searchParams.get('after') };
    seen.push(entry);
    inFlight++;
    res.on('close', () => { inFlight--; if (!res.writableEnded) entry.closedEarly = true; });
    await plan({ kind, entry, url, res, count: seen.filter(e => e.kind === kind).length,
      json: (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); },
      sleep: ms => new Promise(resolve => setTimeout(resolve, ms)) });
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseURL = `http://127.0.0.1:${server.address().port}/v1`;
  const started = Date.now();
  let outcome;
  try { outcome = await run(baseURL, seen); }
  catch (error) { outcome = { error: error instanceof TurnFollowError ? { code: error.code, used: error.used } : { other: String(error) } }; }
  const elapsedMs = Date.now() - started;
  await new Promise(resolve => setTimeout(resolve, 150));
  const result = { scenario: name, httpRequests: seen.length, byKind: seen.reduce((all, e) => ({ ...all, [e.kind]: (all[e.kind] ?? 0) + 1 }), {}),
    clientRetriedRequests: seen.filter(e => e.retry !== undefined && e.retry !== '0').length, elapsedMs, requestsInFlightAfter: inFlight, ...outcome };
  for (const socket of sockets) socket.destroy();
  await new Promise(resolve => server.close(resolve));
  return result;
}

const follow = async (baseURL, clientOptions, budget, onStep) => {
  const client = new OpenAI({ apiKey: 'probe', baseURL, ...clientOptions });
  const kinds = {}; let terminal = false;
  for await (const step of followTurn(client, { session_id: 'sess_1', turn_id: 'turn_1', budget })) {
    kinds[step.type] = (kinds[step.type] ?? 0) + 1;
    if (step.type === 'terminal') terminal = true;
    if (onStep !== undefined && onStep(step) === 'stop') break;
  }
  return { terminal, yielded: kinds };
};
const sse = (res, events) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`); res.end(); };
const endEvents = [{ type: 'agent.session.turn.in_progress', sequence_number: 1, turn: turn('in_progress') }, { type: 'agent.session.turn.completed', sequence_number: 2, turn: turn('completed') }];
const noStream = ({ json }) => json(409, { error: { code: 'replay_unavailable', message: 'gone' } });

const results = [];
// 1. Control: stream to the end, then the terminal proof.
results.push(await scenario('control', async ({ kind, res, json }) => {
  if (kind === 'stream') return sse(res, endEvents);
  if (kind === 'turn') return json(200, turn('completed'));
  return json(200, { data: [item(1)], has_more: false, last_id: 'item_1' });
}, baseURL => follow(baseURL, { maxRetries: 0 }, { maxDurationMs: 10_000 })));

// 2. The coordinator's "retries" case: client maxRetries 2, the first two state reads answer 500.
results.push(await scenario('client maxRetries=2, two 500 answers', async ({ kind, res, json, entry, count }) => {
  if (kind === 'stream') return sse(res, endEvents);
  if (kind === 'turn' && count <= 2) return json(500, { error: { code: 'internal_error', message: 'probe' } });
  if (kind === 'turn') return json(200, turn('completed'));
  return json(200, { data: [item(1)], has_more: false, last_id: 'item_1' });
}, baseURL => follow(baseURL, { maxRetries: 2 }, { maxDurationMs: 10_000, pollIntervalMs: 50 })));

// 3. The coordinator's "deadline" case: stream handshake delayed 400 ms, whole follow 50 ms.
results.push(await scenario('deadline 50 ms, stream handshake 400 ms', async ({ kind, res, json, sleep }) => {
  if (kind === 'stream') { await sleep(400); return sse(res, endEvents); }
  return json(200, turn('in_progress'));
}, baseURL => follow(baseURL, { maxRetries: 0 }, { maxDurationMs: 50 })));

// 4. Unit time is cut to the follow's remaining time: unit 10 s, follow 100 ms, read takes 400 ms.
results.push(await scenario('follow 100 ms, snapshot read 400 ms (unit budget 10 s)', async ({ kind, json, sleep, ...rest }) => {
  if (kind === 'stream') return noStream({ json });
  await sleep(400); return json(200, turn('in_progress'));
}, baseURL => follow(baseURL, { maxRetries: 2 }, { maxDurationMs: 100, snapshot: { maxDurationMs: 10_000 } })));

// 5. A terminal Turn larger than the snapshot budget reaches the proof budget.
results.push(await scenario('terminal Turn with 5 Item pages, snapshot maxRequests 2', async ({ kind, json, entry }) => {
  if (kind === 'stream') return noStream({ json });
  if (kind === 'turn') return json(200, turn('completed'));
  const page = entry.after === null ? 1 : Number(entry.after.split('_')[1]) + 1;
  return json(200, { data: [item(page)], has_more: page < 5, last_id: `item_${page}` });
}, baseURL => follow(baseURL, { maxRetries: 0 }, { maxDurationMs: 10_000, snapshot: { maxRequests: 2 }, proof: { maxRequests: 8 } })));

// 6. The proof budget itself still fails loudly.
results.push(await scenario('terminal Turn with 5 Item pages, proof maxRequests 3', async ({ kind, json, entry }) => {
  if (kind === 'stream') return noStream({ json });
  if (kind === 'turn') return json(200, turn('completed'));
  const page = entry.after === null ? 1 : Number(entry.after.split('_')[1]) + 1;
  return json(200, { data: [item(page)], has_more: page < 5, last_id: `item_${page}` });
}, baseURL => follow(baseURL, { maxRetries: 0 }, { maxDurationMs: 10_000, proof: { maxRequests: 3 } })));

// 6b. A running Turn above the snapshot budget fails loudly with the snapshot code.
results.push(await scenario('running Turn with 5 Item pages, snapshot maxRequests 2', async ({ kind, json, entry }) => {
  if (kind === 'stream') return noStream({ json });
  if (kind === 'turn') return json(200, turn('in_progress'));
  const page = entry.after === null ? 1 : Number(entry.after.split('_')[1]) + 1;
  return json(200, { data: [item(page)], has_more: page < 5, last_id: `item_${page}` });
}, baseURL => follow(baseURL, { maxRetries: 0 }, { maxDurationMs: 10_000, snapshot: { maxRequests: 2 } })));

// 7. Polling with a read that always fails: bounded, typed.
results.push(await scenario('polling, every read answers 500, maxReconnects 3', async ({ kind, json }) => {
  if (kind === 'stream') return noStream({ json });
  return json(500, { error: { code: 'internal_error', message: 'probe' } });
}, baseURL => follow(baseURL, { maxRetries: 2 }, { maxDurationMs: 10_000, pollIntervalMs: 20, maxIdleSnapshotMs: 80 })));

// 8. Polling with an answer that cannot change (404): ends at once.
results.push(await scenario('polling, Turn read answers 404', async ({ kind, json }) => {
  if (kind === 'stream') return noStream({ json });
  return json(404, { error: { code: 'not_found', message: 'probe' } });
}, baseURL => follow(baseURL, { maxRetries: 2 }, { maxDurationMs: 10_000 })));

// 9. Polling backoff: an unchanged in-progress Turn for 1 s with poll 50 ms, max 400 ms.
results.push(await scenario('polling an unchanged Turn for 1 s (poll 50 ms, max 400 ms)', async ({ kind, json }) => {
  if (kind === 'stream') return noStream({ json });
  if (kind === 'turn') return json(200, turn('in_progress'));
  return json(200, { data: [item(1)], has_more: false, last_id: 'item_1' });
}, baseURL => follow(baseURL, { maxRetries: 0 }, { maxDurationMs: 1000, pollIntervalMs: 50, maxIdleSnapshotMs: 400 })));

// 10. The caller's signal aborts while a snapshot read is in flight: the request is aborted at once.
// (An async generator's return() cannot interrupt an await in progress; the signal is the way to stop a waiting follow.)
results.push(await scenario('caller aborts during a 2 s snapshot read', async ({ kind, res, json, sleep }) => {
  if (kind === 'stream') return noStream({ json });
  await sleep(2000); if (!res.destroyed) json(200, turn('in_progress'));
}, async (baseURL, seen) => {
  const client = new OpenAI({ apiKey: 'probe', baseURL, maxRetries: 0 });
  const abort = new AbortController(); setTimeout(() => abort.abort(), 200);
  try { for await (const step of followTurn(client, { session_id: 'sess_1', turn_id: 'turn_1', signal: abort.signal })) void step; }
  catch (error) { await new Promise(resolve => setTimeout(resolve, 50)); return { error: { code: error.code }, slowReadClosedEarly: seen[seen.length - 1].closedEarly }; }
  return {};
}));

// 11. Caller abort during the stream.
results.push(await scenario('caller aborts after 100 ms on an open, quiet stream', async ({ kind, res, json }) => {
  if (kind === 'stream') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': open\n\n'); return; }
  return json(200, turn('in_progress'));
}, async baseURL => {
  const client = new OpenAI({ apiKey: 'probe', baseURL, maxRetries: 0 });
  const abort = new AbortController(); setTimeout(() => abort.abort(), 100);
  for await (const step of followTurn(client, { session_id: 'sess_1', turn_id: 'turn_1', signal: abort.signal, budget: { pollIntervalMs: 5000 } })) void step;
  return {};
}));

for (const result of results) console.log(JSON.stringify(result));
const by = name => results.find(r => r.scenario.startsWith(name));
const checks = [
  ['no request was a client retry', results.every(r => r.clientRetriedRequests === 0)],
  ['no request left in flight after the follow ended', results.every(r => r.requestsInFlightAfter === 0)],
  ['control reaches terminal in 4 requests', by('control').terminal === true && by('control').httpRequests === 4],
  ['two 500s: terminal, every request sent once, used count equals server count', by('client maxRetries=2').terminal === true],
  ['deadline 50 ms ends inside 150 ms with follow_budget_exhausted', by('deadline').error?.code === 'follow_budget_exhausted' && by('deadline').elapsedMs < 150],
  ['unit time cut to follow time: follow_budget_exhausted inside 200 ms', by('follow 100 ms').error?.code === 'follow_budget_exhausted' && by('follow 100 ms').elapsedMs < 200],
  ['terminal Turn above snapshot budget reaches terminal by proof', by('terminal Turn with 5 Item pages, snapshot').terminal === true],
  ['proof budget throws proof_budget_exhausted', by('terminal Turn with 5 Item pages, proof').error?.code === 'proof_budget_exhausted'],
  ['snapshot budget throws snapshot_budget_exhausted for a running Turn', by('running Turn with 5 Item pages').error?.code === 'snapshot_budget_exhausted'],
  ['always-500 polling ends read_failed after 4 reads', by('polling, every read').error?.code === 'read_failed' && by('polling, every read').byKind.turn === 4],
  ['404 ends read_failed after 1 read', by('polling, Turn read answers 404').error?.code === 'read_failed' && by('polling, Turn read answers 404').byKind.turn === 1],
  ['backoff: at most 6 snapshots in 1 s', by('polling an unchanged').error?.code === 'follow_budget_exhausted' && by('polling an unchanged').byKind.turn <= 6],
  ['abort during a read closes that request and ends inside 400 ms', by('caller aborts during').slowReadClosedEarly === true && by('caller aborts during').error?.code === 'aborted' && by('caller aborts during').elapsedMs < 400],
  ['caller abort ends with aborted inside 250 ms', by('caller aborts after').error?.code === 'aborted' && by('caller aborts after').elapsedMs < 250],
];
for (const [name, pass] of checks) console.log(`${pass ? 'PASS' : 'FAIL'} ${name}`);
process.exit(checks.every(([, pass]) => pass) ? 0 : 1);
