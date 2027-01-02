import { spec } from "@openwork/testkit";
import { expect } from "vitest";
import { assignmentReviewers } from "../worlds/assignment-chats.ts";

const test = spec.world(assignmentReviewers, {
  timeout: 420_000, needs: { placement: "local", env: ["WORKERD_BIN", "NODE_PATH"] },
  resources: { surfaces: ["appWeb"], services: ["den", "mock"] },
});

test("a member asks two Personal Agents to verify a recommendation in the original chat", async ({ world, user, probe, step, evidence }) => {
  const { reviewers } = world;
  const wait = { timeoutMs: 40_000 };
  const button = (label: string) => ({ role: "button" as const, label });
  const office = async () => {
    await user.see({ text: "Swarm Office" }, wait);
    await user.click({ text: "Swarm Office" });
    await user.see({ text: "Interview guide" }, wait);
  };
  const choose = async (title: string) => {
    await user.see(button(`Choose agents: ${title}`), wait);
    await user.click(button(`Choose agents: ${title}`));
    await user.see({ text: "Choose Personal Agents" }, wait);
    await user.notSee({ text: "Private designer" });
    for (const label of [/Recording editor/, /Audio researcher/, /Caption reviewer/]) {
      await user.click({ role: "checkbox", label });
    }
    await user.see({ text: "3 selected" }, wait);
  };

  await step("before: the editor has a private conversation and two assignments have separate chats", async () => {
    await user.resizeViewport({ width: 1320, height: 1050, deviceScaleFactor: 1 });
    for (const [title, answer] of [["Interview guide", /Echo: Draft five questions/], ["Launch checklist", /Echo: Make a short checklist/]] as const) {
      await office();
      await user.click(button(`Start chat: ${title}`));
      await user.see(button("Start chat"), wait);
      await user.click(button("Start chat"));
      await user.see({ text: answer }, wait);
    }
    await office();
    await user.see({ text: /2\/2 started · 2 idle/ }, wait);
    await probe.eventually(reviewers.privateIntact, { within: 15_000, label: "the editor’s private reply", until: ready => ready });
    const { privateCalls, starts, scoped } = reviewers.activity();
    const count = await world.count();
    const ok = privateCalls === 1 && scoped && count === 2 && starts === 0;
    evidence.recordAssertionEvidence("Private work started without team messaging", `${count} assignment chats, ${privateCalls} private reply, ${starts} team requests.`, ok);
    expect(ok).toBe(true);
    await user.screenshot();
  });

  await step("the picker omits another member’s private agent and selection alone sends nothing", async () => {
    await choose("Interview guide");
    await user.screenshot();
    await user.click(button("Use selection"));
    await user.see(button("Ask agents: Interview guide"), wait);
    await user.click(button("Ask agents: Interview guide"));
    await user.see({ text: "Verified Personal Agents" }, wait);
    await user.see(button("Allow messages"), wait);
    await user.screenshot();
    await user.click(button("Cancel"));
    await user.see({ text: "Chat messaging cancelled." }, wait);
    const { starts, forwards, replies } = reviewers.activity();
    const total = starts + forwards + replies;
    evidence.recordAssertionEvidence("The member can decline the exact team", `Three invited agents, one excluded, ${total} messages sent after cancellation.`, total === 0);
    expect(total).toBe(0);
  });

  await step("after: the editor asks the researcher and the sourced answer reaches the original interview chat", async () => {
    await user.click(button("Ask agents: Interview guide"));
    await user.see(button("Allow messages"), wait);
    await user.click(button("Allow messages"));
    await user.see(button("Stop messaging: Interview guide"), wait);
    await probe.eventually(reviewers.activity, { within: 40_000, label: "the researcher receives the editor’s question", until: a => a.replies === 1 });
    await user.see({ text: "Recording editor to Audio researcher" }, wait);
    await user.screenshot();
    await user.click(button("Open chat: Interview guide"));
    await user.see({ text: /Echo: Draft five questions/ }, wait);
    const pending = reviewers.activity().arrivals === 0;
    reviewers.finishResearch();
    await user.see({ text: /I added a ten-second microphone test from row 3/ }, wait);
    await probe.eventually(reviewers.activity, { within: 15_000, label: "both replies acknowledged", until: a => a.accepted === 3 });
    const a = reviewers.activity();
    const ok = pending && a.starts === 1 && a.forwards === 1 && a.replies === 2 && a.arrivals === 1 && !a.otherRuns && a.scoped && a.isolated;
    evidence.recordAssertionEvidence("Only the addressed agents worked while the member left the exchange",
      `${a.starts + a.forwards} questions, ${a.replies} replies, ${a.arrivals} answer in the original chat, ${a.otherRuns} other runs.`, ok);
    expect(ok).toBe(true);
    await user.screenshot();
  });

  await step("after reload: both replies keep their authors and Stop leaves the original conversations intact", async () => {
    await user.reload();
    await office();
    await user.see({ text: "Interviewer to Recording editor" }, wait);
    await user.see({ text: "Audio researcher replied to Recording editor" }, wait);
    await user.see({ text: "Recording editor replied to Interviewer" }, wait);
    await user.see({ text: /· Replied/ }, wait);
    await user.notSee({ text: /Scratch notes stay here|private cut is named/ });
    await user.click(button("Stop messaging: Interview guide"));
    await user.see({ text: "Messaging stopped" }, wait);
    const [count, intact, other] = await Promise.all([world.count(), reviewers.privateIntact(), world.count("teammate")]);
    const { starts } = reviewers.activity();
    const ok = count === 2 && intact && other === 0 && starts === 1;
    evidence.recordAssertionEvidence("Reopening did not resend the question or change the editor’s private chat",
      `${count} original chats, ${other} teammate chats, ${starts} initial request. Private history unchanged: ${intact}.`, ok);
    expect(ok).toBe(true);
    await user.screenshot();
  });

  await step("the same reviewers work on the launch checklist with a fresh history", async () => {
    await choose("Launch checklist");
    await user.click(button("Use selection"));
    await user.see(button("Ask agents: Launch checklist"), wait);
    await user.click(button("Ask agents: Launch checklist"));
    await user.see(button("Allow messages"), wait);
    await user.click(button("Allow messages"));
    await user.see({ text: "Recording editor replied to Producer" }, wait);
    await user.click(button("Open chat: Launch checklist"));
    await user.see({ text: /I added a five-second export check from row 7/ }, wait);
    await user.notSee({ text: /ten-second microphone test|private cut is named/ });
    await probe.eventually(reviewers.activity, { within: 15_000, label: "reviewers finished both assignments", until: a => a.accepted === 6 });
    const a = reviewers.activity();
    const ok = a.arrivals === 2 && a.agentSessions === 4 && a.scoped && a.isolated && !a.otherRuns && a.starts === 2 &&
      a.forwards === 2 && a.replies === 4 && a.privateCalls === 1 && await reviewers.privateIntact();
    evidence.recordAssertionEvidence("Each assignment has a separate history for each agent",
      `${a.agentSessions} separate agent histories, ${a.arrivals} answers. No private or unrelated content crossed assignments: ${a.isolated}.`, ok);
    expect(ok).toBe(true);
    await user.screenshot();
  });
});
