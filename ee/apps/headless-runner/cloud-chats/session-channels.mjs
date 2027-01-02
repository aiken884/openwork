const pageSize = 40
const maxSends = 64
const handle = /^[a-z][a-z0-9_-]{0,47}$/
const peerId = /^msg_[a-f0-9]{32}$/
const agentId = /^pga_[0-7][0-9a-hjkmnp-tv-z]{25}$/
const agentTurnMs = 2 * 60 * 60 * 1000
const terminal = new Set(["completed", "failed", "cancelled"])
const freshAgentTurn = ({ at }) => {
  const age = Date.now() - at
  return Number.isSafeInteger(at) && age >= 0 && age <= agentTurnMs
}
const invalidText = /[\ud800-\udfff\u0000]/u
const unavailable = () => fault(409, "Session channel is unavailable.")
const denied = () => fault(403, "Session channel access denied.")
const transient = () => fault(503, "Session channel delivery could not be confirmed. Retry with the same request ID.")
const grantKey = ({ memberId, pin }) => JSON.stringify([memberId, pin.id, pin.revision, pin.digest])
const publicPeer = ({ id, name, description }) => ({ id, name, ...(description === undefined ? {} : { description }) })
const publicParticipant = ({ id, ref, name, description }) => ({ id, ref, name, ...(description === undefined ? {} : { description }) })
const byId = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0
const roster = participants => participants.map(p => ({ ...publicParticipant(p), sessionId: p.sessionId })).sort(byId)
const agentSession = (id, agentId) => `channel-agent:${id}:${agentId}`
const members = (channel, id) => channel.agents ? [...channel.participants, ...channel.agents.map(agent => ({
  ...agent, agentId: agent.id, sessionId: agentSession(id, agent.id),
}))] : channel.participants
const sameAddress = (saved, { id, agentId, memberId, messageId }) => !!saved && saved.id === id &&
  saved.agentId === agentId && saved.memberId === memberId && saved.messageId === messageId
const agentAdmitted = turn => !turn.queueFull && (turn.agentPending || typeof turn.receipt?.alreadyPresent === "boolean")

function fault(status, message) {
  return Object.assign(new Error(message), { status })
}

async function digest(value) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("")
}

function modelInput(input) {
  const { to, inReplyTo, text, requestId } = input ?? {}
  if (!input || Object.keys(input).length !== 3 ||
    !(to === undefined && typeof inReplyTo === "string" && peerId.test(inReplyTo) ||
      inReplyTo === undefined && typeof to === "string" && handle.test(to)) ||
    typeof text !== "string" || text.length > 8000 || !text.trim() || invalidText.test(text) ||
    typeof requestId !== "string" || !requestId.trim() || requestId.length > 128) {
    throw fault(400, "Invalid peer message.")
  }
  return { to, inReplyTo, text, requestId }
}

