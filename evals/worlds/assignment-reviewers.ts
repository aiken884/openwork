import { z } from "zod";
import type { Seed } from "@openwork/env";
import { modelProbeFixture } from "../../ee/apps/headless-runner/scripts/model-probe-fixture.ts";
import type { ModelStep } from "./assignment-chats.ts";

const privateNote = "The private cut is named Nightingale.";
const privateAnswer = "Scratch notes stay here.";
const editorBrief = "Verify audio checks with the audio researcher.";
const researchBrief = "Use the rehearsal sheet for audio durations.";
const assignment = [
  { task: "recording check", recommend: "Which microphone check should we use?", verify: "How long should the microphone test last?",
    answer: "Record ten seconds, rehearsal sheet row 3.", done: "I added a ten-second microphone test from row 3." },
  { task: "final check", recommend: "What should we check on the export?", verify: "How much of the export should we play back?",
    answer: "Check the last five seconds, rehearsal sheet row 7.", done: "I added a five-second export check from row 7." },
];

type Member = Parameters<Seed["api"]>[0];
const request = z.object({
  instructions: z.string(), model: z.string(), tools: z.array(z.object({ name: z.string() })),
  input: z.array(z.object({ type: z.string().optional(), role: z.string().optional() }).loose()),
});
const identities = z.object({ agent: z.object({ id: z.string() }) });
const history = z.object({ turns: z.array(z.object({ status: z.string(), message: z.string(), reply: z.string().nullable() })) });

