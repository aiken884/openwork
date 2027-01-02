import assert from "node:assert/strict"
import { after, test } from "node:test"
import { createHash } from "node:crypto"
import { normalizeDenTypeId } from "@openwork-ee/utils/typeid"
import { personalAgentDetailSchema, personalAgentStandingChatSchema } from "@openwork/types/den/personal-agents"
import { extensionSessionChannelWire, type ExtensionChannelAgentAddress } from "@openwork/types/extensions"
import { bootDen, field, startFakeHttpServer, startFakeMcpServer, summary, text, type Call } from "./harness.js"
import { gatewayFixtureEnv, grantGatewayModels, stubPublicModelCatalog } from "./gateway-fixture.js"

const restore = stubPublicModelCatalog()
const callback = "fixture-runner-callback-at-least-thirty-two-characters"
const cellCallback = "fixture-cloud-callback"
const cellToken = "fixture-cloud-cell"
const runnerToken = "fixture-local-runner-at-least-thirty-two-characters"
const brief = "Verify figures in the rehearsal tracker."
const name = "Recording researcher"
const privateMessage = "Private editor discussion."
const note = "The production log uses seconds."
const question = "How long should we record?"
const source = "interviewer"
const sessions = new Map<string, { owner: string; instructions: string; computer: boolean; desktop: boolean }>()
type Turn = { id: string; session: string; token: string; grant: string; model: string; prompt: string; status: string }
const turns: Turn[] = []
const scopes: unknown[] = []
const messages: unknown[] = []
let statusReads = 0
let stopped = false
let full = false
let ownerKey = ""
let ready = true

