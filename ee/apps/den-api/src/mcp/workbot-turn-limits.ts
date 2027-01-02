import { isDenTypeId } from "@openwork-ee/utils/typeid"
import { extensionChannelAgentAddress, type ExtensionChannelAgentAddress } from "@openwork/types/extensions"
import type { AgentSourcesPolicy } from "@openwork/types/den/workbot-proactive"

const WITHOUT_CONNECTION_SCOPE_PREFIX = "openwork:workbot-without-connection:"
const WITHOUT_TOOL_SCOPE_PREFIX = "openwork:agent-without-tool:"
const LIMITED_AGENT_RUN_SCOPE = "openwork:agent-run-limited"
const AGENT_RUN_SCOPE_PREFIX = "openwork:agent-run:"
const AGENT_TOOL_CHOICE_PREFIX = "openwork:agent-tool:"

export function personalAgentRunScope(runId: string): string {
  return `${AGENT_RUN_SCOPE_PREFIX}${runId}`
}

export function personalAgentRunId(scopes: ReadonlySet<string>): string | undefined {
  for (const scope of scopes) {
    if (scope.startsWith(AGENT_RUN_SCOPE_PREFIX)) return scope.slice(AGENT_RUN_SCOPE_PREFIX.length)
  }
}

const AGENT_CHAT_TURN_SCOPE_PREFIX = "openwork:personal-agent-chat-turn:"
const AGENT_CHANNEL_SCOPE = "openwork:personal-agent-channel"
const AGENT_CHANNEL_SCOPE_PREFIX = `${AGENT_CHANNEL_SCOPE}:`
const AUTOMATION_RUN_SCOPE_PREFIX = "openwork:automation-run:"

export type AgentChannelBinding = ExtensionChannelAgentAddress & { userId: string; organizationId: string }
export type PersonalAgentExecution = { kind: "run" | "chat"; id: string; channel?: AgentChannelBinding }

export class InvalidAgentChannelScope extends Error {
  constructor() {
    super("invalid_personal_agent_channel_scope")
  }
}

export function personalAgentChatTurnScope(turnId: string): string {
  return `${AGENT_CHAT_TURN_SCOPE_PREFIX}${turnId}`
}

function isAgentChannelScope(scope: string): boolean {
  return scope === AGENT_CHANNEL_SCOPE || scope.startsWith(AGENT_CHANNEL_SCOPE_PREFIX)
}

function channelExecution(scopes: Iterable<string>): PersonalAgentExecution | undefined {
  let binding: string | undefined
  let turnId: string | undefined
  let conflictingExecution = false
  for (const scope of scopes) {
    if (isAgentChannelScope(scope)) {
      if (binding !== undefined) throw new InvalidAgentChannelScope()
      binding = scope
    } else if (scope.startsWith(AGENT_CHAT_TURN_SCOPE_PREFIX)) {
      if (turnId !== undefined) conflictingExecution = true
      turnId = scope.slice(AGENT_CHAT_TURN_SCOPE_PREFIX.length)
    } else if (scope.startsWith(AGENT_RUN_SCOPE_PREFIX) || scope.startsWith(AUTOMATION_RUN_SCOPE_PREFIX)) {
      conflictingExecution = true
    }
  }
  if (binding === undefined) return undefined
  if (conflictingExecution || !isDenTypeId("personalAgentChatTurn", turnId)) throw new InvalidAgentChannelScope()
  const parts = binding.slice(AGENT_CHANNEL_SCOPE_PREFIX.length).split("/")
  const [id, agentId, memberId, messageId, userId, organizationId] = parts
  const address = extensionChannelAgentAddress.safeParse({ id, agentId, memberId, messageId })
  if (parts.length !== 6 || !address.success || id?.length !== 64 || messageId?.length !== 36
    || !isDenTypeId("personalAgent", agentId) || !isDenTypeId("member", memberId)
    || !isDenTypeId("user", userId) || !isDenTypeId("organization", organizationId)) {
    throw new InvalidAgentChannelScope()
  }
  return { kind: "chat", id: turnId, channel: { ...address.data, userId, organizationId } }
}

export function personalAgentChannelScopes(turnId: string, channel: AgentChannelBinding): string[] {
  const { id, agentId, memberId, messageId, userId, organizationId } = channel
  const scopes = [personalAgentChatTurnScope(turnId), `${AGENT_CHANNEL_SCOPE_PREFIX}${[id, agentId, memberId, messageId, userId, organizationId].join("/")}`]
  channelExecution(scopes)
  return scopes
}

export function personalAgentChatTurnId(scopes: ReadonlySet<string>): string | undefined {
  const execution = channelExecution(scopes)
  if (execution) return execution.id
  for (const scope of scopes) {
    if (scope.startsWith(AGENT_CHAT_TURN_SCOPE_PREFIX)) return scope.slice(AGENT_CHAT_TURN_SCOPE_PREFIX.length)
  }
}

