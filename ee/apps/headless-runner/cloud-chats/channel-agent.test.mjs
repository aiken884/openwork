import assert from "node:assert/strict"
import { once } from "node:events"
import test from "node:test"
import { channelAgent } from "./channel-agent.mjs"
import { relayOrigin } from "./den-callback.mjs"
import { callbackRelay } from "./fleet/relay.mjs"

const org = `org_${"o".repeat(26)}`
const owner = `${org}:usr_${"u".repeat(26)}`
const token = "a".repeat(64)
const direct = { OPENWORK_CHAT_DEN_URL: "http://127.0.0.1:10000", OPENWORK_CHAT_DEN_TOKEN: token }
const hosted = { OPENWORK_CHAT_DEN_URL: relayOrigin, OPENWORK_CHAT_CELL_DIGEST: "digest" }
const path = "/v1/internal/cloud-chats/channel-agent"
const deliver = { op: "deliver", id: "a".repeat(64), agentId: `pga_0${"a".repeat(25)}`,
  memberId: `mem_0${"a".repeat(25)}`, messageId: `msg_${"b".repeat(32)}` }
const status = { ...deliver, op: "status" }

test("channel agent sends only its bound address and authenticates direct and relay calls", async () => {
  for (const [env, auth] of [[direct, { authorization: `Bearer ${token}` }], [hosted, { "x-openwork-chat-relay": "1" }]]) {
    const result = await channelAgent(env, owner, { ...deliver, text: "not on this wire" }, async (url, init) => {
      assert.equal(url, `${env.OPENWORK_CHAT_DEN_URL}${path}`)
      assert.equal(init.method, "POST")
      assert.equal(init.redirect, "manual")
      assert.ok(init.signal instanceof AbortSignal)
      assert.deepEqual(init.headers, { ...auth, "x-openwork-chat-owner": owner, "content-type": "application/json", accept: "application/json" })
      assert.deepEqual(JSON.parse(init.body), deliver)
      return Response.json({ alreadyPresent: false })
    })
    assert.deepEqual(result, { alreadyPresent: false })
  }
  for (const value of [null, "queued", "running", "completed", "failed", "cancelled"]) {
    assert.deepEqual(await channelAgent(direct, owner, status, async () => Response.json({ status: value })), { status: value })
  }
})

test("channel agent fails closed before fetch on invalid owner, origin, credentials, or operation", async () => {
  let calls = 0
  const fetcher = async () => { calls++; return Response.json({ alreadyPresent: true }) }
  for (const [env, requestOwner] of [[{}, owner], [{ ...direct, OPENWORK_CHAT_DEN_URL: "https://example.test" }, owner], [direct, "invalid"], [{ OPENWORK_CHAT_DEN_URL: relayOrigin }, owner]]) {
    await assert.rejects(channelAgent(env, requestOwner, deliver, fetcher), { status: 403 })
  }
  await assert.rejects(channelAgent(direct, owner, { ...deliver, op: "other" }, fetcher), { status: 409 })
  assert.equal(calls, 0)
})

test("channel agent validates JSON success strictly and sanitizes definitive and transient errors", async () => {
  const redirectResult = Response.json({ alreadyPresent: true })
  Object.defineProperty(redirectResult, "redirected", { value: true })
  for (const [input, response] of [
    [deliver, Response.redirect("https://example.test")], [deliver, redirectResult],
    [deliver, Response.json({ alreadyPresent: true }, { status: 201 })],
    [deliver, Response.json({ status: null })], [deliver, Response.json({ alreadyPresent: "true" })],
    [deliver, Response.json({ alreadyPresent: true, secret: "discard" })], [deliver, Response.json([true])],
    [deliver, new Response('{"alreadyPresent":true}')],
    [deliver, new Response("invalid", { headers: { "content-type": "application/json" } })],
    [status, Response.json({ status: "waiting" })], [status, Response.json({ status: null, text: "discard" })],
  ]) {
    await assert.rejects(channelAgent(direct, owner, input, async () => response), { status: 503 })
  }
  for (const [http, mapped] of [[401, 403], [403, 403], [409, 409], [429, 409], [404, 503], [500, 503], [503, 503]]) {
    await assert.rejects(channelAgent(direct, owner, deliver, async () => Response.json({ error: "discard" }, { status: http })), error => {
      assert.equal(error.status, mapped)
      assert.equal(error.code, http === 429 ? "cloud_run_queue_full" : undefined)
      assert.doesNotMatch(error.message, /discard/)
      return true
    })
  }
  await assert.rejects(channelAgent(direct, owner, deliver, async () => { throw new Error("discard") }),
    { status: 503, message: /could not be confirmed/ })
})

test("channel agent bounds both fetching headers and reading JSON", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  for (const stall of [() => new Promise(() => {}), () => new Response(new ReadableStream({}), {
    headers: { "content-type": "application/json" },
  })]) {
    let signal
    const pending = channelAgent(direct, owner, deliver, async (_url, init) => {
      signal = init.signal
      return stall()
    })
    await Promise.resolve()
    t.mock.timers.tick(8_000)
    await assert.rejects(pending, { status: 503 })
    assert.equal(signal.aborted, true)
  }
})

test("fleet relay admits only the exact authenticated route and strips error payloads and redirects", async t => {
  const origin = "http://api-private:10000"
  const requests = []
  let reply = () => Response.json({ alreadyPresent: true })
  const relay = callbackRelay({ origin, org, token, request: async (url, init) => {
    requests.push([url, init.method, init.redirect, init.headers, await new Response(init.body).json()])
    return reply()
  } })
  relay.listen(0, "127.0.0.1")
  t.after(() => relay.close())
  await once(relay, "listening")
  const address = `http://127.0.0.1:${relay.address().port}`
  const headers = { "x-openwork-chat-owner": owner, "x-openwork-chat-relay": "1" }
  for (const [method, target, override] of [
    ["GET", path], ["POST", `${path}/`], ["POST", `${path}?other=1`],
    ["POST", path, { authorization: "Bearer caller" }], ["POST", path, { origin: address }],
    ["POST", path, { "x-openwork-chat-relay": "0" }],
    ["POST", path, { "x-openwork-chat-owner": `org_${"x".repeat(26)}:${owner.split(":")[1]}` }],
  ]) {
    const denied = await fetch(`${address}${target}`, { method, headers: { ...headers, ...override } })
    assert.equal(denied.status, 403, `${method} ${target}`)
    await denied.text()
  }
  const call = () => fetch(`${address}${path}`, { method: "POST", headers, body: JSON.stringify(deliver), redirect: "manual" })
  const response = await call()
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { alreadyPresent: true })
  assert.deepEqual(requests, [[`${origin}${path}`, "POST", "manual", {
    authorization: `Bearer ${token}`, "x-openwork-chat-owner": owner,
    "content-type": "application/json", accept: "application/json",
  }, deliver]])

  reply = () => Response.json({ secret: "discard" }, { status: 429 })
  const full = await call()
  assert.equal(full.status, 429)
  assert.equal(await full.text(), "")
  reply = () => Response.redirect("https://example.test")
  const blocked = await call()
  assert.equal(blocked.status, 503)
  assert.equal(blocked.headers.get("location"), null)
  assert.equal(await blocked.text(), "")
})
