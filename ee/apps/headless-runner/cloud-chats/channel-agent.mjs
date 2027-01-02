import { callbackHeaders } from "./den-callback.mjs"

const statuses = new Set([null, "queued", "running", "completed", "failed", "cancelled"])
const fault = (status, message) => Object.assign(new Error(message), { status })
const unavailable = () => fault(503, "Personal Agent callback could not be confirmed. Retry with the same request ID.")

export async function channelAgent(env, owner, input, fetcher = globalThis.fetch) {
  const headers = callbackHeaders(env, owner)
  if (!headers) throw fault(403, "Personal Agent callback access denied.")
  const { op, id, agentId, memberId, messageId } = input ?? {}
  if (op !== "deliver" && op !== "status") throw fault(409, "Personal Agent callback operation unavailable.")
  const endpoint = new URL("/v1/internal/cloud-chats/channel-agent", env.OPENWORK_CHAT_DEN_URL).href
  const controller = new AbortController()
  let timer
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(unavailable())
    }, 8_000)
  })
  const request = async () => {
    const response = await fetcher(endpoint, {
      method: "POST", redirect: "manual", signal: controller.signal,
      headers: { ...headers, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ op, id, agentId, memberId, messageId }),
    })
    const type = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase()
    if (controller.signal.aborted || response.redirected || response.status !== 200 || type !== "application/json") {
      void response.body?.cancel().catch(() => {})
      return { status: response.redirected ? 0 : response.status }
    }
    return { status: response.status, result: await response.json() }
  }
  let receipt
  try {
    receipt = await Promise.race([request(), deadline])
    if (controller.signal.aborted) throw unavailable()
  } catch {
    throw unavailable()
  } finally {
    clearTimeout(timer)
  }

  const { status, result } = receipt
  if (status === 401 || status === 403) throw fault(403, "Personal Agent callback access denied.")
  if (status === 409) throw fault(409, "Personal Agent delivery is unavailable for this exchange.")
  if (status === 429) throw Object.assign(fault(409, "The recipient’s queue is full."), { code: "cloud_run_queue_full" })
  if (status === 200 && result && typeof result === "object" && !Array.isArray(result) && Object.keys(result).length === 1) {
    if (op === "deliver" && Object.hasOwn(result, "alreadyPresent") && typeof result.alreadyPresent === "boolean") return { alreadyPresent: result.alreadyPresent }
    if (op === "status" && Object.hasOwn(result, "status") && statuses.has(result.status)) return { status: result.status }
  }
  throw unavailable()
}