export function personalAgentExecution(scopes: ReadonlySet<string> | readonly string[]): PersonalAgentExecution | undefined {
  const execution = channelExecution(scopes)
  if (execution) return execution
  for (const scope of scopes) {
    if (scope.startsWith(AGENT_CHAT_TURN_SCOPE_PREFIX)) return { kind: "chat", id: scope.slice(AGENT_CHAT_TURN_SCOPE_PREFIX.length) }
  }
  for (const scope of scopes) {
    if (scope.startsWith(AGENT_RUN_SCOPE_PREFIX)) return { kind: "run", id: scope.slice(AGENT_RUN_SCOPE_PREFIX.length) }
  }
}

export function automationRunScope(runId: string): string {
  return `${AUTOMATION_RUN_SCOPE_PREFIX}${runId}`
}

export function automationRunId(scopes: ReadonlySet<string>): string | undefined {
  for (const scope of scopes) {
    if (scope.startsWith(AUTOMATION_RUN_SCOPE_PREFIX)) return scope.slice(AUTOMATION_RUN_SCOPE_PREFIX.length)
  }
}

export function isChannelAgentTurnLimitScope(scope: string): boolean {
  return scope.startsWith(WITHOUT_CONNECTION_SCOPE_PREFIX)
    || scope.startsWith(WITHOUT_TOOL_SCOPE_PREFIX)
    || scope.startsWith(AGENT_CHAT_TURN_SCOPE_PREFIX)
    || isAgentChannelScope(scope)
    || scope === LIMITED_AGENT_RUN_SCOPE
}

export function isWorkbotTurnLimitScope(scope: string): boolean {
  return isChannelAgentTurnLimitScope(scope)
    || scope.startsWith(AGENT_RUN_SCOPE_PREFIX)
    || scope.startsWith(AUTOMATION_RUN_SCOPE_PREFIX)
    || scope.startsWith(AGENT_TOOL_CHOICE_PREFIX)
}

export function isLimitedAgentRun(scopes: ReadonlySet<string>): boolean {
  return scopes.has(LIMITED_AGENT_RUN_SCOPE) || personalAgentExecution(scopes) !== undefined
}

export function headlessRunTokenScopes(input: { readOnly?: boolean; scopes?: readonly string[] }): string[] {
  const scopes = input.scopes ?? []
  const channel = channelExecution(scopes)
  const extra = channel ? scopes.filter(isChannelAgentTurnLimitScope) : input.readOnly ? scopes : scopes.filter(isWorkbotTurnLimitScope)
  return input.readOnly ? ["mcp:read", ...extra] : ["mcp:read", "mcp:write", ...extra]
}

export function workbotTurnLimitScopes(policy: Pick<AgentSourcesPolicy, "connections">): string[] {
  return Object.entries(policy.connections)
    .filter(([, value]) => value === "off")
    .map(([connectionId]) => `${WITHOUT_CONNECTION_SCOPE_PREFIX}${connectionId}`)
}

export function connectionsWithheld(scopes: ReadonlySet<string>): ReadonlySet<string> | undefined {
  const ids = new Set<string>()
  for (const scope of scopes) {
    if (!scope.startsWith(WITHOUT_CONNECTION_SCOPE_PREFIX)) continue
    const id = scope.slice(WITHOUT_CONNECTION_SCOPE_PREFIX.length)
    if (id) ids.add(id)
  }
  return ids.size ? ids : undefined
}

export function agentToolLimitScopes(blocks: {
  connections: readonly string[]
  tools: readonly { connectionId: string; toolName: string }[]
}): string[] {
  if (blocks.connections.length === 0 && blocks.tools.length === 0) return []
  return [
    LIMITED_AGENT_RUN_SCOPE,
    ...blocks.connections.map((connectionId) => `${WITHOUT_CONNECTION_SCOPE_PREFIX}${connectionId}`),
    ...blocks.tools.map((tool) => `${WITHOUT_TOOL_SCOPE_PREFIX}${encodeURIComponent(tool.connectionId)}/${encodeURIComponent(tool.toolName)}`),
  ]
}

export const LIMITED_AGENT_RUN_MESSAGE = "This run belongs to an agent whose owner limited its tools, so it cannot start other work or change Automations and agents."

export function toolsWithheld(scopes: ReadonlySet<string>): ReadonlyMap<string, ReadonlySet<string>> | undefined {
  const byConnection = new Map<string, Set<string>>()
  for (const scope of scopes) {
    if (!scope.startsWith(WITHOUT_TOOL_SCOPE_PREFIX)) continue
    const [connectionPart, toolPart, ...rest] = scope.slice(WITHOUT_TOOL_SCOPE_PREFIX.length).split("/")
    if (!connectionPart || !toolPart || rest.length) continue
    let connectionId: string
    let toolName: string
    try {
      connectionId = decodeURIComponent(connectionPart)
      toolName = decodeURIComponent(toolPart)
    } catch {
      continue
    }
    const tools = byConnection.get(connectionId) ?? new Set<string>()
    tools.add(toolName)
    byConnection.set(connectionId, tools)
  }
  return byConnection.size ? byConnection : undefined
}

export const AGENT_TOOL_WITHHELD_MESSAGE = "is turned off for this agent. Its owner decides that in the agent's settings."

export const WORKBOT_CONNECTION_WITHHELD_MESSAGE = "isn't allowed for Workbot in your organization. An admin decides that in Workbot's settings."
