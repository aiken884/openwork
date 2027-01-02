import assert from "node:assert/strict"
import { test } from "node:test"
import { createSessionChannels } from "./session-channels.mjs"

const memberId = "member_fixture"
const owner = `org_fixture:${memberId}`
const grant = { memberId, pin: { id: "fixture-extension", revision: 1, digest: "a".repeat(64) } }
const channelId = "b".repeat(64)
const otherChannelId = "c".repeat(64)
const humanId = `msg_${"d".repeat(32)}`
const otherHumanId = `msg_${"e".repeat(32)}`
const lead = { id: "lead", name: "Lead", ref: "1".repeat(64), sessionId: `ses_${"1".repeat(32)}`, description: "Lead desk" }
const observer = { id: "observer", name: "Observer", ref: "2".repeat(64), sessionId: `ses_${"2".repeat(32)}` }
const reviewer = { id: `pga_0${"1".repeat(25)}`, name: "Reviewer" }
const analyst = { id: `pga_0${"2".repeat(25)}`, name: "Analyst" }
const outsider = { id: `pga_0${"3".repeat(25)}`, name: "Outsider" }
const participants = [lead, observer]
const agents = [reviewer, analyst]

// Durable Object-style serialized transactions: clone reads/writes and commit only on success.
function memoryStorage() {
  let records = new Map()
  let tail = Promise.resolve()
  const access = data => ({
    async get(key) {
      if (Array.isArray(key)) return structuredClone(new Map(key.filter(k => data.has(k)).map(k => [k, data.get(k)])))
      return structuredClone(data.get(key))
    },
    async put(key, value) {
      for (const [k, v] of typeof key === "string" ? [[key, value]] : Object.entries(key)) data.set(k, structuredClone(v))
    },
    async delete(key) {
      if (Array.isArray(key)) return key.filter(k => data.delete(k)).length
      return data.delete(key)
    },
    async list({ prefix = "", limit = Infinity } = {}) {
      return structuredClone(new Map([...data].filter(([k]) => k.startsWith(prefix))
        .sort(([a], [b]) => a.localeCompare(b)).slice(0, limit)))
    },
  })
  const enqueue = run => {
    const pending = tail.then(run)
    tail = pending.catch(() => {})
    return pending
  }
  return {
    get: key => enqueue(() => access(records).get(key)),
    put: (key, value) => enqueue(() => access(records).put(key, value)),
    delete: key => enqueue(() => access(records).delete(key)),
    list: options => enqueue(() => access(records).list(options)),
    transaction: run => enqueue(async () => {
      const copy = structuredClone(records)
      const result = await run(access(copy))
      records = copy
      return result
    }),
  }
}

const address = (agent, messageId, id = channelId) => ({ id, agentId: agent.id, memberId, messageId })
const askInput = (to, requestId = "ask", text = "Check just this figure.\nUse only the supplied source.") => ({ to: to.id, text, requestId })
const answer = { text: "Verified.", requestId: "reply" }
const fault = (status, message) => Object.assign(new Error(message), { status })
const deniedOrUnavailable = error => [403, 409].includes(error.status)

function harness() {
  const storage = memoryStorage()
  const nativeRuns = new Map()
  const agentRuns = new Map()
  const runKey = ({ id, agentId, memberId, messageId }) => JSON.stringify([id, agentId, memberId, messageId])
  const nativeKey = (sessionId, messageId) => JSON.stringify([sessionId, messageId])
  const h = {
    allowed: true,
    nativeDeliveries: [],
    agentDeliveries: [],
    statusCalls: [],
    seenGrants: [],
    beforeAgentDelivery: async () => {},
    beforeNativeDelivery: async () => {},
    beforeAgentStatus: async () => {},
    setStatus: (target, state) => agentRuns.set(runKey(target), state),
  }
  const create = (cellOwner = owner) => createSessionChannels({
    storage,
    owner: cellOwner,
    async authorize(candidate) {
      h.seenGrants.push(structuredClone(candidate))
      return h.allowed
    },
    async deliver(turn) {
      h.nativeDeliveries.push(structuredClone(turn))
      await h.beforeNativeDelivery(turn)
      nativeRuns.set(nativeKey(turn.sessionId, turn.messageId), "queued")
      return { queued: true, position: 1 }
    },
    async status(sessionId, messageId) { return nativeRuns.get(nativeKey(sessionId, messageId)) ?? null },
    async agent(callback) {
      const { op, ...target } = callback
      const key = runKey(target)
      if (op === "status") {
        h.statusCalls.push(structuredClone(callback))
        await h.beforeAgentStatus(target)
        return { status: agentRuns.get(key) ?? null }
      }
      assert.equal(op, "deliver")
      h.agentDeliveries.push(structuredClone(callback))
      await h.beforeAgentDelivery(target)
      const alreadyPresent = agentRuns.has(key)
      if (!alreadyPresent) agentRuns.set(key, "queued")
      return { alreadyPresent }
    },
  })
  h.restart = () => { h.channels = create() }
  h.otherOwner = () => create(`org_other:${memberId}`)
  h.request = (op, fields = {}) => h.channels.request({ op, id: channelId, grant, ...fields })
  h.open = ({ confirm = true, ...fields } = {}) => h.request("channelOpen", {
    participants, agents, ...(confirm ? { confirm: true } : {}), ...fields,
  })
  h.start = (id = channelId, messageId = humanId) => h.request("send", {
    id, sessionId: lead.sessionId, messageId, text: "Private lead assignment",
  })
  h.ask = (input, parent = humanId) => h.channels.send(lead.sessionId, parent, input)
  h.scope = target => h.channels.request({ op: "agentScope", ...target })
  h.send = (target, input = answer) => h.channels.request({ op: "agentSend", ...target, input })
  h.read = (id = channelId) => h.request("channelRead", { id })
  h.restart()
  return h
}

