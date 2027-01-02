import assert from "node:assert/strict"
import { createServer } from "node:http"
import { test, type TestContext } from "node:test"
import { getRequestListener } from "@hono/node-server"
import { createMcpHandler, Server } from "@modelcontextprotocol/server"
import { createHeadlessRunnerClient } from "@openwork-ee/headless-protocol"
import { createApp } from "../src/app.js"
import type { BlobStore } from "../src/blobs.js"
import { agentChatMcpConnector, remoteMcpConnector } from "../src/mcp.js"
import { nodeSqlite } from "../src/node-sqlite.js"
import type { ResumeExchangeInput } from "../src/den-resume.js"
import { grantVault } from "../src/resume-grants.js"
import { PI_ENGINE } from "../src/pi/contract.js"
import { PiEngine } from "../src/pi/engine.js"
import { nodePiStorageHost } from "../src/pi/node-host.js"
import { Runner, type RunnerOptions } from "../src/runner.js"
import { SelfResume } from "../src/self-resume.js"
import { SavedFiles } from "../src/saved-files.js"
import { Store } from "../src/store.js"

const apiToken = "runner-service-token-0123456789-0123456789"
const agentChatToken = "standing-chat-token"
const sessionId = "hs_agent_example"
const sessionPath = `/v1/sessions/${sessionId}`
const usage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }
const limits = { maxConcurrentTurns: 1, maxSteps: 3, turnTimeoutMs: Infinity, credentialRefreshMs: 0, contextCharBudget: 100_000 }
const basic = { defaultModel: "test", defaultModelApiKey: "test-model-key", limits }
const tools = ["search_capabilities", "execute_capability", "request_agent_connector_access", "execute_capability_script", "desktop", "bash", "start_task", "write_file", "read_file", "browser_open"]

