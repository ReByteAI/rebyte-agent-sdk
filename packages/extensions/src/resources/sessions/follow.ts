import type OpenAI from 'openai';
import type { AgentSessionItem } from 'openai/resources/beta/agents/agents';
import { buildHeaders, path } from '../../request';
import type { SessionResource, TurnResource, TurnStreamEvent } from './types';

type SessionItem = AgentSessionItem & { id: string };
type RequiredAction = Extract<SessionResource['required_actions'][number], { type: 'function_call' }>;

/** Limits of one state read. A read is a snapshot or the terminal proof, counted as one unit. */
export interface TurnReadBudget {
  /** All HTTP requests of the unit: Turn, Session and every Items page. Each is sent once; the
   * client's own retries are switched off for it, so this is a count of real requests. */
  maxRequests: number;
  /** Sum of the response body bytes of the unit, counted while reading, before JSON parsing. */
  maxBytes: number;
  /** Wall time of the unit. It is cut to the time the whole follow has left. */
  maxDurationMs: number;
}

/** Every limit of `followTurn`, set in one place. */
export interface TurnFollowBudget {
  /** Wall time of the whole follow: a deadline that also aborts a request in flight. */
  maxDurationMs: number;
  /** Consecutive failed stream connections before the follower only polls, and consecutive
   * failed state reads before the follow ends with `read_failed`. */
  maxReconnects: number;
  /** First delay between polls, and the first idle delay before a snapshot while streaming. */
  pollIntervalMs: number;
  /** Largest delay between snapshots. A delay doubles while the Turn's state does not change. */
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

/** A follow that could not finish inside its limits, could not read, or was aborted. It never carries a guessed Turn status. */
export class TurnFollowError extends Error {
  constructor(
    readonly code: 'follow_budget_exhausted' | 'snapshot_budget_exhausted' | 'proof_budget_exhausted' | 'read_failed' | 'aborted',
    message: string,
    /** Real HTTP requests, body bytes and time used: by the exhausted unit, or by the whole follow. */
    readonly used: { requests: number; bytes: number; elapsedMs: number },
    options?: { cause?: unknown },
  ) { super(message, options); this.name = 'TurnFollowError'; }
}

const TERMINAL_TURN = ['completed', 'failed', 'cancelled'];
const ENDED_ITEM = ['completed', 'failed', 'incomplete'];
const STREAM_END = ['agent.session.turn.completed', 'agent.session.turn.failed', 'agent.session.turn.cancelled'];
const IDLE = Symbol('idle');
const DEADLINE = Symbol('deadline'), CLOSED = Symbol('closed'), UNIT = Symbol('unit');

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

/** An answer that will not change by asking again: a client error other than timeout or rate limit. */
function permanent(error: unknown): boolean {
  const status = error !== null && typeof error === 'object' ? (error as { status?: unknown }).status : undefined;
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/** A short content identity of one Item version (length and two independent 32-bit hashes). */
function digest(item: SessionItem): string {
  const text = JSON.stringify(item);
  let first = 0x811c9dc5, second = 5381;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    first ^= code; first = Math.imul(first, 0x01000193);
    second = (Math.imul(second, 33) + code) | 0;
  }
  return `${text.length}:${first >>> 0}:${second >>> 0}`;
}

/** Wait, or stop early when the signal aborts. The timer and the listener are always released. */
function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, Math.max(0, ms));
    if (signal.aborted) done(); else signal.addEventListener('abort', done, { once: true });
  });
}

/** The follow's lifetime: one signal for every request and delay, and the real request count. */
type Life = { signal: AbortSignal; deadline: number; requests: number; bytes: number };

/**
 * One bounded read of the Turn's state. Counts every request and every body byte against one
 * budget and throws when a limit is passed; a partial read is never returned. Each request is
 * sent exactly once and is aborted when its unit's time, or the follow's lifetime, ends.
 */
class BoundedRead {
  private requests = 0;
  private bytes = 0;
  private readonly started = Date.now();
  constructor(private readonly client: OpenAI, private readonly budget: TurnReadBudget,
    private readonly code: 'snapshot_budget_exhausted' | 'proof_budget_exhausted', private readonly life: Life) {}

  private used() { return { requests: this.requests, bytes: this.bytes, elapsedMs: Date.now() - this.started }; }
  private fail(limit: string): never {
    throw new TurnFollowError(this.code, `Turn state read exceeded its ${limit} budget; nothing partial was returned`, this.used());
  }

