import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createRoot } from "react-dom/client";
import { Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useIsMobile } from "@/hooks/use-mobile";
import { cn } from "@/lib/utils";
import { filterPersonalAgentCandidates, personalAgentIdentity } from "../personal-agent-candidates";

type AgentIdentity = { id: string; name: string };
type ChannelAgent = AgentIdentity & { paused: boolean; summary: string };
type PickOptions = { agents: readonly ChannelAgent[]; selected: readonly string[]; signal: AbortSignal };

function nameKey(name: string) {
  return name.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

function ChannelAgentSelection({ agents, selected, finish }: {
  agents: readonly ChannelAgent[];
  selected: readonly string[];
  finish: (agents: AgentIdentity[] | null) => void;
}) {
  const mobile = useIsMobile();
  const popup = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState(() => new Set(
    agents.filter(agent => !agent.paused && selected.includes(agent.id)).map(agent => agent.id),
  ));
  const counts = useMemo(() => {
    const names = new Map<string, number>();
    for (const agent of agents) {
      const key = nameKey(agent.name);
      names.set(key, (names.get(key) ?? 0) + 1);
    }
    return names;
  }, [agents]);
  const visible = filterPersonalAgentCandidates(agents, query, agents.length);
  const atCapacity = chosen.size >= 15;

  function moveFocus(event: KeyboardEvent<HTMLElement>) {
    if (event.nativeEvent.isComposing || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
    const buttons = Array.from(list.current?.querySelectorAll<HTMLButtonElement>("button[role=checkbox]:not(:disabled)") ?? []);
    if (!buttons.length) return;
    const fromSearch = event.currentTarget === search.current;
    const next = fromSearch
      ? (event.key === "ArrowDown" ? buttons[0] : buttons.at(-1))
      : buttons[buttons.findIndex(button => button === event.currentTarget) + (event.key === "ArrowDown" ? 1 : -1)] ?? search.current;
    event.preventDefault();
    next?.focus();
  }

  return (
    <Dialog open onOpenChange={open => { if (!open) finish(null); }}>
      <DialogContent ref={popup} initialFocus={() => mobile ? popup.current : search.current} showCloseButton={false}
        className="grid-cols-[minmax(0,1fr)] grid-rows-[auto_auto_minmax(0,1fr)_auto] gap-3 lg:max-h-[min(85dvh,36rem)] lg:max-w-lg">
        <DialogHeader>
          <DialogTitle>Choose Personal Agents</DialogTitle>
          <DialogDescription>Choose agents for this exchange. This won’t start work or share messages.</DialogDescription>
        </DialogHeader>
        <Input ref={search} type="search" aria-label="Search Personal Agents" placeholder="Search agents by name"
          className="min-h-11" value={query} onChange={event => setQuery(event.currentTarget.value)} onKeyDown={moveFocus} />
        <ul ref={list} aria-label="Personal Agents" className="min-h-0 max-h-[42dvh] divide-y divide-border overflow-y-auto border-y border-border overscroll-contain lg:max-h-80">
          {visible.map(agent => {
            const checked = chosen.has(agent.id);
            const ambiguous = (counts.get(nameKey(agent.name)) ?? 0) > 1;
            return (
              <li key={agent.id}>
                <Button type="button" variant="ghost" role="checkbox" aria-checked={checked} disabled={agent.paused || (!checked && atCapacity)}
                  className="h-auto min-h-12 w-full items-start justify-start gap-3 px-2 py-2 text-start whitespace-normal hover:bg-muted focus-visible:ring-inset disabled:opacity-75"
                  onKeyDown={moveFocus} onClick={event => {
                    if (!event.isTrusted || agent.paused) return;
                    setChosen(previous => {
                      const next = new Set(previous);
                      if (next.has(agent.id)) next.delete(agent.id);
                      else if (next.size < 15) next.add(agent.id);
                      return next;
                    });
                  }}>
                  <span aria-hidden className={cn("mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-sm border border-muted-foreground", checked && "border-primary bg-primary text-primary-foreground")}>
                    {checked && <Check className="size-3" />}
                  </span>
                  {personalAgentIdentity(agent, { label: "Personal Agent", wrapName: true, details: <>
                    {ambiguous && <span className="block wrap-anywhere text-xs text-muted-foreground">Agent ID: <bdi dir="ltr" className="font-mono">{agent.id}</bdi></span>}
                    {agent.summary.trim() && <span className="mt-0.5 line-clamp-2 wrap-anywhere text-xs font-normal text-muted-foreground"><bdi>{agent.summary}</bdi></span>}
                  </> })}
                </Button>
              </li>
            );
          })}
          {!visible.length && <li className="px-2 py-3 text-muted-foreground" role="status">
            {agents.length ? "No agents match your search." : "No Personal Agents are available."}
          </li>}
        </ul>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <span className="me-auto text-xs text-muted-foreground" role="status">{chosen.size} selected{atCapacity && " · Maximum reached"}</span>
          <Button type="button" variant="ghost" className="min-h-11" onClick={() => finish(null)}>Cancel</Button>
          <Button type="button" className="min-h-11" onClick={event => {
            if (!event.isTrusted) return;
            finish(agents.filter(agent => !agent.paused && chosen.has(agent.id)).map(({ id, name }) => ({ id, name })));
          }}>Use selection</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function pickChannelAgents({ agents, selected, signal }: PickOptions): Promise<AgentIdentity[] | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise(resolve => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    let settled = false;
    const abort = () => finish(null);
    function finish(result: AgentIdentity[] | null) {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", abort);
      queueMicrotask(() => {
        root.unmount();
        container.remove();
        resolve(signal.aborted ? null : result);
      });
    }
    signal.addEventListener("abort", abort, { once: true });
    root.render(<ChannelAgentSelection agents={agents} selected={selected} finish={finish} />);
  });
}
