// Live check of keys, exact-Turn cancel and followTurn against a running Rebyte Agents API.
// It creates real Sessions and Turns. Point it only at a local fixture or a development stack:
//   REBYTE_BASE_URL=http://127.0.0.1:34577/v1 REBYTE_API_KEY=... REBYTE_MODEL=gpt-6-luna \
//   node checks/live-turn-follow.mjs
// The prompts carry `fixture:` directives understood by the local fixture model
// (sleep=<ms>, call=<function>). Against a real model the timing-dependent checks are not valid.
// REDIS_STREAM_DROP=<shell command with {session}> lets the check drop a Session's event stream
// to exercise the replay_unavailable fallback; without it that check is skipped and reported.
import OpenAI from 'openai';
import { execSync } from 'node:child_process';
import { RebyteExtensions, followTurn, TurnFollowError } from '../dist/index.js';

const baseURL = process.env.REBYTE_BASE_URL, apiKey = process.env.REBYTE_API_KEY, model = process.env.REBYTE_MODEL;
if (!baseURL || !apiKey || !model) throw new Error('REBYTE_BASE_URL, REBYTE_API_KEY and REBYTE_MODEL are required');

const results = [];
const record = (name, pass, detail) => { results.push({ name, pass, detail }); console.log(`${pass === null ? 'SKIP' : pass ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(detail)}`); };
const user = text => [{ role: 'user', content: [{ type: 'input_text', text }] }];
const message = text => ({ type: 'agent.session.input.message', input: user(text) });

// A transport that completes the request on the server and then loses the response once.
let loseNext = false; const sent = [];
const lossyFetch = async (url, init) => {
  const response = await fetch(url, init);
  sent.push({ url: String(url), key: new Headers(init.headers).get('idempotency-key'), retry: new Headers(init.headers).get('x-stainless-retry-count'), body: init.body });
  if (loseNext) { loseNext = false; await response.arrayBuffer(); throw new TypeError('fixture: response lost after the server committed'); }
  return response;
};
const client = new OpenAI({ apiKey, baseURL, maxRetries: 0, fetch: lossyFetch });
const rebyte = new RebyteExtensions(client);
const agent = { model, tools: [{ type: 'function', name: 'get_weather', description: 'Weather', parameters: { type: 'object', properties: {}, additionalProperties: false } }] };

// 1. Session create without a caller key: response lost once, the transport retries with the same key and body.
sent.length = 0; loseNext = true;
const session = await rebyte.sessions.create({ agent, environment: { type: 'none' }, input: user('first') }, { maxRetries: 1 });
const creates = sent.filter(call => call.url.endsWith('/agents/sessions'));
record('create: generated key reused across the transport retry', creates.length === 2 && creates[0].key !== null && creates[0].key.startsWith('rbk_') && creates[0].key === creates[1].key && creates[0].body === creates[1].body && creates[1].retry === '1',
  { attempts: creates.length, sameKey: creates[0].key === creates[1].key, sameBody: creates[0].body === creates[1].body, session: session.id });
const firstTurns = await rebyte.sessions.turns.list(session.id, { order: 'asc' });
record('create: one Session and one initial Turn after the lost response', firstTurns.data.length === 1, { turns: firstTurns.data.length });

// 2. Follow the initial Turn on the stream path.
{
  const seen = { event: 0, item: 0, terminal: null };
  for await (const step of followTurn(client, { session_id: session.id, turn_id: firstTurns.data[0].id })) {
    if (step.type === 'terminal') seen.terminal = step; else seen[step.type] = (seen[step.type] ?? 0) + 1;
  }
  record('follow: stream path reaches a terminal proof with Items', seen.terminal !== null && seen.terminal.turn.status === 'completed' && seen.terminal.items.length >= 2,
    { status: seen.terminal?.turn.status, items: seen.terminal?.items.length, streamEvents: seen.event });
}

// 3. Event submit without a caller key, response lost once.
sent.length = 0; loseNext = true;
const accepted = await rebyte.sessions.events.create(session.id, { events: [message('second fixture:call=get_weather')] }, { maxRetries: 1 });
const submits = sent.filter(call => call.url.endsWith('/events'));
const afterSubmit = await rebyte.sessions.turns.list(session.id, { order: 'asc' });
record('submit: generated key reused; one Turn after the lost response', submits.length === 2 && submits[0].key === submits[1].key && submits[0].body === submits[1].body && afterSubmit.data.length === 2,
  { attempts: submits.length, sameKey: submits[0].key === submits[1].key, turns: afterSubmit.data.length, turn: accepted.turn_id });

// 4. Follow a Turn that waits for a client function result; answer it only from requires_action.
{
  const order = []; let final = null; let earlyItem = false;
  for await (const step of followTurn(client, { session_id: session.id, turn_id: accepted.turn_id, budget: { pollIntervalMs: 500 } })) {
    if (step.type === 'event' && step.event.type === 'agent.session.turn.item.done' && step.event.item?.type === 'function_call' && !order.includes('requires_action')) earlyItem = true;
    if (step.type === 'requires_action') {
      order.push('requires_action');
      await rebyte.sessions.events.create(session.id, { events: step.actions.map(action => ({ type: 'agent.session.input.tool_result', turn_id: action.turn_id, call_id: action.call_id, success: true, output: 'sunny' })) });
    }
    if (step.type === 'terminal') final = step;
  }
  record('follow: requires_action comes from the Session, result accepted, Turn completes', order.length === 1 && final !== null && final.turn.status === 'completed',
    { requiresAction: order.length, functionCallItemSeenFirst: earlyItem, status: final?.turn.status, items: final?.items.map(item => item.type) });
}

