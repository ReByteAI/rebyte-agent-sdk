import type OpenAI from 'openai';
import type { AgentSessionItem } from 'openai/resources/beta/agents/agents';
import { buildHeaders, path } from '../../request';
import type { SessionResource, TurnResource, TurnStreamEvent } from './types';

type SessionItem = AgentSessionItem & { id: string };
type RequiredAction = Extract<SessionResource['required_actions'][number], { type: 'function_call' }>;

/** Limits of one state read. A read is a snapshot or the terminal proof, counted as one unit. */
export interface TurnReadBudget {
  /** All HTTP requests of the unit: Turn, Session and every Items page. */
  maxRequests: number;
  /** Sum of the response body bytes of the unit, counted while reading, before JSON parsing. */
  maxBytes: number;
  /** Wall time of the unit. */
  maxDurationMs: number;
}

/** Every limit of `followTurn`, set in one place. */
export interface TurnFollowBudget {
  /** Wall time of the whole follow. */
  maxDurationMs: number;
  /** Consecutive failed stream connections before the follower only polls. */
  maxReconnects: number;
  /** Delay between polls, and the first idle delay before a snapshot while streaming. */
  pollIntervalMs: number;
  /** Largest idle delay between snapshots while a quiet stream stays open. */
  maxIdleSnapshotMs: number;
  /** Limits of each snapshot read. */
  snapshot: TurnReadBudget;
  /** Limits of the terminal proof read. */
  proof: TurnReadBudget;
}

export const DEFAULT_TURN_FOLLOW_BUDGET: TurnFollowBudget = {
  maxDurationMs: 60 * 60 * 1000,
  maxReconnects: 3,
  pollIntervalMs: 2000,
  maxIdleSnapshotMs: 30_000,
  snapshot: { maxRequests: 12, maxBytes: 8 * 1024 * 1024, maxDurationMs: 30_000 },
  proof: { maxRequests: 40, maxBytes: 32 * 1024 * 1024, maxDurationMs: 60_000 },
};

export interface TurnFollowParams {
  session_id: string;
  turn_id: string;
  /** Resume the event stream after this `sequence_number`. */
  starting_after?: number;
  /** Replaces individual defaults of `DEFAULT_TURN_FOLLOW_BUDGET`. */
  budget?: Partial<Omit<TurnFollowBudget, 'snapshot' | 'proof'>> & { snapshot?: Partial<TurnReadBudget>; proof?: Partial<TurnReadBudget> };
  signal?: AbortSignal;
}

export type TurnFollowEvent =
  /** A live stream event. `sequence_number` is the resume cursor. */
  | { type: 'event'; event: TurnStreamEvent }
  /** An Item version seen by polling. The same id is yielded again when its status or content
   * changes. `final` is true only for an ended Item read after the Turn's terminal status. */
  | { type: 'item'; item: SessionItem; final: boolean }
  /** Client function calls the server now accepts results for. Only the Session's
   * `required_actions` produce this, never a streamed `function_call` Item. */
  | { type: 'requires_action'; turn: TurnResource; actions: RequiredAction[] }
  /** The Turn's final state with every Item, all read after the terminal status. */
  | { type: 'terminal'; turn: TurnResource; items: SessionItem[] };

/** A follow that could not finish inside its limits, or was aborted. It never carries a guessed Turn status. */
export class TurnFollowError extends Error {
  constructor(
    readonly code: 'follow_budget_exhausted' | 'snapshot_budget_exhausted' | 'proof_budget_exhausted' | 'aborted',
    message: string,
    /** What the exhausted unit had used when it stopped. */
    readonly used: { requests: number; bytes: number; elapsedMs: number },
  ) { super(message); this.name = 'TurnFollowError'; }
}

const TERMINAL_TURN = ['completed', 'failed', 'cancelled'];
const ENDED_ITEM = ['completed', 'failed', 'incomplete'];
const STREAM_END = ['agent.session.turn.completed', 'agent.session.turn.failed', 'agent.session.turn.cancelled'];
const IDLE = Symbol('idle');

/** The stream error code of either frame shape: nested `error.code` or flat `code`. */
function streamErrorCode(error: unknown): string | null {
  if (error === null || typeof error !== 'object') return null;
  const value = error as { code?: unknown; error?: unknown; status?: unknown };
  if (typeof value.code === 'string') return value.code;
  if (value.error !== null && typeof value.error === 'object') {
    const inner = value.error as { code?: unknown; error?: { code?: unknown } };
    if (typeof inner.code === 'string') return inner.code;
    if (inner.error !== undefined && inner.error !== null && typeof inner.error.code === 'string') return inner.error.code;
  }
  return value.status === 404 ? 'not_found' : null;
}