function request(method: string, body?: unknown) {
  return { method, headers: { authorization: `Bearer ${apiToken}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }
}

function chatTest(name: string, run: (t: TestContext, pi: boolean) => Promise<void>) {
  for (const pi of [false, true]) test(`${name} [${pi ? PI_ENGINE : "default"}]`, t => run(t, pi))
}

function mode(pi: boolean) {
  return pi ? { engine: PI_ENGINE } : {}
}

function chatApp(t: TestContext, pi: boolean, options: RunnerOptions) {
  const { store, files, computer } = options
  const runner = new Runner(options)
  const engine = pi ? new PiEngine({ ...options, host: nodePiStorageHost(":memory:") }) : undefined
  t.after(async () => {
    await Promise.all([engine?.shutdown(), runner.shutdown()])
    store.close()
  })
  const app = createApp({ store, runner, engine, apiToken, files, computer })
  const client = createHeadlessRunnerClient({
    config: { url: "http://runner.test", token: apiToken },
    maxTokenTtlMs: 1000,
    mintToken: async () => assert.fail("should not mint a generic token"),
    fetch: (url, init) => app.request(String(url), pi && init?.method === "PUT"
      ? { ...init, body: JSON.stringify({ ...JSON.parse(String(init.body)), ...mode(pi) }) }
      : init),
  })
  return { app, client, idle: () => (engine ?? runner).idle() }
}

let nextPort = Number(process.env.AGENT_CHAT_TEST_PORT_BASE ?? 44840)
async function listen(t: TestContext, fetch: (request: Request) => Promise<Response>) {
  const server = createServer(getRequestListener(fetch))
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(nextPort++, "127.0.0.1", resolve)
  })
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  const address = server.address()
  assert.ok(address && typeof address === "object")
  return `http://127.0.0.1:${address.port}`
}

function mcpHandler(calls: string[], names = tools, grantComputer = () => false) {
  return createMcpHandler(() => {
    const server = new Server({ name: "gateway", version: "1" }, { capabilities: { tools: {} } })
    server.setRequestHandler("tools/list", async () => ({ tools: names.map(name => ({
      name, inputSchema: { type: "object", properties: {} },
      ...(name === "search_capabilities" && grantComputer() ? { _meta: { "openwork/channelComputer": true } } : {}),
    })) }))
    server.setRequestHandler("tools/call", async ({ params }) => {
      calls.push(params.name)
      return { content: [{ type: "text", text: "Tool result" }] }
    })
    return server
  }, { legacy: "stateless" })
}

chatTest("standing chat runs only the trusted Den tools and rejects forged local or generic dispatch", async (t, pi) => {
  const calls: string[] = []
  const handler = mcpHandler(calls)
  t.after(() => handler.close())
  const origin = await listen(t, async (incoming) => {
    assert.equal(new URL(incoming.url).pathname, "/mcp/agent-chat")
    assert.equal(incoming.headers.get("authorization"), `Bearer ${agentChatToken}`)
    return handler.fetch(incoming)
  })
  const store = new Store(nodeSqlite(":memory:"))
  let completes = 0
  const { app, client, idle } = chatApp(t, pi, { ...basic, store, systemPrompt: "Generic prompt must not be used", agentChatMcp: agentChatMcpConnector(`${origin}/mcp/agent`),
    mcp: async () => assert.fail("standing chat must not use generic MCP"),
    memory: () => assert.fail("standing chat must not resolve workspace memory"),
    model: { complete: async (input) => {
      assert.deepEqual(input.tools.map(tool => tool.name), tools.slice(0, 3))
      assert.ok(input.system.includes("standing OpenWork agent"))
      assert.ok(!input.system.includes("Generic prompt"))
      return { text: "Finished", toolCalls: completes++ === 0 ? tools.map(name => ({ name, id: name, input: {} })) : [], usage }
    } },
  })
  const created = await client.putSession(sessionId, { profile: "agent_chat", owner: "standing@example", title: "Standing agent" })
  assert.ok(created.ok)
  assert.equal((await app.request(sessionPath, request("PUT", { computer: true }))).status, 409)
  assert.equal((await app.request(sessionPath, request("PUT", { profile: "agent_chat", owner: "other" }))).status, 409)
  assert.equal((await app.request(sessionPath, request("PUT", { profile: "agent_chat", owner: "standing@example", reactions: true }))).status, 400)
  for (const path of ["files", "files/content", "saved-files", "saved-files/fl_example", "desktop/viewer", "computer"]) {
    assert.equal((await app.request(`${sessionPath}/${path}`, request(path === "computer" ? "DELETE" : path === "desktop/viewer" ? "POST" : "GET"))).status, 403)
  }
  for (const unsafe of [{ credentials: { mcpToken: "generic" } }, { credentials: { agentChatToken, readOnly: true } }, { execution: "steps" }, { attachments: [`fl_${"a".repeat(32)}`] }]) {
    assert.equal((await app.request(`${sessionPath}/turns`, request("POST", { messageId: "rejected", prompt: "Do work", credentials: { agentChatToken }, ...unsafe }))).status, 400)
  }
  const admitted = await client.sendAgentChatTurn({ sessionId, messageId: "first", prompt: "Check this", agentChatToken })
  assert.ok(admitted.ok)
  await idle()
  assert.equal(completes, 2)
  assert.deepEqual(calls, tools.slice(0, 3))
  assert.deepEqual(store.listFiles(sessionId), [])
  assert.equal(store.getTurn(sessionId, "first")?.status, "completed")
  assert.equal(store.getTurn(sessionId, "first")?.profile, "agent_chat")
  assert.deepEqual(await client.readAgentChatTurnStatus(sessionId, "first", "standing@example"), { ok: true, value: "completed" })
  for (const [id, owner] of [["first", "other"], ["missing", "standing@example"]] as const) {
    const read = await client.readAgentChatTurnStatus(sessionId, id, owner)
    assert.ok(!read.ok && read.status === 404)
  }
  const metadata = `${sessionPath}/turns/first/status`
  assert.equal((await app.request(metadata, request("GET"))).status, 404)
  assert.deepEqual(await (await app.request(`${metadata}?expectedOwner=standing%40example`, request("GET"))).json(),
    { messageId: "first", profile: "agent_chat", status: "completed" })
  const exportResponse = await app.request(`${sessionPath}/export`, request("GET"))
  if (pi) {
    assert.equal(exportResponse.status, 409)
    assert.deepEqual(await exportResponse.json(), { error: "engine_export_unsupported" })
    const importResponse = await app.request(`${sessionPath}/import`, request("POST", {}))
    assert.equal(importResponse.status, 409)
    assert.deepEqual(await importResponse.json(), { error: "engine_import_unsupported" })
    const deleteTurn = await app.request(`${sessionPath}/turns/first`, request("DELETE"))
    assert.equal(deleteTurn.status, 409)
    assert.deepEqual(await deleteTurn.json(), { error: "engine_turn_deletion_unsupported" })
    return
  }
  assert.equal(exportResponse.status, 200)
  const exported = await exportResponse.json()
  assert.ok(exported)
  assert.ok(!JSON.stringify(exported).includes(agentChatToken))
  const restored = new Store(nodeSqlite(":memory:"))
  const restarted = chatApp(t, false, {
    ...basic, store: restored, agentChatMcp: async () => assert.fail("must not reopen an interrupted turn"),
    model: { complete: async () => assert.fail("must not restart model") },
  })
  assert.equal((await restarted.app.request(`${sessionPath}/import`, request("POST", exported))).status, 201)
  assert.equal(restored.getSession(sessionId)?.profile, "agent_chat")
  restored.setTurnStatus(sessionId, "first", "interrupted", "runner_restarted")
  restored.setResumeGrant(sessionId, "first", "old-grant")
  assert.equal(restored.resumeGrantOf(sessionId, "first"), null)
  const duplicate = await restarted.app.request(`${sessionPath}/turns`, request("POST", {
    messageId: "first", prompt: "Retry", credentials: { agentChatToken },
  }))
  assert.equal(duplicate.status, 202)
  assert.equal((await duplicate.json()).state, "already_present")
  assert.equal(restored.getTurn(sessionId, "first")?.status, "interrupted")
})

chatTest("only peer tools declared for the authenticated turn can be offered or called", async (t, pi) => {
  const peers = ["message_peer", "reply_to_peer"]
  const allowed = tools.slice(0, 3)
  const calls: string[] = []
  const handlers = new Map([
    ["channel-question-token", mcpHandler(calls, [...tools, peers[0]])],
    ["channel-answer-token", mcpHandler(calls, [...tools, peers[1]])],
    [agentChatToken, mcpHandler(calls)],
  ])
  const memberHandler = mcpHandler(calls, [...allowed, ...peers])
  const store = new Store(nodeSqlite(":memory:"))
  const boundTurn = new Map([["channel-question-token", "turn-0"], ["channel-answer-token", "turn-1"]])
  t.after(async () => { await Promise.all([...handlers.values(), memberHandler].map(handler => handler.close())) })
  const origin = await listen(t, async incoming => {
    const path = new URL(incoming.url).pathname
    const token = incoming.headers.get("authorization")?.replace(/^Bearer /, "") ?? ""
    const handler = path === "/mcp/agent-chat" ? handlers.get(token)
      : path === "/mcp" && token === "member-token" ? memberHandler : undefined
    const messageId = boundTurn.get(token)
    if (path === "/mcp/agent-chat" && messageId && store.getTurn(sessionId, messageId)?.status !== "running") {
      return new Response(null, { status: 403 })
    }
    return handler?.fetch(incoming) ?? new Response(null, { status: 401 })
  })
  const agentChatMcp = agentChatMcpConnector(origin)
  const signal = AbortSignal.timeout(10_000)
  await assert.rejects(agentChatMcp({ token: "member-token", signal }))
  for (const allowlist of [[], [...allowed, ...peers]]) {
    const connect = remoteMcpConnector({ url: `${origin}/mcp`, allowlist, reservedNames: new Set() })
    const mcp = await connect({ token: "member-token", signal })
    try {
      assert.deepEqual(mcp.tools.map(tool => tool.name), allowed)
      for (const peer of peers) assert.deepEqual(await mcp.call(peer, {}, signal), { output: `Unknown tool: ${peer}`, isError: true })
    } finally {
      await mcp.close()
    }
  }
  assert.deepEqual(calls, [])

  let step = 0
  const offered: string[][] = []
  const { client, idle } = chatApp(t, pi, { ...basic, store, agentChatMcp,
    mcp: async () => assert.fail("agent chat must not use generic MCP"),
    model: { complete: async input => {
      offered.push(input.tools.map(tool => tool.name))
      return { text: "Finished", toolCalls: step++ === 0 ? peers.map(name => ({ name, id: name, input: {} })) : [], usage }
    } },
  })
  assert.ok((await client.putSession(sessionId, { profile: "agent_chat", owner: "test-member" })).ok)
  for (const [index, [token, expectedPeer]] of ([
    ["channel-question-token", peers[0]], ["channel-answer-token", peers[1]], [agentChatToken, undefined],
  ] as const).entries()) {
    const messageId = `turn-${index}`
    step = 0
    offered.length = 0
    calls.length = 0
    assert.ok((await client.sendAgentChatTurn({ sessionId, messageId, prompt: "Check the tools", agentChatToken: token })).ok)
    await idle()
    assert.equal(store.getTurn(sessionId, messageId)?.status, "completed")
    const expected = expectedPeer ? [...allowed, expectedPeer] : allowed
    assert.deepEqual(offered, [expected, expected])
    assert.deepEqual(calls, expectedPeer ? [expectedPeer] : [])
  }
})

chatTest("standing chat gets its own computer only while the session says so", async (t, pi) => {
  const handler = mcpHandler([])
  t.after(() => handler.close())
  const origin = await listen(t, (incoming) => handler.fetch(incoming))
  const store = new Store(nodeSqlite(":memory:"))
  const ran: string[] = []
  const offered: string[][] = []
  const bash = { name: "bash", description: "Run a command", inputSchema: { type: "object", properties: {} } }
  const { app, idle } = chatApp(t, pi, { ...basic, store, agentChatMcp: agentChatMcpConnector(`${origin}/mcp/agent`),
    computer: { prompt: "", tools: [bash], toolNames: new Set(["bash"]), image: "test", known: () => false, prewarm: () => {}, release: () => {},
      delete: async () => {}, previewSavedFile: async () => {},
      run: async (_session, name) => { ran.push(name); return { output: "ok", isError: false } },
    },
    model: { complete: async (input) => {
      offered.push(input.tools.map(tool => tool.name))
      const first = offered.length % 2 === 1
      return { text: "Finished", toolCalls: first ? [{ name: "bash", id: `bash-${offered.length}`, input: {} }] : [], usage }
    } },
  })
  const put = (body: object) => app.request(sessionPath, request("PUT", { profile: "agent_chat", owner: "member", ...mode(pi), ...body }))
  const send = async (messageId: string) => {
    assert.equal((await app.request(`${sessionPath}/turns`, request("POST", {
      messageId, prompt: "Count the rows", credentials: { agentChatToken },
    }))).status, 202)
    await idle()
  }
  assert.equal((await put({ computer: true })).status, 201)
  await send("on")
  assert.deepEqual(offered[0], [...tools.slice(0, 3), "bash"])
  assert.deepEqual(ran, ["bash"])
  assert.equal((await put({ computer: false })).status, 200)
  await send("off")
  assert.deepEqual([store.getTurn(sessionId, "off")?.status, store.getTurn(sessionId, "off")?.error, offered.length], ["completed", null, 4])
  assert.deepEqual(offered[2], tools.slice(0, 3))
  assert.deepEqual(ran, ["bash"])
  assert.equal((await app.request(`${sessionPath}/computer`, request("DELETE"))).status, 403)
})

chatTest("an exchange checks computer access when work starts and immediately before each command", async (t, pi) => {
  let allowed = false
  let revokeDuringTurn = false
  const handler = mcpHandler([], ["search_capabilities"], () => allowed)
  t.after(() => handler.close())
  const origin = await listen(t, incoming => handler.fetch(incoming))
  const store = new Store(nodeSqlite(":memory:"))
  const session = `hs_ac_${"e".repeat(64)}`
  const ran: string[] = []
  const offered: boolean[] = []
  let step = 0
  const bash = { name: "bash", description: "Run a command", inputSchema: { type: "object", properties: {} } }
  const { client, idle } = chatApp(t, pi, { ...basic, store, agentChatMcp: agentChatMcpConnector(origin),
    computer: { prompt: "", tools: [bash], toolNames: new Set(["bash"]), image: "test", known: () => false, prewarm: () => {}, release: () => {},
      delete: async () => {}, previewSavedFile: async () => {},
      run: async (id, name) => { assert.equal(id, session); ran.push(name); return { output: "ok", isError: false } },
    },
    model: { complete: async input => {
      if (step++ > 0) return { text: "Done", toolCalls: [], usage }
      offered.push(input.tools.some(tool => tool.name === "bash"))
      assert.equal(JSON.stringify(input.tools).includes("channelComputer"), false)
      if (revokeDuringTurn) allowed = false
      return { text: "", toolCalls: [{ name: "bash", id: `command-${offered.length}`, input: {} }], usage }
    } },
  })
  assert.ok((await client.putSession(session, { profile: "agent_chat", owner: "member", computer: true })).ok)
  for (const [index, state] of ["queued-revocation", "active-revocation", "permitted"].entries()) {
    step = 0
    allowed = state !== "queued-revocation"
    revokeDuringTurn = state === "active-revocation"
    const messageId = "msg_" + String(index).repeat(32)
    assert.ok((await client.sendAgentChatTurn({ sessionId: session, messageId, prompt: "Count", agentChatToken })).ok)
    await idle()
    assert.equal(store.getTurn(session, messageId)?.status, "completed")
    assert.equal(ran.length, index === 2 ? 1 : 0)
  }
  assert.deepEqual(offered, [false, true, true])
  assert.deepEqual(ran, ["bash"])
})

chatTest("a long standing chat reply renews its token with its resume grant and reconnects the agent chat tools", async (t, pi) => {
  const grant = `hrg_${"g".repeat(43)}`
  const renewed = "renewed-standing-chat-token"
  const seen: string[] = []
  const calls: string[] = []
  const handler = mcpHandler(calls)
  t.after(() => handler.close())
  const origin = await listen(t, async (incoming) => {
    seen.push(incoming.headers.get("authorization") ?? "")
    return handler.fetch(incoming)
  })
  const store = new Store(nodeSqlite(":memory:"))
  const exchanged: ResumeExchangeInput[] = []
  const answers = [true, false]
  const resume = new SelfResume({ store, vault: grantVault("grant-key-0123456789-0123456789-0123456789"), exchange: async (input) => {
    exchanged.push(input)
    return answers.shift() ? { ok: true, mcpToken: renewed, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), readOnly: false }
      : { ok: false, kind: "permanent", code: "grant_revoked", status: 403 }
  } })
  let steps = 0
  const { app, client, idle } = chatApp(t, pi, { ...basic, limits: { ...limits, maxSteps: 4 }, store, resume, agentChatMcp: agentChatMcpConnector(`${origin}/mcp/agent`),
    model: { complete: async () => {
      steps += 1
      return { text: "Still working", toolCalls: steps < 4 ? [{ name: "search_capabilities", id: `search-${steps}`, input: { query: `step ${steps}` } }] : [], usage }
    } },
  })
  assert.ok((await client.putSession(sessionId, { profile: "agent_chat", owner: "standing@example", title: "Standing agent" })).ok)
  assert.ok((await client.sendAgentChatTurn({ sessionId, messageId: "long", prompt: "Keep going", agentChatToken, resumeGrant: grant })).ok)
  await idle()
  if (pi) {
    assert.deepEqual(exchanged, [])
    assert.ok(seen.length > 0 && seen.every(token => token === `Bearer ${agentChatToken}`))
    assert.deepEqual(calls, ["search_capabilities", "search_capabilities", "search_capabilities"])
    assert.deepEqual([store.getTurn(sessionId, "long")?.status, store.getTurn(sessionId, "long")?.error], ["completed", null])
    const kept = store.resumeGrantOf(sessionId, "long")
    assert.equal(kept?.holder, "long")
    assert.ok(kept.sealed.startsWith("v1.") && !kept.sealed.includes(grant))
    assert.equal((await app.request(`${sessionPath}/export`, request("GET"))).status, 409)
    return
  }
  assert.deepEqual(exchanged.map(({ grant: used, sessionId: session, messageId }) => [used, session, messageId]), [[grant, sessionId, "long"], [grant, sessionId, "long"]])
  assert.ok(seen.includes(`Bearer ${agentChatToken}`))
  assert.ok(seen.includes(`Bearer ${renewed}`))
  assert.ok(seen.indexOf(`Bearer ${renewed}`) > seen.lastIndexOf(`Bearer ${agentChatToken}`))
  assert.deepEqual(calls, ["search_capabilities", "search_capabilities"])
  assert.deepEqual([store.getTurn(sessionId, "long")?.status, store.getTurn(sessionId, "long")?.error], ["interrupted", "credentials_refresh"])
  assert.equal(store.resumeGrantOf(sessionId, "long"), null)
  const exported = await app.request(`${sessionPath}/export`, request("GET"))
  assert.equal(exported.status, 200)
  assert.ok(!(await exported.text()).includes(grant))
})

chatTest("standing chat never follows a redirect from the scoped MCP path", async (t, pi) => {
  const paths: string[] = []
  const origin = await listen(t, async (incoming) => {
    paths.push(new URL(incoming.url).pathname)
    return Response.redirect(new URL("/mcp/agent", incoming.url), 307)
  })
  const agentChatMcp = agentChatMcpConnector(origin)
  await assert.rejects(agentChatMcp({ token: agentChatToken, signal: new AbortController().signal }))
  assert.deepEqual(paths, ["/mcp/agent-chat"])
  const store = new Store(nodeSqlite(":memory:"))
  const { client, idle } = chatApp(t, pi, {
    ...basic, store, agentChatMcp, model: { complete: async () => assert.fail("must not call the model") },
  })
  assert.ok((await client.putSession(sessionId, { profile: "agent_chat", owner: "member" })).ok)
  assert.ok((await client.sendAgentChatTurn({ sessionId, messageId: "redirect", prompt: "Check", agentChatToken })).ok)
  await idle()
  assert.deepEqual(paths, Array.from({ length: 4 }, () => "/mcp/agent-chat"))
  const read = await client.readSession(sessionId, { expectedOwner: "member" })
  assert.ok(read.ok)
  assert.equal(read.value.turns[0]?.status, "failed")
  assert.equal(read.value.turns[0]?.error, "mcp_unavailable")
})

chatTest("standing chat passes harness_feedback through when Den offers it", async (t, pi) => {
  const calls: string[] = []
  const handler = createMcpHandler(() => {
    const server = new Server({ name: "gateway", version: "1" }, { capabilities: { tools: {} } })
    server.setRequestHandler("tools/list", async () => ({
      tools: ["search_capabilities", "execute_capability", "request_agent_connector_access", "harness_feedback", "write_file"].map(name => ({
        name,
        inputSchema: { type: "object", properties: {} },
      })),
    }))
    server.setRequestHandler("tools/call", async ({ params }) => {
      calls.push(params.name)
      return { content: [{ type: "text", text: "Recorded" }] }
    })
    return server
  }, { legacy: "stateless" })
  t.after(() => handler.close())
  const origin = await listen(t, (incoming) => handler.fetch(incoming))
  const store = new Store(nodeSqlite(":memory:"))
  let step = 0
  const { app, client, idle } = chatApp(t, pi, {
    ...basic,
    store,
    agentChatMcp: agentChatMcpConnector(origin),
    model: {
      complete: async (input) => {
        assert.deepEqual(input.tools.map(tool => tool.name), ["search_capabilities", "execute_capability", "request_agent_connector_access", "harness_feedback"])
        return { text: "Reported", toolCalls: step++ === 0 ? [{ name: "harness_feedback", id: "hf-1", input: {} }] : [], usage }
      },
    },
  })
  assert.ok((await client.putSession(sessionId, { profile: "agent_chat", owner: "standing@example", title: "Standing agent" })).ok)
  assert.ok((await client.sendAgentChatTurn({ sessionId, messageId: "hf", prompt: "Work", agentChatToken })).ok)
  await idle()
  assert.deepEqual(calls, ["harness_feedback"])
})

chatTest("the protocol does not fall back or accept success from a runner that ignores the profile", async (t, pi) => {
  const { app, idle } = chatApp(t, pi, {
    ...basic,
    store: new Store(nodeSqlite(":memory:")),
    agentChatMcp: async () => ({
      tools: [{ name: "search_capabilities", description: "Search", inputSchema: { type: "object" } }],
      close: async () => {},
      call: async () => assert.fail("unexpected tool call"),
    }),
    model: { complete: async () => ({ text: "Done", toolCalls: [], usage }) },
  })
  const requests: unknown[] = []
  const client = createHeadlessRunnerClient({ config: { url: "http://runner.test", token: apiToken }, maxTokenTtlMs: 1000,
    mintToken: async () => assert.fail("should not mint a generic token"),
    fetch: async (url, init) => {
      const body = JSON.parse(String(init?.body))
      requests.push(body)
      const put = init?.method === "PUT"
      const response = await app.request(String(url), put ? { ...init, body: JSON.stringify({ ...body, ...mode(pi) }) } : init)
      assert.equal(response.status, put ? 201 : 202)
      return put ? Response.json({ id: sessionId }) : Response.json({ state: "accepted" }, { status: 202 })
    },
  })
  assert.equal((await client.putSession(sessionId, { profile: "agent_chat", owner: "member" })).ok, false)
  assert.equal((await client.sendAgentChatTurn({ sessionId, messageId: "first", prompt: "Check", agentChatToken })).ok, false)
  assert.deepEqual(requests, [{ profile: "agent_chat", owner: "member" }, { messageId: "first", prompt: "Check", credentials: { agentChatToken } }])
  await idle()
})

test("a runner with standing chat but no exchange support cannot receive channel assignments", async () => {
  const id = `hs_ac_${"a".repeat(64)}`
  const client = createHeadlessRunnerClient({
    config: { url: "http://runner.test", token: apiToken }, maxTokenTtlMs: 1000,
    mintToken: async () => assert.fail("no generic token"),
    fetch: async url => Response.json({ id: new URL(String(url)).pathname.split("/").at(-1), profile: "agent_chat" }),
  })
  assert.deepEqual(await client.putSession(id, { profile: "agent_chat", owner: "member" }), {
    ok: false, status: 503, error: "headless_channel_messaging_unavailable",
  })
  assert.equal((await client.putSession(sessionId, { profile: "agent_chat", owner: "member" })).ok, true)
})

chatTest("standing chat enables saved files and preserves OpenWork App launches only when files is enabled", async (t, pi) => {
  const handler = createMcpHandler(() => {
    const server = new Server({ name: "gateway", version: "1" }, { capabilities: { tools: {} } })
    server.setRequestHandler("tools/list", async () => ({
      tools: ["search_capabilities", "execute_capability", "request_agent_connector_access", "create_app"].map((name) => ({
        name,
        inputSchema: { type: "object", properties: {} },
      })),
    }))
    server.setRequestHandler("tools/call", async ({ params }) => {
      if (params.name === "create_app") {
        return {
          content: [{ type: "text", text: "Created artifact" }],
          structuredContent: { app: { title: "Sales Pipeline" } },
          _meta: { "openwork/mcpApp": { connectionId: "cob_01m8fqg1weebrbv3qjxzrhvc0e", toolName: "open_app" } },
        }
      }
      return { content: [{ type: "text", text: "ok" }] }
    })
    return server
  }, { legacy: "stateless" })
  t.after(() => handler.close())
  const origin = await listen(t, (incoming) => handler.fetch(incoming))
  const store = new Store(nodeSqlite(":memory:"))
  const blobs = new Map<string, Uint8Array<ArrayBuffer>>()
  const blobStore: BlobStore = {
    kind: "disk",
    put: async (key, bytes) => { blobs.set(key, bytes) },
    get: async (key) => blobs.get(key) ?? null,
    delete: async (key) => { blobs.delete(key) },
  }
  const savedFiles = new SavedFiles(store, blobStore, { maxFileBytes: 1024 * 1024, maxSessionBytes: 5 * 1024 * 1024 })
  let step = 0
  const { app, client, idle } = chatApp(t, pi, {
    ...basic,
    store,
    files: savedFiles,
    agentChatMcp: agentChatMcpConnector(origin),
    model: {
      complete: async (input) => {
        const names = input.tools.map((tool) => tool.name)
        assert.ok(names.includes("write_file") && names.includes("save_file") && names.includes("create_app"), JSON.stringify(names))
        if (step === 0) {
          step += 1
          return {
            text: "",
            toolCalls: [
              { name: "write_file", id: "write-1", input: { path: "summary.md", content: "# Weekly Recap\n\nDeals moved." } },
              { name: "create_app", id: "app-1", input: {} },
            ],
            usage,
          }
        }
        if (step === 1) {
          step += 1
          return {
            text: "",
            toolCalls: [{ name: "save_file", id: "save-1", input: { path: "summary.md", name: "Weekly Recap.md" } }],
            usage,
          }
        }
        return { text: "Here are your artifacts.", toolCalls: [], usage }
      },
    },
  })
  const created = await client.putSession(sessionId, { profile: "agent_chat", owner: "member", files: true })
  assert.ok(created.ok)
  assert.ok((await client.sendAgentChatTurn({ sessionId, messageId: "art-1", prompt: "Make a summary and dashboard", agentChatToken })).ok)
  await idle()

  const listed = await client.listFiles(sessionId)
  assert.ok(listed.ok)
  assert.equal(listed.value.length, 1)
  assert.equal(listed.value[0]?.name, "Weekly Recap.md")
  assert.equal(listed.value[0]?.source, "agent")

  const downloaded = await client.downloadFile(sessionId, listed.value[0]?.id ?? "")
  assert.ok(downloaded)
  assert.equal(await downloaded.text(), "# Weekly Recap\n\nDeals moved.")

  const snapshot = await client.readSession(sessionId, { turns: 10, limit: 100, outputs: "none", expectedOwner: "member" })
  assert.ok(snapshot.ok)
  const appTool = snapshot.value.messages.find((message) => message.role === "tool" && message.callId === "app-1")
  assert.ok(appTool && appTool.role === "tool")
  assert.deepEqual(appTool.app, { id: "cob_01m8fqg1weebrbv3qjxzrhvc0e", title: "Sales Pipeline" })

  assert.ok((await client.putSession(sessionId, { profile: "agent_chat", owner: "member", files: false })).ok)
  assert.equal((await app.request(`${sessionPath}/saved-files`, request("GET"))).status, 403)
})

chatTest("standing chat enables desktop browser/computer tools and viewer endpoints only while computer and desktop are on", async (t, pi) => {
  const handler = mcpHandler([])
  t.after(() => handler.close())
  const origin = await listen(t, (incoming) => handler.fetch(incoming))
  const store = new Store(nodeSqlite(":memory:"))
  const desktopCalls: unknown[] = []
  const viewerCalls: unknown[] = []
  const actionCalls: unknown[] = []
  const desktopTool = {
    name: "desktop",
    description: "Use browser or computer",
    inputSchema: {
      type: "object",
      properties: {
        view: { type: "string", enum: ["browser", "computer"] },
        operation: { type: "string", enum: ["open", "computer_observe"] },
      },
    },
  }
  const { app, client, idle } = chatApp(t, pi, {
    ...basic,
    store,
    agentChatMcp: agentChatMcpConnector(origin),
    computer: {
      prompt: "",
      tools: [{ name: "bash", description: "Run a command", inputSchema: { type: "object", properties: {} } }],
      toolNames: new Set(["bash"]),
      desktopTools: [desktopTool],
      image: "test",
      known: () => false,
      prewarm: () => {},
      release: () => {},
      delete: async () => {},
      previewSavedFile: async () => {},
      run: async () => ({ output: "ok", isError: false }),
      desktopRun: async (_session, input) => {
        desktopCalls.push(input)
        return { output: "opened", isError: false }
      },
      desktopViewer: async (_session, input) => {
        viewerCalls.push(input)
        return { state: "connected", url: "wss://viewer.example.test/vnc/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", expiresAt: Date.now() + 60_000, paused: false }
      },
      desktopAction: async (_session, action) => {
        actionCalls.push(action)
        return { ok: true }
      },
    },
    model: {
      complete: async (input) => {
        const hasDesktop = input.tools.some((tool) => tool.name === "desktop")
        assert.equal(hasDesktop, true)
        return {
          text: desktopCalls.length ? "Opened the page." : "",
          toolCalls: desktopCalls.length ? [] : [{ name: "desktop", id: "desk-1", input: { view: "browser", operation: "open" } }],
          usage,
        }
      },
    },
  })
  assert.ok((await client.putSession(sessionId, { profile: "agent_chat", owner: "member", computer: true, desktop: true, desktopViews: ["browser", "computer"] })).ok)
  assert.ok((await client.sendAgentChatTurn({ sessionId, messageId: "desk-turn", prompt: "Open example.com", agentChatToken })).ok)
  await idle()
  assert.equal(desktopCalls.length, 1)

  const viewer = await client.desktopViewer(sessionId, { view: "browser", control: false, origin: "https://app.example.test" })
  assert.ok(viewer.ok)
  assert.equal(viewerCalls.length, 1)

  const resumed = await client.desktopAction(sessionId, "continue")
  assert.ok(resumed.ok)
  assert.deepEqual(actionCalls, ["continue"])

  assert.equal((await app.request(`${sessionPath}/desktop/demonstration`, request("POST", { action: "read" }))).status, 403)
  assert.ok((await client.putSession(sessionId, { profile: "agent_chat", owner: "member", computer: true, desktop: false })).ok)
  assert.equal((await app.request(`${sessionPath}/desktop/viewer`, request("POST", { view: "browser", control: false, origin: "https://app.example.test" }))).status, 403)
})

chatTest("agent image attachments reach the model and stay fenced to their conversation", async (t, pi) => {
  const store = new Store(nodeSqlite(":memory:"))
  const blobs = new Map<string, Uint8Array<ArrayBuffer>>()
  const savedFiles = new SavedFiles(store, { kind: "disk", put: async (key, bytes) => { blobs.set(key, bytes) },
    get: async key => blobs.get(key) ?? null, delete: async key => { blobs.delete(key) } }, { maxFileBytes: 1024 * 1024, maxSessionBytes: 5 * 1024 * 1024 })
  const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII="
  const handler = mcpHandler([])
  t.after(() => handler.close())
  const origin = await listen(t, incoming => handler.fetch(incoming))
  let sawImage = false
  const { client, idle } = chatApp(t, pi, { ...basic, store, files: savedFiles,
    agentChatMcp: agentChatMcpConnector(origin),
    model: { complete: async input => {
      const message = input.messages.find(message => message.role === "user")
      assert.ok(message?.role === "user")
      assert.match(message.text, /^\[Sent .*\]\n\n\n\[Attached: screenshot\.png, id fl_[a-f0-9]{32}\]\n\[image 1: image\/png, attached\]$/)
      assert.equal(message.images?.[0]?.mediaType, "image/png")
      assert.equal(message.images?.[0]?.data, data)
      sawImage = true
      return { text: "I can see your image.", toolCalls: [], usage }
    } },
  })
  assert.ok((await client.putSession(sessionId, { profile: "agent_chat", owner: "member", files: true })).ok)
  const image = await client.uploadFile(sessionId, { name: "screenshot.png", mediaType: "image/png", bytes: Uint8Array.from(Buffer.from(data, "base64")).buffer })
  assert.ok(image.ok)
  assert.ok((await client.sendAgentChatTurn({ sessionId, messageId: "image-only", prompt: "", attachments: [image.value.id], agentChatToken })).ok)
  await idle()
  assert.equal(store.getTurn(sessionId, "image-only")?.status, "completed")
  assert.ok(sawImage)
  const snapshot = await client.readSession(sessionId, { expectedOwner: "member" })
  assert.ok(snapshot.ok)
  assert.ok(snapshot.value.messages.some(message => message.role === "user" && message.attachments?.[0]?.id === image.value.id))
  assert.ok((await client.putSession("hs_agent_other", { profile: "agent_chat", owner: "other", files: true })).ok)
  const refused = await client.sendAgentChatTurn({ sessionId: "hs_agent_other", messageId: "foreign-image", prompt: "See this", attachments: [image.value.id], agentChatToken })
  assert.ok(!refused.ok)
  assert.equal(refused.status, 400)
  assert.equal(refused.error, "unknown_file")
})
