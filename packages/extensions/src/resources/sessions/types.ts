import type { EnvironmentReference } from '../environments/index';
import type { RebyteSandbox } from '../../rebyte-sandbox';
import type { AgentSession, AgentSessionEvent, AgentSessionInputParam, AgentToolParam } from 'openai/resources/beta/agents/agents';
import type { AgentBudget, GenerationTool, ImageSearchTool, ReasoningEffort } from '../agents/types';
import type * as OfficialSessions from 'openai/resources/beta/agents/sessions/sessions';
import type { EventCreateParams } from 'openai/resources/beta/agents/sessions/events';
import type { Turn, TurnRetrieveParams } from 'openai/resources/beta/agents/sessions/turns';

/** Scenario binding is fixed at Session creation; null means unbound. */
export interface SessionResource extends Omit<AgentSession, 'agent'> {
  scenario_id: string | null;
  credits_used: number;
  credits_pending_calls: number;
  agent: Omit<AgentSession['agent'], 'tools'> & {
    max_output_tokens?: number | null;
    budget?: AgentBudget | null;
    tools: Array<AgentSession['agent']['tools'][number] | ImageSearchTool | GenerationTool>;
  };
}
/**
 * Turn failure codes that Rebyte adds to the official `Turn['error']` codes.
 * - `max_output_tokens`: one model call exhausted its output limit. A response can
 *   end during reasoning with no answer. The Session can accept a new Turn.
 * - `max_steps`: the Turn needed one more model step than the `max_steps` of its request
 *   allows. Its tool calls have run and their results are in the history. The Session stays
 *   usable. Nothing continues automatically; send a new message to continue.
 * - `content_policy_violation`: the model provider's content safety system blocked the Turn.
 * - `artifact_publish_failed`: the Turn's deliverables could not be published; the Session
 *   accepts another Turn.
 * - `platform_interrupted`: the platform stopped the worker during a model or tool step, and
 *   the step was not retried; the Session stays usable.
 * - `environment_interrupted`: the Environment's initialization stopped without a result; the
 *   Session and the Sandbox stay.
 */
export type RebyteTurnErrorCode = 'max_steps' | 'max_output_tokens' | 'content_policy_violation' | 'artifact_publish_failed'
  | 'platform_interrupted' | 'environment_interrupted';
export interface TurnResource extends Omit<Turn, 'error'> {
  scenario_id: string | null;
  model_version_id: string | null;
  error: Turn['error'] | { code: RebyteTurnErrorCode; message: string };
}

export interface SessionHistoryEntry {
  object: 'agent.session.history_entry'; id: string; scenario_id: string | null; model_version_id: string | null;
  status: Turn['status']; created_at: number; completed_at: number | null; error: TurnResource['error'];
  input: Array<Record<string, unknown>>; output_text: string | null;
  items?: Array<import('openai/resources/beta/agents/agents').AgentSessionItem & { id: string }>;
}
export interface SessionHistoryListParams { limit?: number; order?: 'asc' | 'desc'; after?: string; full?: boolean }
export interface SessionTraceListParams { limit?: number; order?: 'asc' | 'desc'; after?: string }
export interface SessionTrace {
  object: 'agent.session.trace'; id: string; session_id: string; scenario_id: string | null; model_version_id: string | null;
  created_at: number; otlp: { resourceSpans: Array<Record<string, unknown>> };
}

type WithScenarioResources<Event> = Event extends { session: AgentSession }
  ? Omit<Event, 'session'> & { session: SessionResource }
  : Event extends { turn: Turn } ? Omit<Event, 'turn'> & { turn: TurnResource } : Event;

