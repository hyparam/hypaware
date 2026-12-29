import type { AiGatewayProjectedExchange, AiGatewayProjectedMessage } from '../../../../hypaware-plugin-kernel-types.js'

export interface CursorSession {
  id: string
  cwd: string
  dbPath: string
  frontend: 'editor' | 'cli'
  updatedAt: number
}

export interface CursorSnapshot {
  unchanged?: boolean
  root: string
  exchanges: AiGatewayProjectedExchange[]
}

export interface CursorMessage extends AiGatewayProjectedMessage {
  attributes?: { cursor: { generation_id: string, identity_source: string } }
}

/** A refused chat, with what its record still says. `updatedAt` is NaN when nothing dates it. */
export interface CursorRefusedChat {
  id: string
  cwd?: unknown
  updatedAt: number
}

/** What the last scheduled run could not read whole. Held in memory only. */
export interface CursorUnread {
  chats: number
  read: number
  /** False when a store did not open or the limit was reached, so chats are missing in both numbers. */
  listed: boolean
}

export interface CursorReadOptions {
  /** Without a chat, the store itself could not be listed. */
  onError?: (error: Error, chat?: CursorRefusedChat) => void
  env?: NodeJS.ProcessEnv
  homeDir?: string
  platform?: NodeJS.Platform
  editorDb?: string
  cliRoot?: string
}

export interface CursorCloudConnection {
  version: 1
  agentId: string
  repository: string
  cwd: string
}

export interface CursorCloudConversation {
  id: string
  messages: { id: string, type: string, text: string }[]
}

export interface CursorCloudSource {
  connection: CursorCloudConnection
  stateDir: string
  fetcher?: typeof fetch
  intervalMs?: number
  readMetadata?: (env: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<{ agentId: string, repository: string }>
}