async function begin(h) {
  assert.equal((await h.open()).approved, true)
  await h.start()
}

function publicScope(scope, self, incoming, askable, replyTo, replyRecipient) {
  assert.deepEqual([...scope.askable].sort(), [...askable].sort())
  assert.deepEqual(scope, {
    self,
    peers: scope.peers,
    askable: scope.askable,
    incoming: { ...incoming, at: scope.incoming.at },
    ...(replyTo ? { replyTo, replyRecipient } : {}),
  })
  assert.ok(Number.isSafeInteger(scope.incoming.at) && scope.incoming.at > 0)
  assert.deepEqual([...scope.peers].sort((a, b) => a.id.localeCompare(b.id)), [
    { id: lead.id, name: lead.name, description: lead.description },
    { id: observer.id, name: observer.name },
    ...agents.filter(agent => agent.id !== self.id),
  ].sort((a, b) => a.id.localeCompare(b.id)))
}

test("only explicit assignments reach the addressed agent, even when two exchanges share its ID", { timeout: 5000 }, async () => {
  const h = harness()
  assert.equal((await h.open({ confirm: false })).approved, false)
  await assert.rejects(h.start(), deniedOrUnavailable)
  assert.deepEqual(h.nativeDeliveries, [])
  assert.deepEqual(h.agentDeliveries, [])
  assert.equal((await h.open()).approved, true)
  await h.start()
  assert.deepEqual(h.agentDeliveries, [])
  assert.deepEqual((await h.read()).messages, [])

  const duringDelivery = []
  h.beforeAgentDelivery = async target => {
    // The callback can read its binding before it returns a receipt; scope must not reenter status.
    const before = h.statusCalls.length
    duringDelivery.push(await h.scope(target))
    assert.equal(h.statusCalls.length, before)
  }
  const inputs = [askInput(reviewer), askInput(analyst, "independent", "Review the other figure.")]
  const [review, analysis] = await Promise.all(inputs.map(input => h.ask(input)))
  await h.open({ id: otherChannelId })
  await h.start(otherChannelId, otherHumanId)
  const otherInput = askInput(reviewer, "ask", "An unrelated exchange.")
  const other = await h.ask(otherInput, otherHumanId)
  assert.equal(new Set([review.id, analysis.id, other.id]).size, 3)
  for (const receipt of [review, analysis, other]) {
    assert.match(receipt.id, /^msg_[a-f0-9]{32}$/)
    assert.deepEqual(Object.keys(receipt).sort(), ["id", "state"])
  }
  const targets = [address(reviewer, review.id), address(analyst, analysis.id), address(reviewer, other.id, otherChannelId)]
  assert.deepEqual([...h.agentDeliveries].sort((a, b) => a.messageId.localeCompare(b.messageId)), targets
    .map(target => ({ op: "deliver", ...target })).sort((a, b) => a.messageId.localeCompare(b.messageId)))
  assert.equal(h.nativeDeliveries.length, 2)
  assert.equal(duringDelivery.length, 3)
  assert.deepEqual((await h.read()).messages.map(message => message.id).sort(), [review.id, analysis.id].sort())
  assert.deepEqual((await h.read(otherChannelId)).messages.map(message => message.id), [other.id])

  h.restart()
  const statusCount = h.statusCalls.length
  for (const [index, input] of [...inputs, otherInput].entries()) {
    const target = targets[index]
    const self = agents.find(agent => agent.id === target.agentId)
    const scope = await h.scope(target)
    publicScope(scope, self, { id: target.messageId, from: lead.id, text: input.text },
      [observer.id, ...agents.filter(agent => agent !== self).map(agent => agent.id)], target.messageId, lead.id)
    assert.deepEqual(duringDelivery.find(early => early.incoming.id === target.messageId), scope)
  }
  assert.equal(h.statusCalls.length, statusCount)
  assert.ok(h.seenGrants.length > 0)
  for (const candidate of h.seenGrants) assert.deepEqual(candidate, grant)
})

