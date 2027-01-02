import { createHash } from "node:crypto"
import { and, eq, isNull } from "@openwork-ee/den-db/drizzle"
import { PersonalAgentRevisionTable, PersonalAgentTable } from "@openwork-ee/den-db/schema"
import { createDenTypeIdFromUuid, isDenTypeId, normalizeDenTypeId } from "@openwork-ee/utils/typeid"
import {
  extensionChannelAgentAddress,
  extensionChannelAgentScope,
  type ExtensionChannelAgentAddress,
  type ExtensionChannelAgentScope,
  type ExtensionChannelAgentStatusResult,
} from "@openwork/types/extensions"
import { db } from "../db.js"
import { organizationFeatureEnabled } from "../features.js"
import { CHANNEL_AGENT_SESSION_PREFIX, createHeadlessRunnerClient, defaultHeadlessRunnerDeps } from "../headless-runner/client.js"
import type { PersonalAgentExecution } from "../mcp/workbot-turn-limits.js"
import { chatCellChannelRequest } from "../remote-sessions/chat-cell.js"
import { resolveCloudActor, type CloudActor } from "../remote-sessions/cloud-actor.js"
import { personalAgentAccessRows } from "./access.js"
import { personalAgentListing } from "./audience.js"
import { personalAgentSpend } from "./spend.js"

type ChannelAgentStatus = ExtensionChannelAgentStatusResult["status"]

export function channelAgentSessionId({ id, agentId }: Pick<ExtensionChannelAgentAddress, "id" | "agentId">): string {
  return CHANNEL_AGENT_SESSION_PREFIX + createHash("sha256").update(JSON.stringify([id, agentId])).digest("hex")
}

export function channelAgentTurnId({ messageId }: Pick<ExtensionChannelAgentAddress, "messageId">) {
  const match = /^msg_([a-f0-9]{8})([a-f0-9]{4})([a-f0-9]{4})([a-f0-9]{4})([a-f0-9]{12})$/.exec(messageId)
  if (!match) throw new Error("invalid_channel_agent_message_id")
  return createDenTypeIdFromUuid("personalAgentChatTurn", match.slice(1).join("-"))
}

export function channelAgentOwner({ organizationId, memberId }: { organizationId: string; memberId: string }): string {
  return `agent-chat:${organizationId}:${memberId}`
}

export async function channelAgentDefinition(organizationId: string, agentId: string) {
  const [row] = await db.$primary.select({
    name: PersonalAgentTable.name, brief: PersonalAgentRevisionTable.brief,
    ownerBudgetMicros: PersonalAgentRevisionTable.monthly_budget_micros,
    adminBudgetMicros: PersonalAgentTable.admin_monthly_budget_micros,
  }).from(PersonalAgentTable).innerJoin(PersonalAgentRevisionTable, eq(PersonalAgentRevisionTable.id, PersonalAgentTable.current_revision_id))
    .where(and(eq(PersonalAgentTable.id, normalizeDenTypeId("personalAgent", agentId)),
      eq(PersonalAgentTable.organization_id, normalizeDenTypeId("organization", organizationId)),
      eq(PersonalAgentTable.state, "active"), isNull(PersonalAgentTable.paused_at))).limit(1)
  if (!row) return null
  const spend = await personalAgentSpend(organizationId, [{ agentId, ownerBudgetMicros: row.ownerBudgetMicros, adminBudgetMicros: row.adminBudgetMicros }])
  return { name: row.name, brief: row.brief, overBudget: spend.get(agentId)?.overBudget !== false }
}

async function readChannelAgent(actor: CloudActor, address: ExtensionChannelAgentAddress) {
  if (actor.memberId !== address.memberId || !extensionChannelAgentAddress.safeParse(address).success ||
    !isDenTypeId("personalAgent", address.agentId)) return null
  const [enabled, [row]] = await Promise.all([
    organizationFeatureEnabled(actor.organizationId, "personalAgents", { userId: actor.userId, database: db.$primary }),
    personalAgentAccessRows(actor, eq(PersonalAgentTable.id, address.agentId), 1, true),
  ])
  if (!enabled || row?.agent.state !== "active" || row.agent.paused_at !== null) return null
  if (row.directlyListed) return row.agent
  const listing = await personalAgentListing(actor, [row.agent.id])
  return listing(row.agent.id, row.directlyListed, row.teamIds).listed ? row.agent : null
}