// Only the two service boundaries are fixtures. The Cloud actor, agent access,
// grant exchange, tool dispatch, permissions and membership checks run in Den.
const cell = await startFakeHttpServer((req, raw, res) => {
  assert.equal(req.url, "/internal/session-channels")
  assert.equal(req.headers.authorization === `Bearer ${cellToken}`, true)
  assert.equal(req.headers["x-openwork-chat-owner"], ownerKey)
  const body = extensionSessionChannelWire.parse(JSON.parse(raw))
  res.setHeader("content-type", "application/json")
  if (stopped) { res.writeHead(409).end("{}"); return }
  if (body.op === "agentScope") {
    scopes.push(body)
    res.end(JSON.stringify({
      self: { id: body.agentId, name }, peers: [{ id: source, name: "Interviewer" }, { id: "editor", name: "Editor" }],
      askable: ["editor"], incoming: { id: body.messageId, text: question, from: source, at: Date.now() },
      replyTo: body.messageId, replyRecipient: source,
    }))
    return
  }
  assert.equal(body.op, "agentSend")
  messages.push(body)
  res.end(JSON.stringify({ id: `msg_${"9".repeat(32)}`, state: "delivered" }))
})
const runner = await startFakeHttpServer((req, raw, res) => {
  const url = new URL(req.url ?? "/", "http://runner")
  const [, , , session, kind, messageId, end] = url.pathname.split("/")
  assert.equal(req.headers.authorization === `Bearer ${runnerToken}`, true)
  res.setHeader("content-type", "application/json")
  const data: unknown = raw ? JSON.parse(raw) : null
  if (req.method === "PUT") {
    assert.equal(field(data, "profile"), "agent_chat")
    sessions.set(session, {
      instructions: text(field(data, "instructions"), "instructions"),
      owner: text(field(data, "owner"), "owner"),
      computer: field(data, "computer") === true, desktop: field(data, "desktop") === true,
    })
    res.writeHead(201).end(JSON.stringify({ id: session, profile: "agent_chat", ...(ready ? { channelMessaging: true } : {}) }))
    return
  }
  if (req.method === "POST" && kind === "turns") {
    if (full) { res.writeHead(429).end(JSON.stringify({ error: "too_many_queued" })); return }
    assert.equal(field(data, "credentials", "mcpToken"), undefined)
    assert.equal(typeof field(data, "credentials", "modelAccess", "apiKey"), "string")
    turns.push({
      session, id: text(field(data, "messageId"), "turn"), token: text(field(data, "credentials", "agentChatToken"), "agent token"),
      model: text(field(data, "model"), "agent model"), grant: text(field(data, "credentials", "resumeGrant"), "grant"),
      status: "running", prompt: text(field(data, "prompt"), "prompt"),
    })
    res.writeHead(202).end(JSON.stringify({ state: "accepted", turn: { profile: "agent_chat" } }))
    return
  }
  const entries = turns.filter(turn => turn.session === session)
  if (session.startsWith("hs_ac_")) {
    assert.equal(req.method, "GET")
    assert.equal(kind, "turns")
    assert.equal(end, "status", "Den must never fetch an assignment transcript")
    assert.equal(url.searchParams.get("expectedOwner"), sessions.get(session)?.owner)
    statusReads++
    const turn = entries.find(turn => turn.id === messageId)
    if (!turn) { res.writeHead(404).end(JSON.stringify({ error: "unknown_turn" })); return }
    res.end(JSON.stringify({ messageId, profile: "agent_chat", status: turn.status }))
    return
  }
  if (kind === "saved-files") { res.end(JSON.stringify({ files: [] })); return }
  res.end(JSON.stringify({
    turns: entries.map(t => ({ messageId: t.id, status: t.status, error: null })), messages: [], finalAssistantText: "Private answer.",
  }))
})
const connector = await startFakeMcpServer({ tools: [
  { name: "read_clip", description: "Read a recording", annotations: { readOnlyHint: true }, text: "Ten seconds in row 3." },
  { name: "edit_clip", description: "Edit a recording", annotations: { readOnlyHint: false }, text: "Edited." },
] })
const mailCalls: string[] = []
const mail = await startFakeHttpServer((req, _raw, res) => {
  const path = new URL(req.url ?? "/", "http://mail").pathname
  mailCalls.push(`${req.method} ${path}`)
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "recording", messages: [] }))
})
const den = await bootDen({ env: {
  ...gatewayFixtureEnv, DEN_DEPLOYMENT: "cloud", DEN_OPENWORK_WEB_ENABLED: "true",
  DEN_GOOGLE_API_BASE_URL: mail.url,
  OPENWORK_CHAT_CELL_URL: cell.url, OPENWORK_CHAT_CELL_TOKEN: cellToken, OPENWORK_CHAT_DEN_TOKEN: cellCallback,
  OPENWORK_CHAT_MODEL_ID: "local-test", DEN_HEADLESS_RUNNER_URL: runner.url,
  DEN_HEADLESS_RUNNER_TOKEN: runnerToken, DEN_HEADLESS_RUNNER_CALLBACK_TOKEN: callback,
} })
after(async () => { await den.close(); await Promise.all([runner.close(), cell.close(), connector.close(), mail.close()]); restore() })
const ok = (call: Call, status = 200) => assert.equal(call.status, status, summary(call))
const countTools = () => connector.wire.filter(t => t.rpcMethod === "tools/call").length
function agent(token: string, tool?: string, args: object = {}, path = "/mcp/agent-chat") {
  return den.request(token, "POST", path, { headers: { accept: "application/json, text/event-stream" },
    body: { jsonrpc: "2.0", id: 1, method: tool ? "tools/call" : "tools/list", params: tool ? { name: tool, arguments: args } : {} } })
}
function result(response: Call) {
  ok(response)
  const line = response.text.split("\n").find(row => row.startsWith("data:"))
  return field(line ? JSON.parse(line.slice(5)) : response.body, "result")
}
const renew = (turn: Turn, fields: object = {}) => den.request(callback, "POST", "/v1/headless/resume-token", { orgId: null,
  body: { grant: turn.grant, sessionId: turn.session, messageId: turn.id, modelAccessRequired: true, model: turn.model, ...fields } })
const relay = (address: ExtensionChannelAgentAddress, op: "deliver" | "status" = "deliver") =>
  den.app.request("/v1/internal/cloud-chats/channel-agent", {
    method: "POST", headers: { authorization: `Bearer ${cellCallback}`, "content-type": "application/json", "x-openwork-chat-owner": ownerKey },
    body: JSON.stringify({ op, ...address }),
  })