/** A short content identity of one Item version; equal JSON gives an equal digest. */
function digest(item: SessionItem): string {
  const text = JSON.stringify(item);
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) { hash ^= text.charCodeAt(index); hash = Math.imul(hash, 0x01000193); }
  return `${text.length}:${hash >>> 0}`;
}

function delay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); if (signal !== undefined) signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    if (signal !== undefined) signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * One bounded read of the Turn's state. Counts every request and every body byte against one
 * budget and throws when a limit is passed; a partial read is never returned.
 */
class BoundedRead {
  private requests = 0;
  private bytes = 0;
  private readonly started = Date.now();
  constructor(private readonly client: OpenAI, private readonly budget: TurnReadBudget,
    private readonly code: 'snapshot_budget_exhausted' | 'proof_budget_exhausted', private readonly signal: AbortSignal | undefined) {}

  private used() { return { requests: this.requests, bytes: this.bytes, elapsedMs: Date.now() - this.started }; }
  private fail(limit: string): never {
    throw new TurnFollowError(this.code, `Turn state read exceeded its ${limit} budget; nothing partial was returned`, this.used());
  }

  /** GET one JSON resource, reading the body in chunks so an oversized body stops early. */
  async get<T>(url: string, query?: Record<string, string | number>): Promise<T> {
    if (this.requests >= this.budget.maxRequests) this.fail('request');
    const remainingMs = this.budget.maxDurationMs - (Date.now() - this.started);
    if (remainingMs <= 0) this.fail('time');
    this.requests++;
    const timeout = AbortSignal.timeout(remainingMs);
    const signal = this.signal === undefined ? timeout : AbortSignal.any([this.signal, timeout]);
    let response: Response;
    try {
      response = await this.client.get(url, { query, signal, headers: buildHeaders([{ 'OpenAI-Beta': 'agents=v1' }]), __security: { bearerAuth: true } }).asResponse();
    } catch (error) {
      if (timeout.aborted && (this.signal === undefined || !this.signal.aborted)) this.fail('time');
      throw error;
    }
    if (response.body === null) throw new Error('Rebyte returned an empty body');
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength; this.bytes += value.byteLength;
        if (this.bytes > this.budget.maxBytes) { await reader.cancel(); this.fail('byte'); }
        chunks.push(value);
      }
    } catch (error) {
      if (error instanceof TurnFollowError) throw error;
      if (timeout.aborted && (this.signal === undefined || !this.signal.aborted)) this.fail('time');
      throw error;
    }
    const body = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder().decode(body)) as T;
  }
}

type Snapshot = { turn: TurnResource; items: SessionItem[]; actions: RequiredAction[] };

/**
 * Read the Turn, then all of its Items, then (for a waiting Turn) the Session's required
 * actions. The Turn is read first, so when it is terminal every Item was read after that.
 */
async function readState(client: OpenAI, params: TurnFollowParams, budget: TurnReadBudget,
  code: 'snapshot_budget_exhausted' | 'proof_budget_exhausted'): Promise<Snapshot> {
  const read = new BoundedRead(client, budget, code, params.signal);
  const turn = await read.get<TurnResource>(path`/agents/sessions/${params.session_id}/turns/${params.turn_id}`);
  const items: SessionItem[] = [];
  let after: string | undefined;
  for (;;) {
    const page = await read.get<{ data: SessionItem[]; has_more: boolean; last_id: string | null }>(
      path`/agents/sessions/${params.session_id}/items`, { turn_id: params.turn_id, order: 'asc', limit: 100, ...(after === undefined ? {} : { after }) });
    items.push(...page.data);
    if (!page.has_more) break;
    if (page.last_id === null) throw new Error('Rebyte returned a continued Items page without a cursor');
    after = page.last_id;
  }
  let actions: RequiredAction[] = [];
  if (turn.status === 'waiting') {
    const session = await read.get<SessionResource>(path`/agents/sessions/${params.session_id}`);
    actions = session.required_actions.filter((action): action is RequiredAction => action.type === 'function_call' && action.turn_id === params.turn_id);
  }
  return { turn, items, actions };
}

/**
 * Follow one Turn to its end: the single shared follower for applications.
 *
 * It streams the Turn's events and resumes with `starting_after` after a break. When the stream
 * cannot be replayed (`replay_unavailable`, in either error-frame shape), is missing, or keeps
 * failing, it polls the Turn, its Items and the Session instead. While a stream is quiet it also
 * takes snapshots, because a Turn that waits for client function results sends no Turn event.
 *
 * It reads only. It submits no input, retries no model work, and reports a Turn status only as
 * the server returned it. Each state read and the whole follow have explicit limits; passing one
 * throws `TurnFollowError` and never yields a truncated result as complete.
 *
 * @param client - The caller's official OpenAI client, pointed at the Rebyte API.
 */
