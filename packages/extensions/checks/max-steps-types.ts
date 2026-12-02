// Compile the public types of the Turn step limit: where `max_steps` is accepted and how its failure reads.
import { RebyteExtensions, type RebyteTurnErrorCode, type SessionInput, type TurnResource } from '@rebyteai/agent-extensions';

const user = (text: string) => [{ role: 'user' as const, content: [{ type: 'input_text' as const, text }] }];

async function contracts(rebyte: RebyteExtensions, turn: TurnResource) {
  const session = await rebyte.sessions.create({ agent: { model: 'gpt-6-luna' }, input: 'Fix the failing test.', max_steps: 64 });
  const message: SessionInput = { type: 'agent.session.input.message', max_steps: 64, input: user('Continue.') };
  const unlimited: SessionInput = { type: 'agent.session.input.message', max_steps: null, input: user('Continue.') };
  const accepted = await rebyte.sessions.events.create(session.id, { events: [message, unlimited, { type: 'agent.session.input.cancel' }] });
  const code: RebyteTurnErrorCode = 'max_steps';
  const reached: boolean = turn.status === 'failed' && turn.error !== null && turn.error.code === code;
  // @ts-expect-error The limit is a number of model steps.
  const text: SessionInput = { type: 'agent.session.input.message', max_steps: '64', input: user('Continue.') };
  // @ts-expect-error Only a message event carries a limit: a cancellation creates no Turn.
  const cancel: SessionInput = { type: 'agent.session.input.cancel', max_steps: 64 };
  // @ts-expect-error A client function result continues its own Turn and keeps that Turn's limit.
  const result: SessionInput = { type: 'agent.session.input.tool_result', turn_id: 'turn_1', call_id: 'call_1', success: true, output: 'ok', max_steps: 64 };
  return { accepted, reached, text, cancel, result };
}
void contracts;
