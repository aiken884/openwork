import { useEffect, useRef, useState } from "react"
import type { ExtensionChannelAgent, ExtensionSessionChannels, ExtensionSessionMessage, ExtensionSessionParticipant, PageProps } from "@openwork/ui/modules"

const names = { interviews: "Interviewer", launch: "Producer" } as const
const key = "recording-check-review"
const stateLabels = { queued: "Queued", delivered: "Delivered", replied: "Replied", failed: "Failed", stopped: "Stopped" }

type Controls = Pick<PageProps, "Button"> & {
  sessions: NonNullable<PageProps["sessions"]>
  channels: ExtensionSessionChannels
}

export function Review({ interviews, launch, ...controls }: Controls & { interviews: string; launch: string }) {
  return <Exchange {...controls} title="Chat review" exchangeKey={key} participants={[
    { id: "interviews", ref: interviews, name: names.interviews, description: "Prepare interview questions." },
    { id: "launch", ref: launch, name: names.launch, description: "Check recording and publishing requirements." },
  ]} prompt="Ask the producer which recording check to add to the interview guide." />
}

export function AgentReview({ lead, title, chatRef, ...controls }: Controls & {
  lead: keyof typeof names; title: string; chatRef: string
}) {
  const task = lead === "interviews" ? "recording check to add to the interview guide" : "final check before publishing the walkthrough"
  return <Exchange {...controls} title={title} exchangeKey={`personal-review-${lead}`} invite
    participants={[{ id: lead, ref: chatRef, name: names[lead], description: `Coordinate the review of ${title}.` }]}
    prompt={`Ask the most relevant Personal Agent for a ${task}. Have them verify the recommendation with a specialist if needed. Report the answer with its source.`} />
}

function savedReview(storageKey: string, invite: boolean): { id: string | null; agents: ExtensionChannelAgent[] } {
  try {
    const value = localStorage.getItem(storageKey)
    if (!invite) return { id: value, agents: [] }
    const saved = value && JSON.parse(value)
    if (saved && typeof saved.id === "string" && Array.isArray(saved.agents) && saved.agents.length &&
        saved.agents.every((agent: ExtensionChannelAgent) => typeof agent?.id === "string" && typeof agent.name === "string")) return saved
  } catch {}
  return { id: null, agents: [] }
}

