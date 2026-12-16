// Compile the public package, including streaming overloads and rejected configurations.
import { RebyteExtensions, rebyteSandbox, type RebyteSandbox, type WorkflowRun, type WorkflowRunEvent, type WorkflowDraft } from '@rebyteai/agent-extensions';
import type { Stream } from 'openai/core/streaming';
import type { WorkflowDefinition } from '@rebyteai/agent-extensions';

async function contracts(client: RebyteExtensions, stream: boolean) {
  const environment: RebyteSandbox = rebyteSandbox({ environment_template_id: 'template-1', network: { access: 'enabled' } });
  const templateId: string | undefined = environment.environment_template_id;
  await client.sessions.create({ agent_id: 'agent_1', environment });
  await client.environments.create({ environment });
  // @ts-expect-error Template IDs must be strings.
  rebyteSandbox({ environment_template_id: 123 });
  // @ts-expect-error An Environment reference cannot select another template.
  client.sessions.create({ agent_id: 'agent_1', environment: { type: 'reference', environment_id: 'env_1', environment_template_id: templateId } });
  const definition: WorkflowDefinition = { code: 'async input => input', input_schema: {} };
  const run: WorkflowRun = await client.workflowAgents.preview({ ...definition, input: null });
  const events: Stream<WorkflowRunEvent> = await client.workflowAgents.runs.create('wfa_1', { input: {}, stream: true });
  const either: WorkflowRun | Stream<WorkflowRunEvent> = await client.workflowAgents.test('wfa_1', { input: [], version: 1, stream });
  const draft: WorkflowDraft = (await client.workflowAgents.generate({ prompt: 'Sum numbers' })).draft;
  for await (const event of await client.workflowAgents.generate({ prompt: 'Sum numbers', stream: true })) {
    if (event.type === 'generation.completed') event.draft.code.toUpperCase();
  }
  for await (const event of events) {
    if (event.type === 'workflow.run.tool.failed') event.error.toUpperCase();
    if (event.type === 'workflow.run.completed') event.run.result satisfies unknown;
  }
  // @ts-expect-error A saved-version test requires an explicit version.
  client.workflowAgents.test('wfa_1', { input: {} });
  // @ts-expect-error Workflow input is required, including when its value is null.
  client.workflowAgents.runs.create('wfa_1', {});
  // @ts-expect-error A function declaration requires its description and parameters.
  const clientTool: WorkflowDefinition = { ...definition, tools: [{ type: 'function', name: 'local' }] };
  // @ts-expect-error Workflows support Rebyte-hosted or no environment, not self-hosted.
  const selfHosted: WorkflowDefinition = { ...definition, environment: { type: 'self_hosted' } };
  // @ts-expect-error 64-bit SSE sequences must remain strings.
  client.workflowAgents.runs.events.stream('run_1', { after: 123 });
  return { run, either, draft, clientTool, selfHosted };
}
void contracts;
