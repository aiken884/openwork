import type { McpServer } from "@modelcontextprotocol/server"
import {
  extensionChannelAgentReceipt, extensionSessionMessage,
  type ExtensionChannelAgentAddress, type ExtensionChannelAgentInput, type ExtensionChannelAgentScope,
} from "@openwork/types/extensions"
import { z } from "zod"
import { chatCellChannelRequest } from "../remote-sessions/chat-cell.js"

const messageFields = {
  text: extensionSessionMessage.shape.text,
  requestId: z.string().min(1).max(128).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}\ud800-\udfff]+$/u).refine(id => id.trim() === id),
}
const question = z.strictObject({ to: extensionSessionMessage.shape.to, ...messageFields })
const reply = z.strictObject(messageFields)

export function registerAgentChannelTools(server: McpServer, deps: {
  actor: { organizationId: string; userId: string; memberId: string }
  address: ExtensionChannelAgentAddress
  scope: ExtensionChannelAgentScope
  activeScope: () => Promise<ExtensionChannelAgentScope | null>
}) {
  const toolError = (error: string) => ({ content: [{ type: "text" as const, text: JSON.stringify({ error }) }], isError: true })
  const send = async (input: ExtensionChannelAgentInput, signal: AbortSignal) => {
    try {
      signal.throwIfAborted()
      const active = await deps.activeScope()
      if (!active || ("to" in input
        ? (!active.askable.includes(input.to) && !active.replayTo?.includes(input.to)) || input.to === active.replyRecipient
        : !active.replayReply && (!active.replyTo || active.replyTo !== deps.scope.replyTo))) {
        return toolError("peer_message_not_allowed")
      }
      signal.throwIfAborted()
      const { id, agentId, messageId } = deps.address
      const response = await chatCellChannelRequest(deps.actor, {
        op: "agentSend", id, agentId, memberId: deps.actor.memberId, messageId, input,
      }, signal)
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        return toolError(response.status === 403 || response.status === 409 ? "peer_message_not_allowed" : "peer_message_unavailable")
      }
      const receipt = extensionChannelAgentReceipt.safeParse(await response.json())
      if (!receipt.success) return toolError("peer_message_unavailable")
      return { content: [{ type: "text" as const, text: JSON.stringify(receipt.data) }] }
    } catch {
      return toolError("peer_message_unavailable")
    }
  }

  if (deps.scope.replayTo?.length || deps.scope.askable.some(peer => peer !== deps.scope.replyRecipient)) {
    server.registerTool("message_peer", {
      description: "Ask an eligible peer in this exchange a new question using their exact ID. Reuse the same requestId and text on retry. Returns only a delivery receipt.",
      inputSchema: question,
    }, (input, ctx) => send(input, ctx.mcpReq.signal))
  }
  if (deps.scope.replyTo || deps.scope.replayReply) {
    server.registerTool("reply_to_peer", {
      description: "Answer the peer request bound to this turn. The exchange supplies the return address. Reuse the same requestId and text on retry. Returns only a delivery receipt.",
      inputSchema: reply,
    }, (input, ctx) => send(input, ctx.mcpReq.signal))
  }
}
