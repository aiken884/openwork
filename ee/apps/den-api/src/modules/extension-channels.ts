import { extensionSessionResult, type ExtensionSessionChannelWire, type ExtensionSessionRequest, type ExtensionSessionResult } from "@openwork/types/extensions"
import { z } from "zod"
import { chatCellChannelRequest } from "../remote-sessions/chat-cell.js"
import { resolveExtensionChannelAgents } from "./extension-agents.js"
import { InstallationError } from "./extension-registry.js"

type ChannelRequest = Extract<ExtensionSessionRequest, { op: "channelOpen" | "channelRead" | "channelStop" }>
type ChannelWire = Extract<ExtensionSessionChannelWire, { op: ChannelRequest["op"] }>
type Scope = { organizationId: string; userId: string; signal: AbortSignal }

const sendReceipt = z.union([
  z.strictObject({ alreadyPresent: z.boolean() }),
  z.strictObject({ queued: z.literal(true), position: z.number().int().positive() }),
])
const sessionTitle = z.string().min(1).max(200).regex(/^[^\p{Cc}\p{Zl}\p{Zp}\u202A-\u202E\u2066-\u2069\ud800-\udfff]+$/u).refine(title => title.trim().length > 0)

async function channelRequest(scope: Scope, body: ExtensionSessionChannelWire): Promise<unknown> {
  const response = await chatCellChannelRequest(scope, body, scope.signal)
  if (!response.ok) {
    await response.body?.cancel().catch(() => { scope.signal.throwIfAborted() })
    if (response.status === 400) throw new InstallationError(400, "invalid_session_channel_request")
    if (response.status === 403) throw new InstallationError(403, "forbidden")
    if (response.status === 409) throw new InstallationError(409, "chat_unavailable")
    throw new InstallationError(503, "chat_unavailable")
  }
  return response.json().catch(() => { scope.signal.throwIfAborted(); return null })
}

export async function extensionChannel(input: ChannelRequest, {
  scope, grant, derive, resolveThread, readSession, check,
}: {
  scope: Scope
  grant: ChannelWire["grant"]
  derive: (kind: string, value: string) => Promise<string>
  resolveThread: (ref: string) => Promise<{ sessionId: string }>
  readSession: (sessionId: string) => Promise<{ title: string } | null>
  check: () => Promise<void>
}): Promise<ExtensionSessionResult> {
  let wire: ChannelWire
  let titles: string[] = []
  if (input.op === "channelOpen") {
    const participants = input.participants.map(({ id, ref, name, description }) => ({
      id, ref, name, ...(description !== undefined ? { description } : {}),
    }))
    const byId = (left: { id: string }, right: { id: string }) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0
    const resolved = await Promise.all(participants.map(async participant => {
      const { sessionId } = await resolveThread(participant.ref)
      const session = await readSession(sessionId)
      const title = sessionTitle.safeParse(session?.title)
      if (!title.success) throw new InstallationError(409, "chat_unavailable")
      return { participant: { ...participant, sessionId }, title: title.data }
    }))
    titles = resolved.map(entry => entry.title)
    const chats = resolved.map(entry => entry.participant).sort(byId)
    await check()
    const agents = input.agents === undefined ? undefined : (await resolveExtensionChannelAgents({
      organizationId: scope.organizationId, userId: scope.userId, memberId: grant.memberId,
    }, input.agents, scope.signal)).sort(byId)
    const roster = agents ? [chats, agents] : [[...participants].sort(byId)]
    const id = await derive("session-channel", JSON.stringify([grant.pin.revision, grant.pin.digest, input.key, ...roster]))
    wire = { op: "channelOpen", id, grant, participants: chats, ...(agents ? { agents } : {}), confirm: input.confirm }
  } else if (input.op === "channelRead") {
    wire = { op: "channelRead", id: input.id, grant, after: input.after }
  } else {
    wire = { op: "channelStop", id: input.id, grant }
  }
  const result = extensionSessionResult.safeParse(await channelRequest(scope, wire))
  if (!result.success || result.data.op !== wire.op || ("id" in result.data && result.data.id !== wire.id)) {
    throw new InstallationError(503, "chat_unavailable")
  }
  await check()
  return result.data.op === "channelOpen" ? { ...result.data, titles } : result.data
}

export async function sendExtensionChannel(scope: Scope, ref: string, wire: Extract<ExtensionSessionChannelWire, { op: "send" }>): Promise<ExtensionSessionResult> {
  const result = sendReceipt.safeParse(await channelRequest(scope, wire))
  if (!result.success) throw new InstallationError(503, "chat_unavailable")
  return { op: "send", ref, ...result.data }
}