test("scope and send reject mismatched member, owner, exchange, agent, and message bindings", async () => {
  const h = harness()
  await begin(h)
  const { id } = await h.ask(askInput(reviewer))
  const target = address(reviewer, id)
  await h.open({ id: otherChannelId })
  for (const wrong of [
    { ...target, memberId: "member_other" },
    { ...target, id: otherChannelId },
    { ...target, agentId: analyst.id },
    { ...target, agentId: outsider.id },
    { ...target, messageId: humanId },
    { ...target, messageId: otherHumanId },
  ]) {
    await assert.rejects(h.scope(wrong), deniedOrUnavailable)
    await assert.rejects(h.send(wrong), deniedOrUnavailable)
  }
  const foreign = h.otherOwner()
  await assert.rejects(foreign.request({ op: "agentScope", ...target }), deniedOrUnavailable)
  await assert.rejects(foreign.request({ op: "agentSend", ...target, input: answer }), deniedOrUnavailable)
  await assert.rejects(h.ask(askInput(outsider, "uninvited")), deniedOrUnavailable)
  await assert.rejects(h.ask(askInput({ id: reviewer.name }, "name-is-not-id")))
  await assert.rejects(h.open({ agents: [{ ...reviewer, name: "Renamed" }, analyst] }), deniedOrUnavailable)
  assert.equal((await h.scope(target)).replyTo, id)
  assert.equal(h.agentDeliveries.length, 1)
  assert.equal(h.nativeDeliveries.length, 1)
  assert.deepEqual((await h.read()).messages.map(message => message.id), [id])
})

test("confirmed agent asks and bound replies replay across restart without another delivery", async () => {
  const h = harness()
  await begin(h)
  const input = askInput(reviewer)
  const asked = await h.ask(input)
  h.restart()
  assert.equal((await h.ask(input)).id, asked.id)
  await assert.rejects(h.ask({ ...input, to: analyst.id }), deniedOrUnavailable)
  assert.equal(h.agentDeliveries.length, 1)

  const target = address(reviewer, asked.id)
  const sent = await h.send(target)
  const expected = { sessionId: lead.sessionId, messageId: sent.id, text: answer.text,
    peer: { from: reviewer.name, to: lead.name, inReplyTo: asked.id } }
  assert.deepEqual(h.nativeDeliveries.slice(1), [expected])
  h.restart()
  assert.equal((await h.scope(target)).replyTo, undefined)
  assert.equal((await h.scope(target)).replayReply, true)
  assert.equal((await h.send(target)).id, sent.id)
  await assert.rejects(h.send(target, { ...answer, text: "Different answer." }), deniedOrUnavailable)
  await assert.rejects(h.send(target, { ...answer, requestId: "second-reply" }), deniedOrUnavailable)
  assert.deepEqual(h.nativeDeliveries.slice(1), [expected])
  assert.deepEqual((await h.read()).messages.map(msg => [msg.id, msg.from, msg.to, msg.inReplyTo]), [
    [asked.id, lead.id, reviewer.id, undefined], [sent.id, reviewer.id, lead.id, asked.id],
  ])
})

test("an uncertain agent admission is reconciled after restart with the same callback address", async () => {
  const h = harness()
  await begin(h)
  const input = askInput(reviewer)
  h.beforeAgentDelivery = async target => {
    h.setStatus(target, "queued")
    throw fault(503, "Fixture lost the admission acknowledgment")
  }
  await assert.rejects(h.ask(input), { status: 503 })
  const [attempted] = h.agentDeliveries
  assert.equal(attempted.agentId, reviewer.id)
  h.restart()
  await assert.rejects(h.ask({ ...input, text: "Changed while uncertain." }), deniedOrUnavailable)
  h.beforeAgentDelivery = async () => {}
  assert.equal((await h.ask(input)).id, attempted.messageId)
  assert.equal((await h.ask(input)).id, attempted.messageId)
  assert.deepEqual(h.agentDeliveries, [attempted, attempted])
  assert.deepEqual((await h.read()).messages.map(message => message.id), [attempted.messageId])
  assert.equal(h.nativeDeliveries.length, 1)
})

