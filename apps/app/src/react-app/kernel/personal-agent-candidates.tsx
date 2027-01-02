import type { ReactNode } from "react";
import fuzzysort from "fuzzysort";
import { t } from "@/i18n";
import { AgentFace } from "@/react-app/design-system/agent-face";

export type PersonalAgentMentionCandidate = {
  id: string;
  name: string;
  routineCount?: number;
  paused?: boolean;
};

export function filterPersonalAgentCandidates<T extends PersonalAgentMentionCandidate>(
  agents: readonly T[],
  query: string,
  limit = 4,
): T[] {
  const trimmed = query.trim();
  if (!trimmed) return agents.slice(0, limit);
  return fuzzysort.go(trimmed, agents, { keys: ["name"], limit }).map((entry) => entry.obj);
}

export function personalAgentIdentity(
  agent: PersonalAgentMentionCandidate,
  { label, showAvatar = true, wrapName, details }: { label: string; showAvatar?: boolean; wrapName?: boolean; details?: ReactNode },
) {
  return (
    <>
      {showAvatar && <AgentFace name={agent.name} size="sm" className="mt-0.5 size-4" />}
      <span className="min-w-0 flex-1">
        <span className={wrapName ? "block wrap-anywhere text-sm font-semibold" : "block truncate text-xs font-semibold"}>
          {wrapName ? <bdi>{agent.name}</bdi> : agent.name}
        </span>
        <span className="block truncate text-xs text-gray-10">
          {agent.paused ? t("agents.panel_admin_paused") : label}
        </span>
        {details}
      </span>
    </>
  );
}