export function createSessionChannels({ storage, owner, authorize, deliver, status, agent }) {
  const prefix = `cloud-chat:channels:${JSON.stringify(owner)}:`
  const channelKey = id => `${prefix}channel:${id}`
  const orderKey = (id, n) => `${channelKey(id)}:history:${n}`
  const turnKey = (sessionId, messageId) => `${prefix}turn:${JSON.stringify([sessionId, messageId])}`
  const countKey = origin => `${origin}:count`
  const requestKeyFor = async (sessionId, messageId, requestId) =>
    `${turnKey(sessionId, messageId)}:request:${await digest(JSON.stringify(requestId))}`
  const inFlight = new Map()

  async function allowed(grant) {
    try { return await authorize(grant) === true } catch { return false }
  }

  function assertChannel(channel, grant) {
    if (!channel) throw unavailable()
    if (grantKey(channel.grant) !== grantKey(grant)) throw denied()
  }

  async function bound(store, sessionId, messageId, address, allowReserved = false) {
    const key = turnKey(sessionId, messageId)
    const turn = await store.get(key)
    if (!turn || turn.failure || turn.sessionId !== sessionId || turn.id !== messageId) return null
    const channel = await store.get(channelKey(turn.channelId))
    if (!channel || channel.stopped) return null
    if (address) {
      if (!sameAddress(turn.agent, address) || turn.channelId !== address.id ||
        channel.grant.memberId !== address.memberId || !turn.from || !freshAgentTurn(turn) ||
        (!allowReserved && (!agentAdmitted(turn) || terminal.has(turn.agentStatus)))) return null
    } else if (turn.agent) return null
    const self = members(channel, turn.channelId).find(p => p.sessionId === sessionId && p.id === turn.to)
    return self && self.agentId === address?.agentId ? { key, turn, channel, self } : null
  }

  async function live(sessionId, messageId, address, allowReserved) {
    const context = await bound(storage, sessionId, messageId, address, allowReserved)
    if (!context || !await allowed(context.channel.grant)) return null
    // Stop can land while the authorization callback is outstanding.
    return bound(storage, sessionId, messageId, address, allowReserved)
  }

  function agentBinding({ id, agentId: recipient, memberId, messageId }) {
    if (!agentId.test(recipient) || !peerId.test(messageId)) throw denied()
    return { id, agentId: recipient, memberId, messageId }
  }

  async function check(sessionId, messageId) {
    return !!await live(sessionId, messageId)
  }

  async function observeAgent(turn) {
    try {
      const result = (await agent({ op: "status", ...turn.agent }))?.status
      if (terminal.has(result) || result === "running" && !turn.agentDelivered) await storage.transaction(async tx => {
        const key = turnKey(turn.sessionId, turn.id)
        const saved = await tx.get(key)
        if (!saved || terminal.has(saved.agentStatus)) return
        await tx.put(key, { ...saved, ...(result === "running" ? { agentDelivered: true } : { agentStatus: result }) })
      })
      return result
    } catch { return undefined }
  }

  async function deliveryState(turn, stopped, agentStatuses) {
    if (turn.failure) return "failed"
    let observed
    if (turn.agent) {
      observed = turn.agentStatus
      if (!observed && agentStatuses && agent && !stopped && freshAgentTurn(turn) && agentAdmitted(turn)) {
        const key = turnKey(turn.sessionId, turn.id)
        if (!agentStatuses.has(key)) agentStatuses.set(key, observeAgent(turn))
        observed = await agentStatuses.get(key)
        if (observed === null && !inFlight.has(key) && !turn.receipt && !turn.agentDelivered) return "failed"
      }
      if (observed == null && turn.agentDelivered) return "delivered"
      if (!observed && !stopped && !freshAgentTurn(turn)) return "failed"
    } else {
      try { observed = await status(turn.sessionId, turn.id) } catch { /* Keep the last confirmed receipt. */ }
    }
    if (observed === "failed" || observed === "cancelled") return stopped && observed === "cancelled" ? "stopped" : "failed"
    if (observed === "running" || observed === "waiting" || observed === "completed" ||
      (observed == null && !turn.agent && typeof turn.receipt?.alreadyPresent === "boolean")) return "delivered"
    if (!stopped && !turn.receipt && !observed && (turn.queueFull || turn.agent && !freshAgentTurn(turn))) return "failed"
    return stopped ? "stopped" : "queued"
  }

  async function view(turn, stopped, agentStatuses) {
    const { id, sequence, from, to, text, at, inReplyTo, reply } = turn
    let state = await deliveryState(turn, stopped, agentStatuses)
    if (reply) {
      const response = await storage.get(reply)
      if (response) {
        const replyState = await deliveryState(response, stopped, agentStatuses)
        if (replyState === "delivered" || replyState === "queued" && response.receipt) state = "replied"
      }
    }
    return { id, sequence, from, to, text, at, ...(inReplyTo ? { inReplyTo } : {}), state }
  }

  async function replyTarget(store, context, allowRetry = false, underLimit = true) {
    if (!context.turn.replyTo) return null
    const original = await store.get(turnKey(context.self.sessionId, context.turn.replyTo))
    if (original?.channelId !== context.turn.channelId || original.to !== context.self.id ||
      original.inReplyTo || original.failure || original.agent && !freshAgentTurn(original)) return null
    if (!original.reply) return underLimit ? original : null
    if (!allowRetry) return null
    const reserved = await store.get(original.reply)
    return reserved?.replyParent === context.key && !reserved.receipt && !reserved.failure &&
      (!reserved.agent || freshAgentTurn(reserved)) ? original : null
  }

  async function previousRecipients(key) {
    const requests = await storage.list({ prefix: `${key}:request:`, limit: maxSends })
    const recipients = new Set(), confirmed = new Set()
    for (const target of requests.values()) {
      const request = await storage.get(target)
      if (!request || request.inReplyTo || request.failure) continue
      if (request.receipt) confirmed.add(request.to)
      else if (!request.agent || freshAgentTurn(request)) recipients.add(request.to)
    }
    return { askable: [...recipients], replayTo: [...confirmed] }
  }

  async function options(context) {
    const { turn, channel, self } = context
    const peers = members(channel, turn.channelId).filter(p => p.id !== self.id)
    const underLimit = (await storage.get(countKey(turn.origin))) < maxSends
    const { askable, replayTo } = underLimit
      ? { askable: peers.filter(p => !turn.visited.includes(p.id)).map(p => p.id), replayTo: [] }
      : await previousRecipients(context.key)
    const original = await replyTarget(storage, context, true, underLimit)
    return { peers, askable, replayTo, reply: original ? { replyTo: original.id, replyRecipient: original.from } : {} }
  }

  async function scope(sessionId, messageId) {
    const context = await live(sessionId, messageId)
    if (!context) return null
    const { turn, self } = context
    const { peers, askable, reply } = await options(context)
    const incoming = turn.from ? await view(turn, false) : null
    if ((await storage.get(channelKey(turn.channelId))).stopped) return null
    return {
      self: publicParticipant(self), peers: peers.map(p => p.agentId ? publicPeer(p) : publicParticipant(p)),
      canSend: askable.length > 0, askable, ...reply,
      ...(incoming ? { incoming } : {}),
    }
  }

  async function agentScope(address) {
    const sessionId = agentSession(address.id, address.agentId)
    const context = await live(sessionId, address.messageId, address)
    if (!context) throw denied()
    const { peers, askable, reply, replayTo } = await options(context)
    // MCP rebuilds its tool list on each request. A lost receipt can arrive
    // after its slot closes. Only the original turn may recover that receipt.
    const original = !reply.replyTo && context.turn.replyTo && await storage.get(turnKey(sessionId, context.turn.replyTo))
    const previous = original?.reply && await storage.get(original.reply)
    const replayReply = previous?.receipt && previous.replyParent === context.key && !previous.failure
    if (!await bound(storage, sessionId, address.messageId, address)) throw denied()
    // Den can ask while admitting this very turn. Never query its runner here.
    const { id, from, text, at, inReplyTo } = context.turn
    return {
      self: publicPeer(context.self), peers: peers.map(publicPeer), askable,
      incoming: { id, from, text, at, ...(inReplyTo ? { inReplyTo } : {}) }, ...reply,
      ...(replayReply ? { replayReply: true } : {}), ...(replayTo.length ? { replayTo } : {}),
    }
  }

  async function admitDelivery(key, turn, signal, source) {
    signal?.throwIfAborted()
    if (!await live(turn.sessionId, turn.id, turn.agent, true)) {
      const { failure } = await storage.get(key) ?? {}
      if (failure) throw fault(failure, "Session channel delivery failed.")
      throw denied()
    }
    signal?.throwIfAborted()
    const pending = inFlight.get(key)
    if (pending) return pending
    const task = (async () => {
      const saved = await storage.get(key)
      if (!saved) throw unavailable()
      if (saved.failure) throw fault(saved.failure, "Session channel delivery failed.")
      signal?.throwIfAborted()
      if ((await storage.get(channelKey(turn.channelId)))?.stopped) throw unavailable()
      if (source && !await bound(storage, agentSession(source.id, source.agentId), source.messageId, source)) throw denied()
      signal?.throwIfAborted()
      if (saved.receipt) return saved.receipt
      if (turn.agent) {
        if (!agent) throw unavailable()
        // Record admission before Den calls back for scope. A lost response is
        // retried against this same reservation, not a newly minted turn.
        await storage.transaction(async tx => {
          const context = await bound(tx, turn.sessionId, turn.id, turn.agent, true)
          if (!context) throw unavailable()
          signal?.throwIfAborted()
          await tx.put(key, { ...context.turn, agentPending: true, queueFull: false })
        })
        signal?.throwIfAborted()
      }
      try {
        const receipt = turn.agent ? await agent({ op: "deliver", ...turn.agent })
          : await deliver({ sessionId: turn.sessionId, messageId: turn.id, text: turn.text,
            ...(turn.peer ? { peer: turn.peer } : {}) })
        const result = !turn.agent && receipt?.queued === true && Number.isSafeInteger(receipt.position) && receipt.position > 0
          ? { queued: true, position: receipt.position }
          : typeof receipt?.alreadyPresent === "boolean" ? { alreadyPresent: receipt.alreadyPresent } : null
        if (!result) throw transient()
        await storage.transaction(async tx => {
          const current = await tx.get(key)
          await tx.put(key, { ...current, receipt: result, queueFull: false })
        })
        return result
      } catch (cause) {
        if (cause?.code === "cloud_run_queue_full" || turn.agent && cause?.status === 429) {
          await storage.transaction(async tx => {
            const current = await tx.get(key)
            await tx.put(key, { ...current, queueFull: true })
          })
          throw fault(503, "The recipient’s queue is full. Retry later with the same request ID.")
        }
        if ([400, 403, 404, 409].includes(cause?.status)) {
          const code = cause.status === 404 ? 409 : cause.status
          await storage.transaction(async tx => {
            const current = await tx.get(key)
            await tx.put(key, { ...current, failure: code })
          })
          throw fault(code, "Session channel delivery failed.")
        }
        throw transient()
      }
    })()
    inFlight.set(key, task)
    try { return await task } finally { inFlight.delete(key) }
  }

  async function request(body) {
    const { op, id, grant } = body
    if (op === "agentScope") return agentScope(agentBinding(body))
    if (op === "agentSend") {
      const address = agentBinding(body)
      return send(agentSession(id, address.agentId), address.messageId, body.input, undefined, address)
    }
    if (!await allowed(grant)) throw denied()
    const key = channelKey(id)
    if (op === "channelOpen") {
      const participants = roster(body.participants)
      const agents = body.agents?.map(({ id, name }) => ({ id, name })).sort(byId)
      if (agents && (!agents.length || !participants.length || participants.length + agents.length > 16 ||
        new Set([...participants, ...agents].map(p => p.id)).size !== participants.length + agents.length ||
        agents.some(({ id }) => !agentId.test(id)))) throw fault(400, "Invalid session channel roster.")
      return storage.transaction(async tx => {
        const current = await tx.get(key)
        if (current) {
          assertChannel(current, grant)
          if (JSON.stringify(current.participants) !== JSON.stringify(participants) ||
            JSON.stringify(current.agents) !== JSON.stringify(agents)) throw unavailable()
        } else if (body.confirm === true) {
          await tx.put(key, { grant, participants, ...(agents ? { agents } : {}), stopped: false, sequence: 0 })
        }
        return { op, id, stopped: current?.stopped ?? false, approved: !!current || body.confirm === true, titles: [] }
      })
    }
    if (op === "channelStop") return storage.transaction(async tx => {
      const channel = await tx.get(key)
      assertChannel(channel, grant)
      if (!channel.stopped) await tx.put(key, { ...channel, stopped: true })
      return { op, stopped: true }
    })
    if (op === "channelRead") {
      const { channel, turns, more } = await storage.transaction(async tx => {
        const channel = await tx.get(key)
        assertChannel(channel, grant)
        const after = body.after ?? 0
        const remaining = Math.max(0, channel.sequence - after)
        const turns = await Promise.all(Array.from({ length: Math.min(pageSize, remaining) }, async (_, index) =>
          tx.get(await tx.get(orderKey(id, after + index + 1)))))
        return { channel, turns, more: remaining > pageSize }
      })
      const agentStatuses = channel.agents && new Map()
      const messages = await Promise.all(turns.map(turn => view(turn, channel.stopped, agentStatuses)))
      const { stopped } = await storage.get(key)
      if (stopped && !channel.stopped) for (const message of messages) if (message.state === "queued") message.state = "stopped"
      return { op, id, stopped, messages, more }
    }
    if (op !== "send") throw fault(400, "Invalid session channel operation.")
    const { sessionId, messageId, text } = body
    const origin = turnKey(sessionId, messageId)
    const payload = await digest(text)
    const turn = await storage.transaction(async tx => {
      const channel = await tx.get(key)
      assertChannel(channel, grant)
      if (channel.stopped) throw unavailable()
      const participant = channel.participants.find(p => p.sessionId === sessionId)
      if (!participant) throw denied()
      const existing = await tx.get(origin)
      if (existing) {
        if (existing.channelId !== id || existing.payload !== payload) throw unavailable()
        return existing
      }
      const entry = { channelId: id, sessionId, id: messageId, to: participant.id, origin, payload, visited: [participant.id] }
      await tx.put(origin, entry)
      await tx.put(countKey(origin), 0)
      return entry
    })
    // The status/authorization index needs no second copy of the human's prompt.
    return admitDelivery(origin, { ...turn, text })
  }

  // A repeated call may arrive after the last send or the one reply closed its
  // tool slot. Only return the matching receipt; never admit or redeliver here.
  async function replay(sessionId, messageId, input, signal) {
    signal?.throwIfAborted()
    const context = await live(sessionId, messageId)
    if (!context || input.to === undefined && input.inReplyTo === undefined && !context.turn.replyTo) return null
    const { to, text, inReplyTo, requestId } = modelInput(input.to === undefined && input.inReplyTo === undefined
      ? { ...input, inReplyTo: context.turn.replyTo } : input)
    const key = await storage.get(await requestKeyFor(sessionId, messageId, requestId))
    const previous = key && await storage.get(key)
    if (!previous?.receipt || previous.failure || previous.text !== text || previous.inReplyTo !== inReplyTo ||
      (to !== undefined && previous.to !== to)) return null
    signal?.throwIfAborted()
    return { id: previous.id, state: (await view(previous, false)).state }
  }

  async function send(sessionId, messageId, input, signal, address) {
    signal?.throwIfAborted()
    if (address && (!input || Object.hasOwn(input, "inReplyTo"))) throw fault(400, "Invalid peer message.")
    const boundReply = address && input.to === undefined
    const parsed = boundReply ? null : modelInput(input)
    const source = await live(sessionId, messageId, address)
    if (!source) throw denied()
    if (boundReply && !source.turn.replyTo) throw unavailable()
    const { to, inReplyTo, text, requestId } = parsed ?? modelInput({ ...input, inReplyTo: source.turn.replyTo })
    const requestKey = await requestKeyFor(sessionId, messageId, requestId)
    const id = `msg_${crypto.randomUUID().replaceAll("-", "")}`
    const at = Date.now()
    signal?.throwIfAborted()
    const { key, turn } = await storage.transaction(async tx => {
      const context = await bound(tx, sessionId, messageId, address)
      if (!context) throw unavailable()
      const { self, channel, turn: parent } = context
      const old = await tx.get(requestKey)
      if (old) {
        const previous = await tx.get(old)
        if (previous.inReplyTo !== inReplyTo || (to !== undefined && previous.to !== to) || previous.text !== text) {
          throw fault(409, "This request ID belongs to a different peer message.")
        }
        return { key: old, turn: previous }
      }
      const count = await tx.get(countKey(parent.origin))
      if (!(count < maxSends)) throw unavailable()
      const previous = inReplyTo ? await replyTarget(tx, context) : null
      if (inReplyTo && previous?.id !== inReplyTo) throw unavailable()
      const target = members(channel, parent.channelId).find(p => p.id === (previous?.from ?? to))
      if (!target || target.id === self.id || !previous && parent.visited.includes(target.id)) throw unavailable()
      const sequence = channel.sequence + 1
      if (!Number.isSafeInteger(sequence)) throw unavailable()
      const turn = {
        channelId: parent.channelId, sessionId: target.sessionId, id, origin: parent.origin,
        sequence, from: self.id, to: target.id, text, at, inReplyTo,
        ...(target.agentId ? { agent: { id: parent.channelId, agentId: target.agentId, memberId: channel.grant.memberId, messageId: id } }
          : { peer: { from: self.name, to: target.name, ...(inReplyTo ? { inReplyTo } : {}) } }),
        visited: previous ? parent.visited : [...parent.visited, target.id],
        // An explicit answer to a nested ask can continue the sender's earlier request.
        replyTo: previous ? previous.returnTo : id, returnTo: parent.replyTo,
        ...(previous ? { replyParent: context.key } : {}),
      }
      const key = turnKey(target.sessionId, id)
      if (await tx.get(key)) throw transient()
      await tx.put(key, turn)
      await tx.put(orderKey(parent.channelId, sequence), key)
      await tx.put(channelKey(parent.channelId), { ...channel, sequence })
      await tx.put(countKey(parent.origin), count + 1)
      await tx.put(requestKey, key)
      if (previous) await tx.put(turnKey(sessionId, previous.id), { ...previous, reply: key })
      return { key, turn }
    })
    await admitDelivery(key, turn, signal, address)
    const { stopped } = await storage.get(channelKey(turn.channelId))
    const state = (await view(await storage.get(key), stopped)).state
    if (address && !await bound(storage, sessionId, messageId, address)) throw denied()
    return { id: turn.id, state }
  }

  return { request, scope, send, check, replay }
}
