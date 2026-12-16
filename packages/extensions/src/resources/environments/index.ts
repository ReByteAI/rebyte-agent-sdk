import { APIResource } from 'openai/core/resource';
import { APIPromise } from 'openai/core/api-promise';
import type { EnvironmentInfo } from 'openai/resources/beta/agents/environments/environments';
import type { SessionCreateParamsBase } from 'openai/resources/beta/agents/sessions/sessions';
import type { RebyteSandbox } from '../../rebyte-sandbox';
import { buildHeaders, creationKey, path, type RequestOptions } from '../../request';

/** Attach at Session creation to an Environment owned by the authenticated
 * organization. The developer coordinates its shared files, processes and MCP
 * names; a reference cannot override setup or create Session-level VM isolation.
 */
export interface EnvironmentReference { type: 'reference'; environment_id: string }
export interface EnvironmentCreateParams {
  environment: Extract<SessionCreateParamsBase['environment'], { type: 'openai_hosted' }> | RebyteSandbox;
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
  /** Number of the current initialization run. A resolution names the run it was decided for. */
  run: number;
  step: string | null;
  step_outcome: 'unknown' | 'failed' | null;
}
export type RebyteEnvironmentInfo = EnvironmentInfo & { initialization: EnvironmentInitialization };
/**
 * The caller's decision for the one step with an unknown outcome, made for one observed run.
 * `rerun`: running this exact step again is acceptable. `mark_completed`: the caller accepts
 * the step as done. An interrupted Environment cannot be inspected through the API, so the
 * decision rests on what the caller knows about its own command. A command of the
 * interrupted attempt may still be running inside the Sandbox.
 */
export interface InitializationResolveParams {
  step: string;
  resolution: 'rerun' | 'mark_completed';
  /** `initialization.run` as read with the `interrupted` state this decision answers. */
  run: number;
  /**
   * Identifies this one operation. Store it with the decision and send the same key when
   * repeating the request: the server then answers from its record (`replayed: true`) and
   * authorizes nothing again. Without it a key is generated for this call only.
   */
  'Idempotency-Key'?: string;
}
export interface InitializationResolution {
  id: string; object: 'agent.environment.initialization.resolution'; environment_id: string;
  step: string; resolution: 'rerun' | 'mark_completed'; run: number; created_at: number;
  /** True when this answer repeats an earlier accepted request with the same key. */
  replayed: boolean;
  initialization: EnvironmentInitialization;
}

/** Shared Rebyte environments use the official transport, without patching the official resource methods. */
export class Environments extends APIResource {
  readonly files = this._client.beta.agents.environments.files;
  create(body: EnvironmentCreateParams, options?: RequestOptions): APIPromise<EnvironmentInfo> {
    // The route has no idempotency contract, so this call is never retried by the transport.
    return this._client.post('/agents/environments', { ...options, maxRetries: 0, body,
      headers: buildHeaders([{ 'OpenAI-Beta': 'agents=v1' }, options?.headers]), __security: { bearerAuth: true } });
  }
  retrieve(environmentID: string, options?: RequestOptions): APIPromise<RebyteEnvironmentInfo> {
    return this._client.beta.agents.environments.retrieve(environmentID, options) as APIPromise<RebyteEnvironmentInfo>;
  }
  /**
   * Record one decision for one interrupted initialization step and let initialization continue.
   * One key authorizes one use of the decision: a repeat with the same key, by the transport
   * or by the caller after a lost response, is answered from the server's record.
   */
  resolveInitialization(environmentID: string, params: InitializationResolveParams, options?: RequestOptions): APIPromise<InitializationResolution> {
    const { 'Idempotency-Key': key, ...body } = params;
    return this._client.post(path`/agents/environments/${environmentID}/initialization/resolve`, { maxRetries: 0, ...options, body,
      headers: buildHeaders([{ 'OpenAI-Beta': 'agents=v1', 'Idempotency-Key': creationKey(key) }, options?.headers]), __security: { bearerAuth: true } });
  }
  delete(environmentID: string, options?: RequestOptions): APIPromise<EnvironmentDeleted> {
    return this._client.delete(path`/agents/environments/${environmentID}`, { maxRetries: 0, ...options,
      headers: buildHeaders([{ 'OpenAI-Beta': 'agents=v1' }, options?.headers]), __security: { bearerAuth: true } });
  }
}
export type { EnvironmentInfo };