test("a busy agent receiving a reply can only be retried with the original submission and message ID", async () => {
  const h = harness()
  await begin(h)
  const { id } = await h.ask(askInput(reviewer))
  const review = address(reviewer, id)
  const nested = await h.send(review, askInput(analyst, "nested"))
  const analysis = address(analyst, nested.id)
  h.beforeAgentDelivery = async target => {
    assert.equal(target.agentId, reviewer.id)
    throw fault(429, "Fixture queue full")
  }
  await assert.rejects(h.send(analysis), error => [429, 503].includes(error.status))
  const attempted = h.agentDeliveries.at(-1)
  assert.equal(attempted.agentId, reviewer.id)
  assert.equal(attempted.id, channelId)
  assert.equal((await h.scope(analysis)).replyTo, nested.id)
  h.restart()
  await assert.rejects(h.send(analysis, { ...answer, requestId: "replace-busy-reply" }), deniedOrUnavailable)
  h.beforeAgentDelivery = async () => {}
  const recovered = await h.send(analysis)
  assert.equal(recovered.id, attempted.messageId)
  assert.equal((await h.send(analysis)).id, recovered.id)
  assert.deepEqual(h.agentDeliveries.slice(2), [attempted, attempted])
  const { messages } = await h.read()
  assert.deepEqual(messages.map(message => message.id), [id, nested.id, recovered.id])
  assert.equal(messages[2].inReplyTo, nested.id)
  assert.equal(h.nativeDeliveries.length, 1)
})

test("nested agent-to-agent requests enforce loop bounds and preserve the return path", async () => {
  const h = harness()
  await begin(h)
  const first = await h.ask(askInput(reviewer))
  const review = address(reviewer, first.id)
  await assert.rejects(h.send(review, askInput(lead, "ask-ancestor")), deniedOrUnavailable)
  const nestedInput = askInput(analyst, "nested", "Check the source.")
  const nested = await h.send(review, nestedInput)
  const analysis = address(analyst, nested.id)
  publicScope(await h.scope(analysis), analyst, { id: nested.id, from: reviewer.id, text: nestedInput.text },
    [observer.id], nested.id, reviewer.id)
  await assert.rejects(h.send(analysis, askInput(reviewer, "ask-reviewer")), deniedOrUnavailable)
  await assert.rejects(h.send(analysis, askInput(lead, "ask-lead")), deniedOrUnavailable)
  await assert.rejects(h.send(analysis, { ...answer, inReplyTo: first.id }))

  const returned = await h.send(analysis)
  const resumed = address(reviewer, returned.id)
  publicScope(await h.scope(resumed), reviewer,
    { id: returned.id, from: analyst.id, text: answer.text, inReplyTo: nested.id }, [observer.id], first.id, lead.id)
  const final = await h.send(resumed, { text: "Source verified; original answer ready.", requestId: "upstream" })
  assert.deepEqual(h.agentDeliveries, [review, analysis, resumed].map(target => ({ op: "deliver", ...target })))
  assert.deepEqual(h.nativeDeliveries[1], {
    sessionId: lead.sessionId, messageId: final.id, text: "Source verified; original answer ready.",
    peer: { from: reviewer.name, to: lead.name, inReplyTo: first.id },
  })
  assert.deepEqual((await h.read()).messages.map(message => message.inReplyTo), [undefined, undefined, nested.id, first.id])
})

