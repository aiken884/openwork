import assert from "node:assert/strict"
import { test } from "node:test"
import {
  automationRunScope,
  headlessRunTokenScopes,
  InvalidAgentChannelScope,
  personalAgentChannelScopes,
  personalAgentChatTurnId,
  personalAgentChatTurnScope,
  personalAgentExecution,
  personalAgentRunScope,
} from "./workbot-turn-limits.js"

const suffix = "1".repeat(26)
const turnId = `pgct_${suffix}`
const channel = {
  id: "a".repeat(64),
  agentId: `pga_${suffix}`,
  memberId: `om_${suffix}`,
  messageId: `msg_${"f".repeat(32)}`,
  userId: `usr_${suffix}`,
  organizationId: `org_${suffix}`,
}

const [chatScope, bindingScope] = personalAgentChannelScopes(turnId, channel)

test("channel scope survives headless minting without inherited capability scopes", () => {
  for (const readOnly of [true, false]) {
    const inherited = ["other:capability", "openwork:agent-tool:connection:read"]
    const withheld = "openwork:agent-without-tool:connection/write"
    const scopes = new Set(headlessRunTokenScopes({ readOnly, scopes: [chatScope, bindingScope, withheld, ...inherited] }))
    assert.equal(scopes.has("mcp:write"), !readOnly)
    for (const scope of inherited) assert.equal(scopes.has(scope), false)
    assert.equal(scopes.has(withheld), true)
    assert.equal(personalAgentChatTurnId(scopes), turnId)
    assert.deepEqual(personalAgentExecution(scopes), { kind: "chat", id: turnId, channel })
  }
})

test("malformed, duplicate or conflicting bindings cannot fall back to an ordinary execution", () => {
  const malformed = [
    [bindingScope],
    [chatScope, "openwork:personal-agent-channel"],
    [chatScope, `${bindingScope}/extra`],
    [chatScope, bindingScope.replace(channel.id, "a".repeat(63))],
    [chatScope, bindingScope.replace(channel.messageId, `${channel.messageId}\n`)],
    [chatScope, bindingScope.replace(channel.organizationId, channel.userId)],
    [chatScope, bindingScope.replace(channel.memberId, "member")],
    [chatScope, bindingScope.replace(channel.agentId, `pga_8${suffix.slice(1)}`)],
    [personalAgentChatTurnScope("not-a-turn-id"), bindingScope],
    [chatScope, bindingScope, personalAgentChatTurnScope(`pgct_${"2".repeat(26)}`)],
    [chatScope, bindingScope, personalAgentRunScope("legacy-run")],
    [chatScope, bindingScope, automationRunScope("automation")],
    [chatScope, bindingScope, bindingScope.replace(channel.id, "b".repeat(64))],
  ]
  for (const scopes of malformed) {
    assert.throws(() => personalAgentExecution(new Set(scopes)), InvalidAgentChannelScope)
    assert.throws(() => personalAgentChatTurnId(new Set(scopes)), InvalidAgentChannelScope)
    assert.throws(() => headlessRunTokenScopes({ scopes }), InvalidAgentChannelScope)
  }
  assert.throws(() => personalAgentExecution([chatScope, bindingScope, bindingScope]), InvalidAgentChannelScope)
  assert.throws(() => headlessRunTokenScopes({ scopes: [chatScope, chatScope, bindingScope] }), InvalidAgentChannelScope)
})

test("standalone chat, run, and non-agent read-only scopes are unchanged", () => {
  const chat = personalAgentChatTurnScope("legacy-chat")
  const run = personalAgentRunScope("legacy-run")
  assert.deepEqual(personalAgentExecution(new Set([run, chat])), { kind: "chat", id: "legacy-chat" })
  assert.deepEqual(personalAgentExecution(new Set([run])), { kind: "run", id: "legacy-run" })
  assert.equal(personalAgentExecution(new Set(["mcp:read"])), undefined)
  assert.deepEqual(headlessRunTokenScopes({ readOnly: true, scopes: ["other:capability"] }), ["mcp:read", "other:capability"])
})