async function fixture(label: string) {
  stopped = false
  full = false
  ready = true
  const { orgId, owner } = await den.createOrg(await den.signUp(label), `${label} team`)
  const member = den.as(owner, orgId)
  ownerKey = `${orgId}:${owner.userId}`
  const models = await grantGatewayModels(den, owner, orgId, [owner])
  for (const feature of ["personalAgents", "cloudChats", "openworkModules"]) ok(await den.setFeature(orgId, feature, true))
  ok(await den.asPlatformAdmin("PUT", `/v1/admin/organizations/${orgId}/openwork-web-access`, { enabled: true, reason: "Assignment test" }))
  ok(await member("POST", `/v1/members/${owner.memberId}/openwork-web`, { enabled: true }))
  const created = await member("POST", "/v1/personal-agents", { name, brief })
  ok(created, 201)
  const agentId = personalAgentDetailSchema.parse(created.body).agent.id
  const path = `/v1/personal-agents/${agentId}`
  const address = { id: "a".repeat(64), agentId, memberId: owner.memberId, messageId: `msg_${"b".repeat(32)}` }
  const session = "hs_ac_" + createHash("sha256").update(JSON.stringify([address.id, agentId])).digest("hex")
  return { orgId, owner, member, path, address, session, model: models["gpt-6-luna"] }
}

test("an assignment can use the recipient's granted reads, never its private approvals or chat", async () => {
  const { orgId, owner, member, path, address, session, model } = await fixture("Editor")
  const chat = `${path}/standing-chat`
  const connection = await member("POST", "/v1/mcp-connections", {
    name: "Recorder", url: `${connector.url}/mcp`, authType: "none", credentialMode: "shared", access: { orgWide: true, memberIds: [], teamIds: [] },
  })
  ok(connection)
  const id = text(field(connection.body, "id"), "connection")
  const read = { name: `mcp:${id}:read_clip`, body: {} }
  const write = { name: `mcp:${id}:edit_clip`, body: {} }
  const start = async (key: string) => {
    ok(await member("POST", chat, { clientMessageId: key, message: privateMessage }), 202)
    return turns.at(-1)!
  }
  const first = await start("private")
  const remembered = result(await agent(first.token, "agent_remember", { note }))
  assert.match(JSON.stringify(remembered), /Saved the note for future runs and chats/)
  const asked = result(await agent(first.token, "request_agent_connector_access", { connectionName: "Recorder", action: "read_clip" }))
  const requestId = text(field(asked, "structuredContent", "requestId"), "approval id")
  ok(await member("POST", `${path}/requests/${requestId}/decision`, { decision: "allow_once" }))
  first.status = "completed"
  const history = async () => personalAgentStandingChatSchema.parse((await member("GET", chat)).body).turns
  const original = await history()
  assert.equal(original[0]?.status, "succeeded")
  const receipt = await relay(address)
  assert.equal(receipt.status, 200)
  assert.deepEqual(await receipt.json(), { alreadyPresent: false })
  const turn = turns.at(-1)!
  assert.equal(turn.session, session)
  assert.notEqual(turn.session, first.session)
  assert.equal(turn.id, address.messageId)
  assert.equal(turn.model, model)
  const config = sessions.get(session)!
  assert.equal(config.owner, `agent-chat:${orgId}:${owner.memberId}`)
  assert.ok(config.instructions.includes(brief) && config.instructions.includes(note))
  assert.ok(!config.instructions.includes(privateMessage))
  assert.deepEqual([config.computer, config.desktop], [false, false])
  assert.equal(field(JSON.parse(turn.prompt), "incoming", "text"), question)
  assert.ok(!turn.prompt.includes(privateMessage) && !turn.prompt.includes(note))
  assert.deepEqual(await (await relay(address, "status")).json(), { status: "running" })
  const tools = field(result(await agent(turn.token)), "tools")
  assert.ok(Array.isArray(tools))
  assert.deepEqual(tools.map(entry => field(entry, "name")).sort(), ["execute_capability", "message_peer", "reply_to_peer", "search_capabilities"])
  for (const endpoint of ["/mcp", "/mcp/agent", `/mcp/agent/connections/${id}`]) {
    assert.equal((await agent(turn.token, "search_capabilities", { query: "recording" }, endpoint)).status, 403)
  }
  assert.equal(field(result(await agent(turn.token, "execute_capability", read)), "isError"), true)
  assert.equal(countTools(), 0)
  assert.deepEqual(await history(), original)
  const second = await start("person-continues")
  assert.equal(field(result(await agent(second.token, "execute_capability", read)), "isError"), false)
  assert.equal(field(result(await agent(second.token, "execute_capability", read)), "isError"), true)
  assert.equal(countTools(), 1)
  second.status = "completed"
  await history()
  ok(await member("PATCH", path, { toolPolicy: { connections: { [id]: "allow" }, tools: { [id]: { edit_clip: "allow" } } } }))
  const found = await agent(turn.token, "search_capabilities", { query: "recording" })
  assert.ok(found.text.includes("read_clip") && !found.text.includes("edit_clip"))
  assert.equal(field(result(await agent(turn.token, "execute_capability", read)), "isError"), false)
  assert.equal(field(result(await agent(turn.token, "execute_capability", write)), "isError"), true)
  assert.equal(field(result(await agent(turn.token, "execute_capability", { name: "updatePersonalAgent", path: { id: address.agentId }, body: { name: "Unknown" } })), "isError"), true)
  assert.equal(countTools(), 2)
  ok(await member("PATCH", path, { toolPolicy: { connections: { [id]: "block" } } }))
  assert.equal(field(result(await agent(turn.token, "execute_capability", read)), "isError"), true)
  assert.equal(countTools(), 2)
  assert.deepEqual((await history()).map(t => t.message), [privateMessage, privateMessage])
  assert.equal(field((await member("GET", `${path}/memory`)).body, "notes"), `- ${note}`)
})

