import type * as OfficialAgents from 'openai/resources/beta/agents/agents';

export type ReasoningEffort = NonNullable<OfficialAgents.AgentReasoningParam['effort']>;
export interface AgentModel {
  object: 'agent.model';
  id: string;
  reasoning: {
    supported_efforts: ReasoningEffort[];
    default_effort: ReasoningEffort;
    effort_aliases: Partial<Record<ReasoningEffort, ReasoningEffort>>;
  };
}
export interface AgentModelList { object: 'list'; data: AgentModel[] }

export interface ImageSearchTool {
  type: 'image_search';
}

export interface ImageSearchResult {
  title: string;
  source_url: string;
  image_url: string | null;
  thumbnail_url: string | null;
  width: number | null;
  height: number | null;
}

/** Parsed output of a successful `rebyte_image_search` function call. */
export interface ImageSearchOutput {
  results: ImageSearchResult[];
}

export interface AgentResource extends Omit<OfficialAgents.Agent, 'tools'> {
  tools: Array<OfficialAgents.Agent['tools'][number] | ImageSearchTool>;
}
export interface AgentCreateParams extends Omit<OfficialAgents.AgentCreateParams, 'tools'> {
  tools?: Array<OfficialAgents.PersistedAgentToolParam | ImageSearchTool> | null;
  /**
   * Organization-scoped creation key (1 to 256 characters), sent as the `Idempotency-Key` header.
   * A retry after a lost response returns the Agent the first attempt created (HTTP 200; a new
   * Agent is 201). A different request, or a key whose Agent was deleted, is 409 `idempotency_key_in_use`.
   */
  'Idempotency-Key'?: string;
}
export interface AgentUpdateParams extends Omit<OfficialAgents.AgentUpdateParams, 'tools'> {
  tools?: AgentCreateParams['tools'];
}
export interface AgentListParams extends OfficialAgents.AgentListParams {
  /** Exact-match filter, 1 to 16 entries: only Agents carrying every entry. Filtered by Rebyte. */
  metadata?: Record<string, string>;
}