for (const interruption of ["Stop", "revocation"]) {
  test(`${interruption} invalidates previously issued agent addresses and exact replays`, async () => {
    const h = harness()
    await begin(h)
    const first = await h.ask(askInput(reviewer))
    const target = address(reviewer, first.id)
    const replied = await h.send(target)
    const pendingInput = askInput(analyst, "pending")
    const pending = await h.ask(pendingInput)
    if (interruption === "Stop") assert.equal((await h.request("channelStop")).stopped, true)
    else h.allowed = false
    h.restart()
    const before = h.statusCalls.length
    await assert.rejects(h.scope(target), deniedOrUnavailable)
    await assert.rejects(h.scope(address(analyst, pending.id)), deniedOrUnavailable)
    await assert.rejects(h.send(target), deniedOrUnavailable)
    await assert.rejects(h.send(address(analyst, pending.id)), deniedOrUnavailable)
    await assert.rejects(h.ask(pendingInput), deniedOrUnavailable)
    assert.equal(h.statusCalls.length, before)
    if (interruption === "Stop") {
      assert.equal((await h.open()).stopped, true)
      const history = await h.read()
      assert.equal(history.stopped, true)
      assert.deepEqual(history.messages.map(message => message.id), [first.id, replied.id, pending.id])
    } else {
      await assert.rejects(h.read(), deniedOrUnavailable)
    }
    assert.equal(h.agentDeliveries.length, 2)
    assert.equal(h.nativeDeliveries.length, 2)
  })
}

test("agent status failure is isolated from scope and never leaks diagnostics or resends a confirmed assignment", async () => {
  const h = harness()
  await begin(h)
  const input = askInput(reviewer)
  const first = await h.ask(input)
  const target = address(reviewer, first.id)
  const diagnostic = "Private runner diagnostic"
  h.beforeAgentStatus = async () => { throw new Error(diagnostic) }
  const before = h.statusCalls.length
  assert.equal((await h.scope(target)).incoming.id, first.id)
  assert.equal(h.statusCalls.length, before)
  const interrupted = await h.read()
  assert.equal(interrupted.messages[0].id, first.id)
  assert.ok(["queued", "delivered"].includes(interrupted.messages[0].state))
  assert.ok(!JSON.stringify(interrupted).includes(diagnostic))
  assert.deepEqual(h.statusCalls.slice(before), [{ op: "status", ...target }])
  assert.equal((await h.ask(input)).id, first.id)
  h.beforeAgentStatus = async () => {}
  h.setStatus(target, "failed")
  assert.deepEqual((await h.read()).messages.map(message => [message.id, message.state]), [[first.id, "failed"]])
  assert.equal((await h.ask(input)).id, first.id)
  assert.deepEqual(h.agentDeliveries, [{ op: "deliver", ...target }])
  assert.equal(h.nativeDeliveries.length, 1)
})

test("a confirmed running delivery survives temporary status loss and terminal failure prevents subsequent tool calls", async () => {
  const h = harness()
  await begin(h)
  const first = await h.ask(askInput(reviewer))
  const target = address(reviewer, first.id)
  h.setStatus(target, "running")
  assert.equal((await h.read()).messages[0].state, "delivered")
  h.beforeAgentStatus = async () => { throw new Error("Temporary outage") }
  h.restart()
  assert.equal((await h.read()).messages[0].state, "delivered")
  h.beforeAgentStatus = async () => {}
  h.setStatus(target, "failed")
  assert.equal((await h.read()).messages[0].state, "failed")
  await assert.rejects(h.scope(target), deniedOrUnavailable)
  await assert.rejects(h.send(target), deniedOrUnavailable)
  const before = h.statusCalls.length
  assert.equal((await h.read()).messages[0].state, "failed")
  assert.equal(h.statusCalls.length, before)
})

test("an unobserved assignment expires without keeping its tools or leaving it queued forever", async t => {
  const h = harness()
  await begin(h)
  const first = await h.ask(askInput(reviewer))
  const target = address(reviewer, first.id)
  const later = Date.now() + 2 * 60 * 60 * 1000 + 1
  t.mock.method(Date, "now", () => later)
  await assert.rejects(h.scope(target), deniedOrUnavailable)
  await assert.rejects(h.send(target), deniedOrUnavailable)
  assert.equal((await h.read()).messages[0].state, "failed")
  assert.equal(h.statusCalls.length, 0)
})

test("reaching the send limit still allows an exact request to recover its receipt", async () => {
  const h = harness()
  await begin(h)
  const first = await h.ask(askInput(reviewer))
  const target = address(reviewer, first.id)
  const last = askInput(observer, "63")
  for (let i = 1; i < 63; i++) await h.send(target, askInput(observer, String(i)))
  const receipt = await h.send(target, last)
  h.restart()
  const scope = await h.scope(target)
  assert.deepEqual(scope.askable, [])
  assert.deepEqual(scope.replayTo, [observer.id])
  assert.equal((await h.send(target, last)).id, receipt.id)
  await assert.rejects(h.send(target, askInput(observer, "64")), deniedOrUnavailable)
  assert.equal(h.nativeDeliveries.length, 64)
})
