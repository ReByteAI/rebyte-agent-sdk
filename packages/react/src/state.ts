import type { AgentSessionEvent } from 'openai/resources/beta/agents/agents'
export interface AgentAttachment {
  fileId: string
  filename: string
  contentType: string
  size: number
  inputType: 'input_file' | 'input_image'
}

export interface AgentChatInput {
  text: string
  attachments: AgentAttachment[]
  /** Limit of model steps, 1 to 1000, for the Turn this message creates. A step is one model
   * call inside the Turn. Omitted means no limit. A Turn that needs one more step ends `failed`
   * with code `max_steps`; nothing continues automatically, and a new message continues the work. */
  max_steps?: number
  /** Audience for this message's Turn. Provider safety rules still apply. */
  content_audience?: 'general' | 'adult' | null
}

export interface AgentUploadProgress {
  loaded: number
  total: number
  percent: number
}

export interface ToolCallState {
  id: string
  outputIndex: number
  execution: 'server' | 'client'
  callId: string | null
  name: string
  serverLabel: string
  status: 'in_progress' | 'completed' | 'incomplete' | 'failed' | 'awaiting_output'
  arguments: string
  output: string | null
  error: string | null
}

export interface TextMessageState {
  id: string
  outputIndex: number
  text: string
  phase: 'commentary' | 'final_answer' | null
  status: 'in_progress' | 'completed' | 'incomplete'
}

export interface TurnState {
  status: 'idle' | 'in_progress' | 'completed' | 'failed'
  turnId: string | null
  outputText: string
  textMessages: TextMessageState[]
  error: string | null
  toolCalls: ToolCallState[]
  events: AgentSessionEvent[]
}

export class AgentTransportError extends Error {
  readonly status: number
  readonly code: string | null
  readonly body: unknown

  constructor(status: number, message: string, code: string | null, body: unknown) {
    super(message)
    this.name = 'AgentTransportError'
    this.status = status
    this.code = code
    this.body = body
  }
}

/** A Turn that ended `failed`. `code` is the Turn's error code as the API returned it, for
 * example `max_steps` or `session_budget_exceeded`; null when the Turn carried no error. */
export class AgentTurnError extends Error {
  readonly code: string | null
  readonly turnId: string

  constructor(turnId: string, message: string, code: string | null) {
    super(message)
    this.name = 'AgentTurnError'
    this.code = code
    this.turnId = turnId
  }
}

export function createTurnState(): TurnState {
  return {
    status: 'idle',
    turnId: null,
    outputText: '',
    textMessages: [],
    error: null,
    toolCalls: [],
    events: [],
  }
}

export interface AgentChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  attachments?: AgentAttachment[]
  status: 'completed' | 'streaming' | 'waiting' | 'failed' | 'cancelled'
  turnId: string | null
  projection: TurnState | null
}