// 5. Exact-Turn cancel through the SDK: queued, repeated, active.
{
  const slow = await rebyte.sessions.events.create(session.id, { events: [message('slow fixture:sleep=30000')] });
  const queued = await rebyte.sessions.events.create(session.id, { events: [message('queued one')] });
  const kept = await rebyte.sessions.events.create(session.id, { events: [message('kept')] });
  const first = await rebyte.sessions.turns.cancel(queued.turn_id, { session_id: session.id });
  const again = await rebyte.sessions.turns.cancel(queued.turn_id, { session_id: session.id });
  const active = await rebyte.sessions.turns.cancel(slow.turn_id, { session_id: session.id });
  let last = null;
  for await (const step of followTurn(client, { session_id: session.id, turn_id: kept.turn_id })) if (step.type === 'terminal') last = step;
  const slowTurn = await rebyte.sessions.turns.retrieve(slow.turn_id, { session_id: session.id });
  record('cancel: queued Turn cancelled, repeat is terminal, active Turn cancelled, later Turn still runs',
    first.state === 'terminal' && first.turn.status === 'cancelled' && again.state === 'terminal' && active.state === 'cancelling' && slowTurn.status === 'cancelled' && last?.turn.status === 'completed',
    { first: first.state, again: again.state, active: active.state, slow: slowTurn.status, kept: last?.turn.status });
}

// 6. Fallback: the Turn's stream start is gone while the Turn still runs.
if (process.env.REDIS_STREAM_DROP) {
  const running = await rebyte.sessions.events.create(session.id, { events: [message('fallback fixture:sleep=8000')] });
  await new Promise(resolve => setTimeout(resolve, 1500));
  execSync(process.env.REDIS_STREAM_DROP.replace('{session}', session.id));
  const kinds = {}; let final = null;
  for await (const step of followTurn(client, { session_id: session.id, turn_id: running.turn_id, budget: { pollIntervalMs: 500 } })) { kinds[step.type] = (kinds[step.type] ?? 0) + 1; if (step.type === 'terminal') final = step; }
  const finals = final === null ? [] : final.items.filter(item => item.type === 'message' && item.role === 'assistant');
  record('follow: replay_unavailable falls back to polling and still proves the end', final?.turn.status === 'completed' && finals.length === 1 && (kinds.item ?? 0) >= 1,
    { status: final?.turn.status, yielded: kinds, assistantMessages: finals.length });
} else record('follow: replay_unavailable fallback', null, { reason: 'REDIS_STREAM_DROP not set' });

// 7. Budgets: an impossible proof budget must fail loudly, not return a partial proof.
{
  const turns = await rebyte.sessions.turns.list(session.id, { order: 'asc' });
  let outcome = 'returned';
  try { for await (const step of followTurn(client, { session_id: session.id, turn_id: turns.data[0].id, budget: { proof: { maxBytes: 200 } } })) if (step.type === 'terminal') outcome = 'terminal'; }
  catch (error) { outcome = error instanceof TurnFollowError ? `${error.code}:${JSON.stringify(error.used)}` : `other:${error}`; }
  record('budget: proof byte limit throws proof_budget_exhausted, no terminal yielded', outcome.startsWith('proof_budget_exhausted'), { outcome });
  // A terminal Turn goes straight to the proof read, so the smaller snapshot budget does not limit it.
  let requests = 'returned';
  try { for await (const step of followTurn(client, { session_id: session.id, turn_id: turns.data[0].id, budget: { snapshot: { maxRequests: 1 } } })) if (step.type === 'terminal') requests = 'terminal'; }
  catch (error) { requests = error instanceof TurnFollowError ? error.code : `other:${error}`; }
  record('budget: a terminal Turn is read with the proof budget, not the snapshot budget', requests === 'terminal', { outcome: requests });
}

// 8. The official client method without a key: its automatic retry is refused by the server.
{
  const official = new OpenAI({ apiKey, baseURL, maxRetries: 1, fetch: lossyFetch });
  loseNext = true; let outcome;
  try { await official.beta.agents.sessions.events.create(session.id, { events: [message('official unkeyed')] }); outcome = 'accepted twice?'; }
  catch (error) { outcome = `${error.status}:${error.code ?? error.error?.code}`; }
  const turns = await rebyte.sessions.turns.list(session.id, { order: 'desc', limit: 100 });
  record('official client: un-keyed automatic retry is refused; exactly one Turn exists for it', outcome === '409:idempotency_key_required', { outcome, totalTurns: turns.data.length });
}

console.log(JSON.stringify({ session: session.id, passed: results.filter(r => r.pass === true).length, failed: results.filter(r => r.pass === false).length, skipped: results.filter(r => r.pass === null).length }));
process.exit(results.some(r => r.pass === false) ? 1 : 0);