  /** GET one JSON resource, reading the body in chunks so an oversized body stops early. */
  async get<T>(url: string, query?: Record<string, string | number>): Promise<T> {
    if (this.requests >= this.budget.maxRequests) this.fail('request');
    const unitMs = this.budget.maxDurationMs - (Date.now() - this.started);
    if (unitMs <= 0) this.fail('time');
    this.requests++; this.life.requests++;
    // One controller per request: aborted by this unit's time or by the follow's lifetime.
    const controller = new AbortController();
    const onLife = () => controller.abort(this.life.signal.reason);
    const timer = setTimeout(() => controller.abort(UNIT), Math.min(unitMs, Math.max(0, this.life.deadline - Date.now())));
    if (this.life.signal.aborted) onLife(); else this.life.signal.addEventListener('abort', onLife, { once: true });
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      const response = await this.client.get(url, { query, signal: controller.signal, maxRetries: 0,
        headers: buildHeaders([{ 'OpenAI-Beta': 'agents=v1' }]), __security: { bearerAuth: true } }).asResponse();
      if (response.body === null) throw new Error('Rebyte returned an empty body');
      reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength; this.bytes += value.byteLength; this.life.bytes += value.byteLength;
        if (this.bytes > this.budget.maxBytes) this.fail('byte');
        chunks.push(value);
      }
      const body = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
      return JSON.parse(new TextDecoder().decode(body)) as T;
    } catch (error) {
      // The unit's own time ended, and the follow still has time left: this unit is exhausted.
      if (!(error instanceof TurnFollowError) && controller.signal.aborted && controller.signal.reason === UNIT && Date.now() < this.life.deadline) this.fail('time');
      throw error;
    } finally {
      clearTimeout(timer);
      this.life.signal.removeEventListener('abort', onLife);
      // Releases the body and its socket on every exit: overflow, abort, error and normal end.
      if (reader !== null) await reader.cancel().catch(() => undefined);
    }
  }
}

type Snapshot = { turn: TurnResource; items: SessionItem[]; actions: RequiredAction[] };

/**
 * Read the Turn, then all of its Items, then (for a waiting Turn) the Session's required
 * actions. The Turn is read first, so when it is terminal every Item was read after that.
 * @param stopAtTerminal - Return null right after the Turn read when the Turn is terminal, so
 * that the caller can take the terminal proof with the proof budget instead.
 */