function Exchange({ sessions, channels, Button, title, prompt, exchangeKey, participants, invite = false }: Controls & {
  title: string; prompt: string; exchangeKey: string; participants: ExtensionSessionParticipant[]; invite?: boolean
}) {
  const storageKey = `swarm-office:${sessions.storageKey}:${exchangeKey}:${participants.map(chat => chat.ref).join(":")}`
  const [initial] = useState(() => savedReview(storageKey, invite))
  const [id, setId] = useState(initial.id)
  const [agents, setAgents] = useState(initial.agents)
  const display = new Map([...participants, ...agents].map(({ id, name }) => [id, name]))
  function who(id: string) {
    const name = display.get(id)
    return name && [...display.values()].filter(value => value === name).length > 1 ? `${name} (${id})` : name ?? id
  }
  const [messages, setMessages] = useState<ExtensionSessionMessage[]>([])
  const [stopped, setStopped] = useState(false)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState("")
  const [readFailed, setReadFailed] = useState(false)
  const [retry, setRetry] = useState(() => {
    try { return id ? localStorage.getItem(`${storageKey}:pending`) : null }
    catch { return null }
  })
  const pending = useRef(false)
  const last = messages.at(-1)
  const failed = last?.state === "failed" ? last.id : null

  useEffect(() => {
    if (!id) return
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout>
    async function update(channelId: string) {
      try {
        let page
        const history: ExtensionSessionMessage[] = []
        do {
          page = await channels.read(channelId, { after: history.at(-1)?.sequence, signal })
          if (signal.aborted) return
          history.push(...page.messages)
        } while (page.more)
        if (page.stopped) setStopped(true)
        setMessages(history)
        setReadFailed(false)
        if (page.stopped) return
      } catch {
        if (signal.aborted) return
        setMessages([])
        setReadFailed(true)
      }
      if (!signal.aborted) timer = setTimeout(() => void update(channelId), document.hidden ? 30_000 : 5000)
    }
    void update(id)
    return () => { controller.abort(); clearTimeout(timer) }
  }, [channels, id])

  async function choose() {
    if (!channels.pickAgents || id || pending.current) return
    pending.current = true
    setBusy(true)
    setFeedback("")
    try {
      const chosen = await channels.pickAgents({ selected: agents.map(agent => agent.id) })
      if (chosen) setAgents(chosen)
    } catch {
      setFeedback("Couldn’t load the available Personal Agents.")
    } finally { pending.current = false; setBusy(false) }
  }

  async function act(stop: boolean) {
    if (pending.current || stopped) return
    pending.current = true
    setBusy(true)
    setFeedback("")
    try {
      if (id && stop) {
        if ((await channels.stop(id)).stopped) setStopped(true)
      } else {
        const opened = await channels.open({ key: exchangeKey, participants, ...(invite ? { agents } : {}) })
        setId(opened.id)
        setStopped(opened.stopped)
        try { localStorage.setItem(storageKey, invite ? JSON.stringify({ id: opened.id, agents }) : opened.id) } catch {}
        if (!opened.stopped) {
          const requestId = opened.id === id && (retry || failed) || opened.id
          setRetry(requestId)
          try { localStorage.setItem(`${storageKey}:pending`, requestId) } catch {}
          await sessions.send(participants[0].ref, { channelId: opened.id, requestId, delivery: "queue", prompt })
          setRetry(null)
          try { localStorage.removeItem(`${storageKey}:pending`) } catch {}
        }
      }
    } catch (cause) {
      setFeedback(cause instanceof Error ? cause.message : "Couldn’t update chat messaging.")
    } finally { pending.current = false; setBusy(false) }
  }

  const label = id ? "Stop messaging" : invite ? "Ask agents" : "Ask for review"
  const action = (name: string) => invite ? `${name}: ${title}` : name
  return <section style={{ borderTop: "1px solid var(--border)", paddingBlock: 20 }}>
    <h2 style={{ fontWeight: 600, marginBottom: 8 }}>{invite ? `Agent review · ${title}` : title}</h2>
    {agents.length > 0 && <p style={{ marginBottom: 8, overflowWrap: "anywhere" }}>{agents.map(agent => who(agent.id)).join(", ")}</p>}
    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
      {invite && !id && <Button label={action("Choose agents")} disabled={busy} onClick={() => void choose()}>Choose agents</Button>}
      {!stopped && (!invite || agents.length > 0) && <Button label={action(label)} disabled={busy} onClick={() => void act(!!id)}>{label}</Button>}
      {(failed || retry) && !busy && !stopped && !readFailed && <Button label={action("Retry review")} onClick={() => void act(false)}>Retry review</Button>}
    </div>
    <p role="status" style={{ color: "var(--muted-foreground)", marginTop: 8 }}>
      {stopped ? "Messaging stopped" : feedback || (id && !messages.length && !readFailed && "No review messages yet.")}
      {readFailed && " Couldn’t refresh messages. Retrying…"}
    </p>
    {messages.length > 0 && <ol aria-label="Review messages" style={{ listStyle: "none", padding: 0 }}>
      {messages.map(({ id, from, to, state, text, inReplyTo }) => <li key={id} style={{ marginTop: 12, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
        <strong>{who(from)} {inReplyTo ? "replied to" : "to"} {who(to)}</strong>
        <span style={{ color: "var(--muted-foreground)" }}> · {stateLabels[state]}</span>
        <p>{text}</p>
      </li>)}
    </ol>}
  </section>
}