async function verifiedScope(actor: CloudActor, address: ExtensionChannelAgentAddress, agentName: string, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const response = await chatCellChannelRequest(actor, { op: "agentScope", ...address }, signal)
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    if ([400, 403, 404, 409, 410].includes(response.status)) return null
    throw new Error("channel_agent_scope_unavailable")
  }
  const parsed = extensionChannelAgentScope.safeParse(await response.json())
  signal?.throwIfAborted()
  if (!parsed.success) throw new Error("channel_agent_scope_invalid")
  const scope = parsed.data
  return scope.self.id === address.agentId && scope.self.name === agentName && scope.incoming.id === address.messageId ? scope : null
}

export async function readChannelAgentScope(actor: CloudActor, address: ExtensionChannelAgentAddress, signal?: AbortSignal): Promise<ExtensionChannelAgentScope | null> {
  signal?.throwIfAborted()
  const agent = await readChannelAgent(actor, address)
  return agent ? verifiedScope(actor, address, agent.name, signal) : null
}

async function runnerStatus(actor: CloudActor, address: ExtensionChannelAgentAddress): Promise<ChannelAgentStatus> {
  const deps = defaultHeadlessRunnerDeps(process.env, { memberId: actor.memberId })
  if (!deps) throw new Error("channel_agent_runner_unavailable")
  const read = await createHeadlessRunnerClient(deps).readAgentChatTurnStatus(
    channelAgentSessionId(address), address.messageId, channelAgentOwner(actor),
  )
  if (!read.ok) {
    if (read.status === 404) return null
    throw new Error("channel_agent_status_unavailable")
  }
  switch (read.value) {
    case "queued":
    case "running":
    case "completed":
    case "failed":
      return read.value
    case "aborted":
      return "cancelled"
    case "interrupted":
      return "failed"
    default:
      throw new Error("channel_agent_status_unknown")
  }
}

export async function readChannelAgentStatus(actor: CloudActor, address: ExtensionChannelAgentAddress): Promise<ChannelAgentStatus> {
  return (await readChannelAgent(actor, address)) ? runnerStatus(actor, address) : "failed"
}

async function verifiedChannelBinding(execution: PersonalAgentExecution, organizationId: string, actingMemberId?: string, userId?: string) {
  if (execution.kind !== "chat" || !execution.channel) return null
  const { organizationId: boundOrganizationId, userId: boundUserId, ...address } = execution.channel
  if (boundOrganizationId !== organizationId || (actingMemberId !== undefined && actingMemberId !== address.memberId) ||
    (userId !== undefined && userId !== boundUserId) || !isDenTypeId("organization", boundOrganizationId) ||
    !isDenTypeId("user", boundUserId) || !extensionChannelAgentAddress.safeParse(address).success) return null
  try {
    if (execution.id !== channelAgentTurnId(address)) return null
    const resolved = await resolveCloudActor(boundOrganizationId, boundUserId, false)
    if (!("actor" in resolved) || resolved.actor.memberId !== address.memberId) return null
    const { actor } = resolved
    const agent = await readChannelAgent(actor, address)
    if (!agent) return null
    const channelScope = await verifiedScope(actor, address, agent.name)
    return channelScope ? { actor, address, agent, channelScope } : null
  } catch {
    return null
  }
}

export async function renewableChannelAgent(execution: PersonalAgentExecution, organizationId: string, memberId: string, userId: string) {
  const verified = await verifiedChannelBinding(execution, organizationId, memberId, userId)
  if (!verified) return false
  const current = await channelAgentDefinition(organizationId, verified.agent.id)
  return current?.name === verified.agent.name && !current.overBudget
}

export async function activeChannelAgentContext(execution: PersonalAgentExecution, organizationId: string, actingMemberId?: string, userId?: string) {
  const verified = await verifiedChannelBinding(execution, organizationId, actingMemberId, userId)
  if (!verified) return null
  const { actor, address, agent, channelScope } = verified
  try {
    if (await runnerStatus(actor, address) !== "running") return null
    return {
      agentId: agent.id, agentName: agent.name, memberId: actor.memberId, userId: actor.userId,
      paused: false as const, legacyConnectorAccess: agent.legacy_connector_access,
      neverConnectionIds: agent.never_connection_ids ?? [], defaultConnectorsOff: true as const, channelScope,
    }
  } catch {
    return null
  }
}
