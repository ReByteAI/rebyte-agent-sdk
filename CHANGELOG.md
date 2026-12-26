# Changelog

## 0.13.0

- Set `content_audience` to `general` or `adult` on initial Session input,
  subsequent message events and React `send` calls. It applies to one Turn.
  Providers can still refuse requests under their own rules.

## 0.12.0

- Read per-model output limits with `rebyte.agents.listModels()`. Set
  `max_output_tokens` on an Agent or Session to limit each model call.
  The allowance includes reasoning, tool arguments and visible output.
- The CLI reads and exports `max_output_tokens` in Agent manifests.
- The extensions package includes the image and Muse video tool types and
  Session media download support.

## 0.11.0

- `rebyte.agents.listModels()` returns the supported reasoning efforts, default and aliases for built-in models.
- `sessions.update` accepts typed Agent generation settings for future Turns.
  Reset `reasoning.effort` to `null` to restore the model default.

## 0.10.0

- `rebyteSandbox({ environment_template_id })` selects an organization-approved
  template for a new hosted Environment. Omitting it keeps the default image.
  Both `sessions.create` and `environments.create` accept a `RebyteSandbox`.
- Every creating call (`agents.create`, `sessions.create`, `sessions.events.create`, new
  `sessions.compact`) sends an `Idempotency-Key`. Without a caller key, one is generated
  once per call and repeated, with the same body, on the transport's own retries. A generated
  key protects that one call only; for crash-safe retry pass a key derived from a stored record.
- `rebyte.sessions.turns.cancel(turnId, { session_id })` cancels exactly one Turn, queued or
  active, and is idempotent by its target. Requires a Rebyte relay with the Turn cancel route.
- `followTurn(client, { session_id, turn_id })` is the shared Turn follower: stream, resume,
  then bounded polling when the stream cannot be replayed. It reports `requires_action` only
  from the Session, re-yields an Item when its status or content changes, and builds the
  terminal proof from reads taken after the terminal status. Each snapshot, the proof and the
  whole follow have request, byte and time budgets; passing one throws `TurnFollowError`.
  Works against the released relay; reads both stream error-frame shapes.
- `createAgentApp` keys its Session creation.
- `followTurn` budgets are real bounds: `maxDurationMs` is a deadline that aborts the stream
  handshake, a read in flight and a delay; every request is sent once (`maxRetries: 0`
  regardless of the client's setting); a unit's time is cut to the follow's remaining time; a
  terminal Turn goes straight to the proof read; polling backs off; a failed state read is
  repeated a bounded number of times and then throws `TurnFollowError` `read_failed`.
  `checks/follow-budget-probe.mjs` proves these on loopback HTTP.
- `rebyte.environments.retrieve` is typed with `initialization` (`state`, `run`, `step`,
  `step_outcome`). `rebyte.environments.resolveInitialization(id, { step, resolution, run })`
  records one decision for one interrupted step under an `Idempotency-Key` (generated per call
  when not given); the server answers a repeat of the same key from its record and authorizes
  nothing again. `environments.create` is never retried by the transport.
  Turn error code `environment_interrupted` means the Session is still usable. Requires a
  Rebyte relay with Environment initialization receipts switched on.
- `max_steps` (integer, 1 to 1000) limits the model steps of one Turn. It is typed on a message
  event of `rebyte.sessions.events.create` (`SessionInputMessage`, `SessionInput`) and on
  `rebyte.sessions.create` next to `input`. A Turn that needs one more step ends `failed` with
  error code `max_steps`; its tool calls have run, the Session stays usable, and a new message
  continues the work. Nothing continues automatically: `followTurn` reports the Turn in its
  `terminal` event like any other failed Turn. `TurnResource['error']` now types `max_steps`
  and the codes the API already returned (`artifact_publish_failed`, `platform_interrupted`,
  `environment_interrupted`), exported as `RebyteTurnErrorCode`.
  `@rebyteai/agent-react`: `send({ text, attachments, max_steps })` sets the limit, and a failed
  Turn rejects `send` with `AgentTurnError`, which carries the Turn's error `code` and `turnId`.
  Requires a Rebyte relay with the Turn step limit (released 2026-12-02).

## 0.9.0

- `rebyte.sessions.turns.retrieve(turnId, { session_id, stream: true, starting_after? })`
  streams one Turn's events, as OpenAI's `responses.retrieve(id, { stream: true })`: from
  the Turn's start, text deltas included, then live until it ends. Each event carries
  `sequence_number`. A Turn whose first event is no longer retained ends with a
  `replay_unavailable` error event.
- Requires Rebyte relay with Turn streams (released 2026-10-29).

## 0.8.0

- `rebyte.sessions.events.create()` returns `{ turn_id }`: the Turn a message created
  (null without a message). A retry with the same Idempotency-Key and events returns
  the same Turn.
- `rebyte.sessions.items.list()` takes a `turn_id` filter.
- `rebyte.sessions.events.stream(sessionId, { lastEventId })` resumes live events after a
  retained event.
- Requires Rebyte relay with the Session workflow runtime (released 2026-10-16).

## 0.7.0

- `rebyte.agents.create()` and `rebyte.sessions.create()` take an `'Idempotency-Key'`.
  A retry with the same key and request returns the first resource (200) and never
  starts a second Turn; a different request or a deleted resource is 409
  `idempotency_key_in_use`. Creation is not retried automatically.
- `rebyte.agents.list()` and `rebyte.sessions.list()` take an exact-match `metadata`
  filter applied by Rebyte.
- New `rebyte.agents` resource; `retrieve`, `update` and `delete` are the official client's.

## 0.4.0

- Rename the GitHub project to `ReByteAI/rebyte-agent-sdk` and use **Rebyte Agent
  SDK** throughout the guides. npm package names are unchanged.
- Add Workflow application functions, `runs.submitToolResult()`, pending actions,
  execution history, current event types and nullable function-wait deadlines.
- Keep React Sessions in a normal waiting state during function handoffs. Expose
  `requiredActions` and `submitToolResult()`, observe external handler completion,
  restore waiting Sessions, and allow cancellation while waiting.
- Close the observation stream when a newly created Session's component unmounts.
- Accept cached web search in CLI manifests and preserve it through export.
- Update examples to wait for Workflow admission and cancellation to settle; add
  a function-handoff recipe covering resume, retries, conflicts and cancellation.
- Rename the Cloudflare application example to `examples/react-chat-cloudflare`.

Standard Agent calls continue to use the official `openai@7.15.0` API client.
The Rebyte packages do not use the separate `@openai/agents` execution framework.
