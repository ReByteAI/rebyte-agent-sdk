import { APIResource } from 'openai/core/resource';
import { APIPromise } from 'openai/core/api-promise';
import type { EnvironmentInfo } from 'openai/resources/beta/agents/environments/environments';
import type { SessionCreateParamsBase } from 'openai/resources/beta/agents/sessions/sessions';
import { buildHeaders, path, type RequestOptions } from '../../request';

/** Attach at Session creation to an Environment owned by the authenticated
 * organization. The developer coordinates its shared files, processes and MCP
 * names; a reference cannot override setup or create Session-level VM isolation.
 */
export interface EnvironmentReference { type: 'reference'; environment_id: string }
export interface EnvironmentCreateParams {
  environment: Extract<SessionCreateParamsBase['environment'], { type: 'openai_hosted' }>;
  vault_ids?: string[];
}
export interface EnvironmentDeleted { id: string; object: 'agent.environment.deleted'; deleted: true }
/**
 * Progress of Environment initialization. `interrupted` is not a failure: the Sandbox identity
 * and files are kept. `step_outcome: 'unknown'` means the named step started and Rebyte does
 * not know whether it finished; Rebyte never repeats such a step by itself unless it is idempotent.
 */
export interface EnvironmentInitialization {
  state: 'pending' | 'running' | 'interrupted' | 'failed' | 'ready';
  step: string | null;
  step_outcome: 'unknown' | 'failed' | null;
}
export type RebyteEnvironmentInfo = EnvironmentInfo & { initialization: EnvironmentInitialization };
/**
 * The caller's decision for the one step with an unknown outcome. `rerun`: running this exact
 * step again is acceptable. `mark_completed`: the caller verified the step's effect.
 */
export interface InitializationResolveParams { step: string; resolution: 'rerun' | 'mark_completed' }
export interface InitializationResolved { id: string; object: 'agent.environment'; type: 'openai_hosted'; status: 'pending'; initialization: EnvironmentInitialization }

/** Shared Rebyte environments use the official transport, without patching the official resource methods. */
export class Environments extends APIResource {
  readonly files = this._client.beta.agents.environments.files;
  create(body: EnvironmentCreateParams, options?: RequestOptions): APIPromise<EnvironmentInfo> {
    return this._client.post('/agents/environments', { maxRetries: 0, ...options, body,
      headers: buildHeaders([{ 'OpenAI-Beta': 'agents=v1' }, options?.headers]), __security: { bearerAuth: true } });
  }
  retrieve(environmentID: string, options?: RequestOptions): APIPromise<RebyteEnvironmentInfo> {
    return this._client.beta.agents.environments.retrieve(environmentID, options) as APIPromise<RebyteEnvironmentInfo>;
  }
  /**
   * Resolve one interrupted initialization step and let initialization continue. Never retried
   * automatically: after a lost response, read `initialization` again before deciding again,
   * because a repeated `rerun` after the step ran would authorize one more run of it.
   */
  resolveInitialization(environmentID: string, body: InitializationResolveParams, options?: RequestOptions): APIPromise<InitializationResolved> {
    return this._client.post(path`/agents/environments/${environmentID}/initialization/resolve`, { ...options, maxRetries: 0, body,
      headers: buildHeaders([{ 'OpenAI-Beta': 'agents=v1' }, options?.headers]), __security: { bearerAuth: true } });
  }
  delete(environmentID: string, options?: RequestOptions): APIPromise<EnvironmentDeleted> {
    return this._client.delete(path`/agents/environments/${environmentID}`, { maxRetries: 0, ...options,
      headers: buildHeaders([{ 'OpenAI-Beta': 'agents=v1' }, options?.headers]), __security: { bearerAuth: true } });
  }
}
export type { EnvironmentInfo };