/** Retains the official discriminated event union and enriches embedded resources. */
export type SessionEvent = WithScenarioResources<AgentSessionEvent>;
export interface SessionCreateParamsBase extends Omit<OfficialSessions.SessionCreateParamsBase, 'agent' | 'environment'> {
  agent?: Omit<NonNullable<OfficialSessions.SessionCreateParamsBase['agent']>, 'tools'> & {
    /** Per model call, including reasoning. Omit to inherit the saved Agent setting. Null clears it. */
    max_output_tokens?: number | null;
    budget?: AgentBudget | null;
    tools?: Array<AgentToolParam | ImageSearchTool | GenerationTool> | null;
  };
  /** Create a Session with no Sandbox or input and send the first message later. */
  defer_input?: true;
  /** Omission/null selects none and requires initial input unless deferred. Inline hosted input
   * allocates a new Environment; reference explicitly shares an organization-owned
   * Environment. This binding cannot be changed by a Session update.
   */
  environment?: OfficialSessions.SessionCreateParamsBase['environment'] | RebyteSandbox | EnvironmentReference;
  /** Omitted/null creates an unbound Session. The binding cannot be updated. */
  scenario_id?: string | null;
  /**
   * Limit of model steps, 1 to 1000, for the Turn that the initial `input` creates. See
   * `SessionInputMessage.max_steps`. It requires `input`: without one the request is 400
   * `invalid_request`. Omitted or null means no limit. It is not a Session setting; a later
   * Turn has a limit only when its own message sets one.
   */
  max_steps?: number | null;
  /** Audience of the initial Turn. A non-null value requires input. */
  content_audience?: SessionInputMessage['content_audience'];
  /**
   * Organization-scoped creation key (1 to 256 characters), sent as the `Idempotency-Key` header.
   * The key names the Session: a retry after a lost response returns the Session the first attempt
   * created (HTTP 200; a new Session is 201) and never starts a second Turn for `input`. The retry
   * must send the same request; a different request, or a key whose Session was deleted, is 409
   * `idempotency_key_in_use`. Derive it from the record the Session serves.
   */
  'Idempotency-Key'?: string;
}
export interface SessionCreateParamsNonStreaming extends SessionCreateParamsBase { stream?: false }
export interface SessionCreateParamsStreaming extends SessionCreateParamsBase { stream: true }
export type SessionCreateParams = SessionCreateParamsNonStreaming | SessionCreateParamsStreaming;
export interface SessionUpdateParams extends OfficialSessions.SessionUpdateParams {
  /** Applies to future Turns. A null effort selects the model default. */
  agent?: {
    model?: string;
    reasoning?: { effort?: ReasoningEffort | null };
    max_output_tokens?: number | null;
    service_tier?: 'auto' | 'default' | 'flex' | 'priority' | null;
  };
}
export interface SessionListParams extends OfficialSessions.SessionListParams {
  scenario_id?: string;
  /** Exact-match filter, 1 to 16 entries: only Sessions carrying every entry. Filtered by Rebyte. */
  metadata?: Record<string, string>;
}
/** Accepted input. A message creates a Turn; read that Turn directly by its ID. */
export interface SessionEventsAccepted {
  /** The Turn this request's message created, or null when it carried no message. */
  turn_id: string | null;
}
/** Item listing narrowed, optionally, to one Turn. */
export interface SessionItemListParams { limit?: number; order?: 'asc' | 'desc'; after?: string; turn_id?: string }
/** Resume a live event stream after an earlier event's `id` while the stream still retains it. */
export interface SessionEventStreamParams { lastEventId?: string }
/**
 * Retrieve a Turn, or with `stream: true` stream its events, as OpenAI Responses retrieval does:
 * from the Turn's start, then live until it ends. `starting_after` resumes after an event's
 * `sequence_number` while Rebyte retains the Turn's events (about ten minutes).
 */
export interface TurnRetrieveParamsBase extends TurnRetrieveParams { stream?: boolean; starting_after?: number }
export interface TurnRetrieveParamsNonStreaming extends TurnRetrieveParams { stream?: false }
export interface TurnRetrieveParamsStreaming extends TurnRetrieveParams { stream: true; starting_after?: number }
/** One Turn's event, numbered from 0 at its `agent.session.turn.created`. */
export type TurnStreamEvent = Extract<SessionEvent, { turn_id: string }> & { sequence_number: number };
type OfficialInputMessage = Extract<AgentSessionInputParam, { type: 'agent.session.input.message' }>;
/** A message input event. The message events of one request create one Turn. */
export interface SessionInputMessage extends OfficialInputMessage {
  /**
   * Limit of model steps, 1 to 1000, for the Turn this message creates (Rebyte extension). A
   * step is one model call inside the Turn, not a Turn: a Turn that uses tools takes one step
   * for each round of tool calls and one more for the final answer. Omitted or null means no
   * limit. Every message event of one request must carry the same value.
   *
   * Steps 1 to `max_steps` run as usual. When the Turn needs one more step it ends instead with
   * status `failed` and error code `max_steps`. Every tool call of the last step has run and has
   * its result. Rebyte never continues by itself: send a new message to continue. It starts a
   * new Turn that sees the whole history.
   */
  max_steps?: number | null;
  /** Intended audience for this Turn. Use the same value on all messages in a request.
   * Providers enforce their own rules. Omit or pass null to keep the default behavior. */
  content_audience?: 'general' | 'adult' | null;
}
/** One input event: a message, a cancellation or a client function result. */
export type SessionInput = SessionInputMessage | Exclude<AgentSessionInputParam, OfficialInputMessage>;
export interface SessionEventCreateParams extends Omit<EventCreateParams, 'events'> {
  /** The input events to submit to the Session. */
  events: Array<SessionInput>;
  /** Optional assertion, not a rebinding operation; must equal the Session binding. */
  scenario_id?: string | null;
}
/** Names the Session of the Turn to cancel. */
export interface TurnCancelParams { session_id: string }
/** The outcome of cancelling one exact Turn; `turn` is the Turn as read after the request. */
export interface TurnCancellation { object: 'agent.session.turn.cancellation'; turn_id: string; state: 'cancelling' | 'terminal'; turn: TurnResource }
/** `Idempotency-Key`: stable key of this compaction request; generated per call when omitted. */
export interface SessionCompactParams { 'Idempotency-Key'?: string }