export async function* followTurn(client: OpenAI, params: TurnFollowParams): AsyncGenerator<TurnFollowEvent, void, void> {
  const given = params.budget === undefined ? {} : params.budget;
  const budget: TurnFollowBudget = { ...DEFAULT_TURN_FOLLOW_BUDGET, ...given,
    snapshot: { ...DEFAULT_TURN_FOLLOW_BUDGET.snapshot, ...given.snapshot }, proof: { ...DEFAULT_TURN_FOLLOW_BUDGET.proof, ...given.proof } };
  const started = Date.now();
  const signal = params.signal;
  let requests = 0;
  const check = () => {
    const used = { requests, bytes: 0, elapsedMs: Date.now() - started };
    if (signal !== undefined && signal.aborted) throw new TurnFollowError('aborted', 'The follow was aborted', used);
    if (used.elapsedMs >= budget.maxDurationMs) throw new TurnFollowError('follow_budget_exhausted', 'The Turn did not end inside the follow duration budget; its state is unchanged', used);
  };

  /** Last yielded version per Item id, and the required-action set last reported. */
  const versions = new Map<string, string>();
  let reportedActions = '';
  function* report(state: Snapshot): Generator<TurnFollowEvent> {
    const terminal = TERMINAL_TURN.includes(state.turn.status);
    for (const item of state.items) {
      const final = terminal && ENDED_ITEM.includes(String((item as { status?: unknown }).status));
      const version = `${final}:${digest(item)}`;
      if (versions.get(item.id) === version) continue;
      versions.set(item.id, version);
      yield { type: 'item', item, final };
    }
    const key = state.actions.map(action => action.call_id).sort().join(',');
    if (key !== reportedActions) {
      reportedActions = key;
      if (state.actions.length > 0) yield { type: 'requires_action', turn: state.turn, actions: state.actions };
    }
  }
  /** Take one snapshot. A terminal Turn is confirmed by a separate proof read with its own budget. */
  async function* observe(): AsyncGenerator<TurnFollowEvent, boolean> {
    requests++;
    const state = await readState(client, params, budget.snapshot, 'snapshot_budget_exhausted');
    if (!TERMINAL_TURN.includes(state.turn.status)) { yield* report(state); return false; }
    const proof = await readState(client, params, budget.proof, 'proof_budget_exhausted');
    yield* report(proof);
    yield { type: 'terminal', turn: proof.turn, items: proof.items };
    return true;
  }

  let cursor = params.starting_after;
  let failures = 0;
  let streaming = true;
  while (streaming) {
    check();
    let iterator: AsyncIterator<TurnStreamEvent> | null = null;
    let controller: AbortController | null = null;
    try {
      requests++;
      const stream = await client.get(path`/agents/sessions/${params.session_id}/turns/${params.turn_id}`, {
        query: { stream: 'true', ...(cursor === undefined ? {} : { starting_after: cursor }) }, signal,
        headers: buildHeaders([{ 'OpenAI-Beta': 'agents=v1', Accept: 'text/event-stream' }]), stream: true, __security: { bearerAuth: true },
      }) as unknown as AsyncIterable<TurnStreamEvent> & { controller: AbortController };
      controller = stream.controller;
      iterator = stream[Symbol.asyncIterator]();
      let pending = iterator.next();
      let idle = budget.pollIntervalMs;
      for (;;) {
        check();
        const next = await Promise.race([pending, delay(idle, signal).then(() => IDLE)]);
        if (next === IDLE) {
          // A quiet stream: the Turn may wait for client results, which no Turn event announces.
          if (yield* observe()) return;
          idle = Math.min(idle * 2, budget.maxIdleSnapshotMs);
          continue;
        }
        const result = next as IteratorResult<TurnStreamEvent>;
        if (result.done) break;
        failures = 0; idle = budget.pollIntervalMs;
        cursor = result.value.sequence_number;
        yield { type: 'event', event: result.value };
        if (STREAM_END.includes(result.value.type)) { if (yield* observe()) return; break; }
        pending = iterator.next();
      }
      // The stream closed without the Turn's end: read the state, then reconnect after the cursor.
      if (yield* observe()) return;
      failures++;
    } catch (error) {
      if (error instanceof TurnFollowError) throw error;
      check();
      const code = streamErrorCode(error);
      // The start of the Turn's events is gone, or the route has no stream: only state remains.
      if (code === 'replay_unavailable' || code === 'not_found') streaming = false;
      else failures++;
    } finally {
      if (controller !== null) controller.abort();
    }
    if (failures > budget.maxReconnects) streaming = false;
    if (streaming) await delay(Math.min(budget.pollIntervalMs * failures, budget.maxIdleSnapshotMs), signal);
  }
  for (;;) {
    check();
    if (yield* observe()) return;
    await delay(budget.pollIntervalMs, signal);
  }
}
