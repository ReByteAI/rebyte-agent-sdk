import type OpenAI from 'openai';
import { APIResource } from 'openai/core/resource';
import { APIPromise } from 'openai/core/api-promise';
import { CursorPage, PagePromise } from 'openai/core/pagination';
import { buildHeaders, type RequestOptions, creationKey } from '../../request';
import type { AgentModelList, AgentCreateParams, AgentListParams, AgentResource, AgentUpdateParams } from './types';

export type AgentsPage = CursorPage<AgentResource>;

/** Agent tools, keyed creation, and metadata filtering on the official client's transport. */
export class Agents extends APIResource {
  readonly retrieve: (agentID: string, options?: RequestOptions) => APIPromise<AgentResource> =
    this._client.beta.agents.retrieve.bind(this._client.beta.agents);
  readonly update = this._client.beta.agents.update.bind(this._client.beta.agents) as
    (agentID: string, body?: AgentUpdateParams | null, options?: RequestOptions) => APIPromise<AgentResource>;
  readonly delete: OpenAI['beta']['agents']['delete'] = this._client.beta.agents.delete.bind(this._client.beta.agents);

  /** Built-in models and reasoning settings. Organization-owned models use rebyte.models. */
  listModels(options?: RequestOptions): APIPromise<AgentModelList> {
    return this._client.get('/agents/models', { ...options,
      headers: buildHeaders([{ 'OpenAI-Beta': 'agents=v1' }, options?.headers]), __security: { bearerAuth: true } });
  }

  create(params: AgentCreateParams, options?: RequestOptions): APIPromise<AgentResource> {
    const { 'Idempotency-Key': key, ...body } = params;
    return this._client.post('/agents', { maxRetries: 0, ...options, body,
      headers: buildHeaders([{ 'OpenAI-Beta': 'agents=v1', 'Idempotency-Key': creationKey(key) }, options?.headers]),
      __security: { bearerAuth: true } });
  }
  list(query: AgentListParams = {}, options?: RequestOptions): PagePromise<AgentsPage, AgentResource> {
    return this._client.getAPIList('/agents', CursorPage<AgentResource>, {
      ...options, query, headers: buildHeaders([{ 'OpenAI-Beta': 'agents=v1' }, options?.headers]), __security: { bearerAuth: true },
    });
  }
}