test("a native read needs the agent's grant and a native draft never reaches the provider", async () => {
  const { orgId, owner, member, path, address } = await fixture("Mailbox")
  const { upsertConnectedAccount, upsertOrgOAuthClient } = await import("../../src/capability-sources/oauth-credentials.js")
  const key = {
    organizationId: normalizeDenTypeId("organization", orgId),
    orgMembershipId: normalizeDenTypeId("member", owner.memberId), providerId: "google-workspace",
  }
  await upsertOrgOAuthClient({ ...key, clientId: "fixture-mailbox", createdByOrgMembershipId: key.orgMembershipId })
  await upsertConnectedAccount({
    ...key, accessToken: "fixture-mail", tokenType: "Bearer", expiresAt: new Date(Date.now() + 3_600_000),
    scopes: ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.compose"],
  })
  assert.equal((await relay(address)).status, 200)
  const { token } = turns.at(-1)!
  const read = { name: "native:google-workspace:getCapabilitiesGoogleWorkspaceGmailThread", path: { threadId: "recording" } }
  const write = { name: "native:google-workspace:postCapabilitiesGoogleWorkspaceGmailDrafts",
    body: { to: "producer@example.test", subject: "Review", body: "Check the recording" } }
  const invoke = async (body: object) => result(await agent(token, "execute_capability", body))
  assert.equal(field(await invoke(read), "isError"), true)
  assert.deepEqual(mailCalls, [])
  ok(await member("PATCH", path, { toolPolicy: { connections: { "google-workspace": "allow" }, tools: {} } }))
  const listed = await agent(token, "search_capabilities", { query: "Gmail thread", limit: 20 })
  assert.ok(listed.text.includes(read.name) && !listed.text.includes(write.name))
  assert.equal(field(await invoke(read), "isError"), false)
  assert.equal(field(await invoke(write), "isError"), true)
  assert.deepEqual(mailCalls, ["GET /gmail/v1/users/me/threads/recording"])
})