// Only the outside models are scripted. Each hop goes through the product's
// authenticated MCP endpoint, durable queue, and selected agent's own session.
export async function startReviewers(seed: Seed, denOrigin: string) {
  if (process.env.OPENWORK_EVAL_DEN_API_URL || !/^http:\/\/127\.0\.0\.1:\d+$/.test(denOrigin)) throw new Error("Local Den required.");
  let editor = "", researcher = "", alias = "";
  let starts = 0, forwards = 0, replies = 0, arrivals = 0, otherRuns = 0, accepted = 0;
  let isolated = true, scoped = true, privateCalls = 0;
  const sessions = new Set<string>();
  const release = Promise.withResolvers<void>();
  let readPrivate: () => Promise<z.infer<typeof history>> = async () => ({ turns: [] });
  const runner = await modelProbeFixture({
    protocol: "openai-responses", acceptKey: key => key.startsWith("ow_gw_"), mcpUrl: `${denOrigin}/mcp/agent`, answer: privateAnswer,
    async responseCall(body, session) {
      const { instructions, input, tools, model } = request.parse(body);
      const offered = (name: string) => tools.some(tool => tool.name === name);
      const last = input.at(-1);
      const prompt = JSON.stringify(input.findLast(item => item.role === "user"));
      const thread = JSON.stringify(input);
      scoped &&= model === alias;
      if (prompt.includes(privateNote)) {
        privateCalls++;
        scoped &&= !offered("message_peer") && !offered("reply_to_peer") && offered("request_agent_connector_access");
        return;
      }
      sessions.add(session);
      isolated &&= !thread.includes(privateNote) && !thread.includes("Draft five questions") && !thread.includes("Make a short checklist");
      scoped &&= !offered("request_agent_connector_access") && !offered("agent_remember") && !offered("create_app") &&
        offered("search_capabilities") && offered("execute_capability");
      if (last?.type === "function_call_output") {
        if (/\bmsg_[a-f0-9]{32}\b/.test(JSON.stringify(last))) accepted++;
        return;
      }
      const current = assignment.find(a => [a.recommend, a.verify, a.answer].some(t => prompt.includes(t)));
      if (!current) { otherRuns++; return; }
      const other = assignment.find(a => a !== current)!;
      isolated &&= ![other.recommend, other.verify, other.answer].some(t => thread.includes(t));
      if (instructions.includes(editorBrief) && prompt.includes(current.recommend) &&
          offered("message_peer") && prompt.includes(researcher)) {
        forwards++;
        return { name: "message_peer", input: { to: researcher, text: current.verify, requestId: "verify" } };
      }
      if (instructions.includes(researchBrief) && prompt.includes(current.verify) && offered("reply_to_peer")) {
        replies++;
        await release.promise;
        return { name: "reply_to_peer", input: { text: current.answer, requestId: "source" } };
      }
      if (instructions.includes(editorBrief) && prompt.includes(current.answer) && offered("reply_to_peer")) {
        isolated &&= thread.includes(current.recommend);
        replies++;
        return { name: "reply_to_peer", input: { text: `Verified: ${current.answer}`, requestId: "recommendation" } };
      }
      otherRuns++;
    },
  });
  const base = runner.providerUrl;
  const send = async (member: Member, path: string, data?: object) => {
    const result = await seed.api(member, path, data ? { method: "POST", body: JSON.stringify(data) } : {});
    if (!result.response.ok) throw new Error(`${path}: HTTP ${result.response.status}`);
    return result.body;
  };
  return {
    env: {
      DEN_HEADLESS_RUNNER_URL: runner.url, DEN_HEADLESS_RUNNER_TOKEN: "r".repeat(32),
      GATEWAY_ENABLED: "true", GATEWAY_PROXY_BASE_URL: base, GATEWAY_PUBLIC_BASE_URL: base, GATEWAY_EGRESS_ALLOWED_ORIGINS: base,
    },
    async prepare(admin: Member, teammate: Member) {
      const result = await send(admin, "/v1/inference-providers", {
        name: "Review model", providerId: "openai", modelIds: ["gpt-6-luna"], allMembers: true,
        settings: { upstreamBaseUrl: `${base}/v1` }, credential: { kind: "api_key", secret: crypto.randomUUID() },
      });
      const provider = z.object({ inferenceProvider: z.object({ models: z.array(z.object({ id: z.string(), upstreamModelId: z.string() })) }) }).parse(result);
      alias = provider.inferenceProvider.models.find(model => model.upstreamModelId === "gpt-6-luna")?.id ?? "";
      if (!alias) throw new Error("Missing local gateway model.");
      const create = async (member: Member, name: string, brief: string) =>
        identities.parse(await send(member, "/v1/personal-agents", { name, brief })).agent.id;
      editor = await create(admin, "Recording editor", editorBrief);
      researcher = await create(admin, "Audio researcher", researchBrief);
      await create(admin, "Caption reviewer", "Verify subtitle spelling.");
      await create(teammate, "Private designer", "Review layouts.");
      const path = `/v1/personal-agents/${editor}/standing-chat`;
      await send(admin, path, { clientMessageId: "private-cut", message: privateNote });
      readPrivate = async () => history.parse(await send(admin, path));
    },
    native({ messages, prompt, offered, toolCall }: ModelStep) {
      const context = JSON.stringify(messages);
      isolated &&= ![privateNote, privateAnswer, editorBrief, researchBrief].some(t => context.includes(t));
      if (messages.at(-1)?.role === "tool") return { delta: { content: "Sent to the recording editor." }, finish: "stop" };
      for (const a of assignment) {
        if (prompt.startsWith("Ask the most relevant Personal Agent") && prompt.includes(a.task) && offered("message_peer") && context.includes(editor)) {
          starts++;
          return toolCall("message_peer", { to: editor, text: a.recommend, requestId: "review" });
        }
        if (prompt.includes(`Verified: ${a.answer}`)) {
          arrivals++;
          return { delta: { content: a.done }, finish: "stop" };
        }
      }
    },
    finishResearch: () => release.resolve(),
    async privateIntact() {
      const { turns } = await readPrivate();
      return turns.length === 1 && turns[0].status === "succeeded" && turns[0].message === privateNote && turns[0].reply === privateAnswer;
    },
    activity: () => ({
      starts, forwards, replies, arrivals, accepted, otherRuns, privateCalls, isolated,
      scoped: scoped && runner.calls().every(call => call.authorized), agentSessions: sessions.size,
    }),
    async close() { release.resolve(); await runner.close(); },
  };
}