async function readState(read: BoundedRead, params: TurnFollowParams, stopAtTerminal: boolean): Promise<Snapshot | null> {
  const turn = await read.get<TurnResource>(path`/agents/sessions/${params.session_id}/turns/${params.turn_id}`);
  if (stopAtTerminal && TERMINAL_TURN.includes(turn.status)) return null;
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
 * the server returned it. Limits, all set in `budget`:
 * - The whole follow has a deadline. It aborts the stream handshake, a read in flight and a
 *   delay, and ends the follow with `follow_budget_exhausted`.
 * - Every request is sent once (`maxRetries: 0`); reconnects and repeated reads are this
 *   follower's own, counted policy. A snapshot and the terminal proof each have a request, byte
 *   and time budget; a terminal Turn goes straight to the proof read.
 * - A failed state read is repeated after a growing delay, at most `maxReconnects` times in a
 *   row; then, or at once for an answer that cannot change, the follow ends with `read_failed`.
 * A limit never yields a truncated result as complete. The caller's signal, the deadline, every
 * error and leaving the loop release the stream, the read in flight and all timers. To stop a
 * follow that is waiting, abort `signal`: `return()` on an async generator takes effect only at
 * its next yield. Memory is
 * bounded by one state read (`maxBytes`) plus one short digest per Item.
 *
 * @param client - The caller's official OpenAI client, pointed at the Rebyte API.
 */
export async function* followTurn(client: OpenAI, params: TurnFollowParams): AsyncGenerator<TurnFollowEvent, void, void> {
  const given = params.budget === undefined ? {} : params.budget;
  const budget: TurnFollowBudget = { ...DEFAULT_TURN_FOLLOW_BUDGET, ...given,
    snapshot: { ...DEFAULT_TURN_FOLLOW_BUDGET.snapshot, ...given.snapshot }, proof: { ...DEFAULT_TURN_FOLLOW_BUDGET.proof, ...given.proof } };
  const started = Date.now();
  const lifetime = new AbortController();
  const life: Life = { signal: lifetime.signal, deadline: started + budget.maxDurationMs, requests: 0, bytes: 0 };
  const deadlineTimer = setTimeout(() => lifetime.abort(DEADLINE), budget.maxDurationMs);
  const caller = params.signal;
  const onCaller = () => lifetime.abort(caller === undefined ? undefined : caller.reason);
  if (caller !== undefined) { if (caller.aborted) onCaller(); else caller.addEventListener('abort', onCaller, { once: true }); }
  const used = () => ({ requests: life.requests, bytes: life.bytes, elapsedMs: Date.now() - started });
  /** Throw the follow's own end reason when its lifetime is over. */
  const check = () => {
    if (caller !== undefined && caller.aborted) throw new TurnFollowError('aborted', 'The follow was aborted', used());
    if (Date.now() >= life.deadline || (lifetime.signal.aborted && lifetime.signal.reason === DEADLINE))
      throw new TurnFollowError('follow_budget_exhausted', 'The Turn did not end inside the follow duration budget; its state is unchanged', used());
  };

  /** Last yielded version per Item id, and the required-action set last reported. */
  const versions = new Map<string, string>();
  let reportedActions = '';
  let changed = false;
  function* report(state: Snapshot): Generator<TurnFollowEvent> {
    const terminal = TERMINAL_TURN.includes(state.turn.status);
    for (const item of state.items) {
      const final = terminal && ENDED_ITEM.includes(String((item as { status?: unknown }).status));
      const version = `${final}:${digest(item)}`;
      if (versions.get(item.id) === version) continue;
      versions.set(item.id, version);
      changed = true;
      yield { type: 'item', item, final };
    }
    const key = state.actions.map(action => action.call_id).sort().join(',');
    if (key !== reportedActions) {
      reportedActions = key;
      changed = true;
      if (state.actions.length > 0) yield { type: 'requires_action', turn: state.turn, actions: state.actions };
    }
  }
  /**
   * Take one snapshot. When its first read shows a terminal Turn, the snapshot stops there and
   * the terminal proof is read as its own unit with the proof budget.
   */
  async function* observe(): AsyncGenerator<TurnFollowEvent, boolean> {
    const state = await readState(new BoundedRead(client, budget.snapshot, 'snapshot_budget_exhausted', life), params, true);
    if (state !== null) { yield* report(state); return false; }
    const proof = await readState(new BoundedRead(client, budget.proof, 'proof_budget_exhausted', life), params, false);
    if (proof === null) throw new Error('unreachable');
    yield* report(proof);
    yield { type: 'terminal', turn: proof.turn, items: proof.items };
    return true;
  }
  /** One failed state read: end the follow when it cannot or should not be repeated. */
  let readFailures = 0;
  const readFailed = (error: unknown): void => {
    if (error instanceof TurnFollowError) throw error;
    check();
    readFailures++;
    if (permanent(error) || readFailures > budget.maxReconnects)
      throw new TurnFollowError('read_failed', `The Turn's state could not be read (${readFailures} consecutive failure${readFailures === 1 ? '' : 's'}); its state is unchanged`, used(), { cause: error });
  };

  try {
    let cursor = params.starting_after;
    let failures = 0;
    let streaming = true;
    while (streaming) {
      check();
      let controller: AbortController | null = null;
      const onLife = () => { if (controller !== null) controller.abort(); };
      lifetime.signal.addEventListener('abort', onLife, { once: true });
      try {
        life.requests++;
        const stream = await client.get(path`/agents/sessions/${params.session_id}/turns/${params.turn_id}`, {
          query: { stream: 'true', ...(cursor === undefined ? {} : { starting_after: cursor }) }, signal: lifetime.signal, maxRetries: 0,
          headers: buildHeaders([{ 'OpenAI-Beta': 'agents=v1', Accept: 'text/event-stream' }]), stream: true, __security: { bearerAuth: true },
        }) as unknown as AsyncIterable<TurnStreamEvent> & { controller: AbortController };
        controller = stream.controller;
        const iterator = stream[Symbol.asyncIterator]();
        let pending = iterator.next();
        // A stream aborted while nobody awaits its next event must not leave a rejection behind.
        pending.catch(() => undefined);
        let idle = budget.pollIntervalMs;
        for (;;) {
          check();
          const next = await Promise.race([pending, delay(idle, lifetime.signal).then(() => IDLE)]);
          if (next === IDLE) {
            check();
            // A quiet stream: the Turn may wait for client results, which no Turn event announces.
            try { if (yield* observe()) return; readFailures = 0; } catch (error) { readFailed(error); }
            idle = Math.min(idle * 2, budget.maxIdleSnapshotMs);
            continue;
          }
          const result = next as IteratorResult<TurnStreamEvent>;
          if (result.done) break;
          failures = 0; idle = budget.pollIntervalMs;
          cursor = result.value.sequence_number;
          yield { type: 'event', event: result.value };
          if (STREAM_END.includes(result.value.type)) break;
          pending = iterator.next();
          pending.catch(() => undefined);
        }
        // The stream ended, with or without the Turn's end event: read the state, then reconnect after the cursor.
        try { if (yield* observe()) return; readFailures = 0; } catch (error) { readFailed(error); }
        failures++;
      } catch (error) {
        if (error instanceof TurnFollowError) throw error;
        check();
        const code = streamErrorCode(error);
        // The start of the Turn's events is gone, or the route has no stream: only state remains.
        if (code === 'replay_unavailable' || code === 'not_found') streaming = false;
        else failures++;
      } finally {
        lifetime.signal.removeEventListener('abort', onLife);
        if (controller !== null) controller.abort();
      }
      if (failures > budget.maxReconnects) streaming = false;
      if (streaming) await delay(Math.min(budget.pollIntervalMs * failures, budget.maxIdleSnapshotMs), lifetime.signal);
    }
    // Polling: the delay starts at pollIntervalMs, doubles while nothing changes or a read
    // fails, and returns to the start when the Turn's state changed.
    let wait = budget.pollIntervalMs;
    for (;;) {
      check();
      changed = false;
      try { if (yield* observe()) return; readFailures = 0; } catch (error) { readFailed(error); }
      wait = changed ? budget.pollIntervalMs : Math.min(wait * 2, budget.maxIdleSnapshotMs);
      await delay(wait, lifetime.signal);
    }
  } finally {
    clearTimeout(deadlineTimer);
    if (caller !== undefined) caller.removeEventListener('abort', onCaller);
    // Ends a read or stream that is still in flight when the consumer stops the generator.
    lifetime.abort(CLOSED);
  }
}