test("recovery checks the exact grant and model before startup, and only a running turn can reply", async () => {
  const { address, member, path } = await fixture("Recovery")
  assert.equal((await relay(address)).status, 200)
  const turn = turns.at(-1)!
  const old = statusReads
  turn.status = "queued"
  const renewed = await renew(turn)
  assert.equal(renewed.status, 200)
  assert.equal(statusReads, old, "renewal must not call the starting runner")
  const fresh = text(field(renewed.body, "mcpToken"), "renewed agent token")
  assert.ok(fresh !== turn.token)
  assert.equal(typeof field(renewed.body, "modelAccess", "apiKey"), "string")
  assert.equal((await agent(fresh)).status, 403)
  const budget = `/v1/org/personal-agents/${address.agentId}/budget`
  ok(await member("PUT", budget, { monthlyBudgetMicros: 0 }))
  assert.equal((await renew(turn)).status, 403)
  turn.status = "running"
  assert.equal((await agent(fresh)).status, 403, "a newly binding budget must stop queued work before model setup")
  ok(await member("PUT", budget, { monthlyBudgetMicros: null }))
  for (const mismatch of [{ messageId: `${turn.id}.subtask` }, { sessionId: turn.session.replace("hs_ac_", "hs_wb_") }, { model: "other" }]) {
    assert.equal((await renew(turn, mismatch)).status, 403)
  }
  turn.status = "running"
  const response = { text: "Ten seconds, row 3.", requestId: "source" }
  const before = messages.length
  assert.equal(field(result(await agent(fresh, "message_peer", { ...response, to: source })), "isError"), true)
  assert.equal(messages.length, before)
  assert.ok((await agent(fresh, "reply_to_peer", response)).text.includes("delivered"))
  assert.deepEqual(messages.slice(before), [{ op: "agentSend", ...address, input: response }])
  assert.ok(scopes.some(body => field(body, "memberId") === address.memberId))
  turn.status = "completed"
  assert.equal((await agent(fresh)).status, 403)
  turn.status = "running"
  stopped = true
  assert.equal((await agent(fresh)).status, 403)
  assert.equal((await renew(turn)).status, 403)
  assert.equal((await relay(address)).status, 403)
  stopped = false
  ok(await member("POST", `/v1/org/personal-agents/${address.agentId}/pause`))
  assert.equal((await agent(fresh)).status, 403)
  assert.equal((await renew(turn)).status, 403)
  assert.equal((await relay(address)).status, 403)
  assert.deepEqual(await (await relay(address, "status")).json(), { status: "failed" })
  assert.deepEqual(personalAgentStandingChatSchema.parse((await member("GET", `${path}/standing-chat`)).body).turns, [])
})

test("delivery observes agent budget, computer policy, a full queue and a staged runner upgrade", async () => {
  const { address, member, path, session } = await fixture("Producer")
  const before = turns.length
  const budget = `/v1/org/personal-agents/${address.agentId}/budget`
  ok(await member("PUT", budget, { monthlyBudgetMicros: 0 }))
  assert.equal((await relay(address)).status, 409)
  assert.equal(sessions.has(session), false)
  ok(await member("PUT", budget, { monthlyBudgetMicros: null }))
  ok(await member("PATCH", path, { toolPolicy: { connections: { computer: "allow" }, tools: {} } }))
  ready = false
  assert.equal((await relay(address)).status, 503)
  ready = true
  full = true
  assert.equal((await relay(address)).status, 429)
  assert.equal(turns.length, before)
  full = false
  assert.equal((await relay(address)).status, 200)
  assert.equal(sessions.get(session)?.computer, true)
  assert.equal(sessions.get(session)?.desktop, true)
  const canCompute = async (token: string) => {
    const tools = field(result(await agent(token)), "tools")
    assert.ok(Array.isArray(tools))
    return field(tools.find(tool => field(tool, "name") === "search_capabilities"), "_meta", "openwork/channelComputer") === true
  }
  const original = turns.at(-1)!
  assert.equal(await canCompute(original.token), true)
  ok(await member("PUT", "/v1/org/personal-agent-policy", { toolPolicy: { connections: { computer: "block" }, tools: {} } }))
  assert.equal(await canCompute(original.token), false)
  assert.equal(await canCompute(text(field((await renew(original)).body, "mcpToken"), "renewed token")), false)
  const next = { ...address, id: "c".repeat(64), messageId: `msg_${"d".repeat(32)}` }
  assert.equal((await relay(next)).status, 200)
  assert.equal(turns.length, before + 2)
  const another = turns.at(-1)!
  assert.notEqual(another.session, session)
  assert.equal(sessions.get(another.session)?.computer, false)
  assert.equal(sessions.get(another.session)?.desktop, false)
  ok(await member("PUT", "/v1/org/personal-agent-policy", { toolPolicy: { connections: {}, tools: {} } }))
  assert.equal(await canCompute(another.token), false, "a queued turn cannot gain access from a later settings change")
  assert.equal(await canCompute(text(field((await renew(another)).body, "mcpToken"), "renewed token")), false)
  assert.equal(await canCompute(original.token), true)
})
