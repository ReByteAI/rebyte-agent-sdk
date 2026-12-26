import type * as OfficialAgents from 'openai/resources/beta/agents/agents';

export type ReasoningEffort = NonNullable<OfficialAgents.AgentReasoningParam['effort']>;
export interface AgentModel {
  object: 'agent.model';
  id: string;
  max_output_tokens?:
    | { supported: true; minimum: number; maximum: number }
    | { supported: false; reason: 'visible_output_only' | 'route_unavailable' };
  reasoning: {
    supported_efforts: ReasoningEffort[];
    default_effort: ReasoningEffort;
    effort_aliases: Partial<Record<ReasoningEffort, ReasoningEffort>>;
  };
}
export interface AgentModelList { object: 'list'; data: AgentModel[] }

export interface AgentBudget { max_credits: number }
export interface ImageGenerationTool {
  type: 'image_generation';
  model: 'bytedance-seed/seedream-5-5' | 'gpt-image-2.6-flare' | 'gemini-3.1-flash-lite-image';
  max_calls_per_turn?: number;
}
export interface VideoGenerationTool {
  type: 'video_generation';
  model?: 'muse-video-2.0';
  resolution?: '720p';
  /** Whole seconds across all clips in this Turn, from 4 through 15. */
  max_duration_seconds?: number;
  max_calls_per_turn?: number;
}
export type GenerationTool = ImageGenerationTool | VideoGenerationTool;
export type MediaGenerationOutput = {
  id: string;
  size_bytes: number;
  credits_used: number;
  download_path: string;
} & (
  | { model: ImageGenerationTool['model']; content_type: 'image/png' | 'image/jpeg' | 'image/webp' }
  | { model: 'muse-video-2.0'; content_type: 'video/mp4'; duration_seconds: number; size: string }
);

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
  max_output_tokens?: number | null;
  budget?: AgentBudget | null;
  tools: Array<OfficialAgents.Agent['tools'][number] | ImageSearchTool | GenerationTool>;
}
export interface AgentCreateParams extends Omit<OfficialAgents.AgentCreateParams, 'tools'> {
  /** Maximum generated tokens per model call, including reasoning. Omit or pass null for the model limit. */
  max_output_tokens?: number | null;
  budget?: AgentBudget | null;
  tools?: Array<OfficialAgents.PersistedAgentToolParam | ImageSearchTool | GenerationTool> | null;
  /**
   * Organization-scoped creation key (1 to 256 characters), sent as the `Idempotency-Key` header.
   * A retry after a lost response returns the Agent the first attempt created (HTTP 200; a new
   * Agent is 201). A different request, or a key whose Agent was deleted, is 409 `idempotency_key_in_use`.
   */
  'Idempotency-Key'?: string;
}
export interface AgentUpdateParams extends Omit<OfficialAgents.AgentUpdateParams, 'tools'> {
  max_output_tokens?: number | null;
  budget?: AgentBudget | null;
  tools?: AgentCreateParams['tools'];
}
export interface AgentListParams extends OfficialAgents.AgentListParams {
  /** Exact-match filter, 1 to 16 entries: only Agents carrying every entry. Filtered by Rebyte. */
  metadata?: Record<string, string>;
}
