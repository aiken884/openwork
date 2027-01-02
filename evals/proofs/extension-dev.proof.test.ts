import { spec } from "@openwork/testkit";
import { expect } from "vitest";
import { extensionDev } from "../worlds/extension-dev.ts";

const test = spec.world(extensionDev, {
  timeout: 360_000, resources: { surfaces: ["appWeb"], services: ["den"] },
});
const ready = { timeoutMs: 45_000 };
const button = (label: string) => ({ role: "button" as const, label });

test("an author sees each saved file in the running app, on the notebook they have open", async ({ world, step, user, evidence }) => {
  const note = "Read the preface";
  await step("before: the author opens a notebook in their own test copy", async () => {
    await user.resizeViewport({ width: 1180, height: 800, deviceScaleFactor: 1 });
    await user.navigate(world.home);
    await user.see({ text: "Reading notes" }, ready);
    await user.see({ text: "Test" });
    await user.click({ text: "Reading notes" });
    await user.type({ label: "Notebook name" }, "Spring books");
    await user.click(button("New notebook"));
    await user.see({ label: "New note" }, ready);
    await user.type({ label: "New note" }, note);
    await user.click(button("Save note"));
    await user.see({ text: "Saved notes · 1" }, ready);
    await user.screenshot();
  });
  await step("after: a saved file changes the open notebook without a refresh, and its note stays", async () => {
    const started = Date.now();
    await world.edit("editor.tsx", "Saved notes · {rows.length}", "Book notes · {rows.length}");
    await user.see({ text: "Book notes · 1" }, ready);
    const seconds = (Date.now() - started) / 1000;
    await user.see({ text: "Spring books" });
    await user.see({ text: note });
    evidence.recordAssertionEvidence("A saved file shows in the open page within 5 seconds", seconds.toFixed(1) + " seconds", seconds < 5);
    expect(seconds).toBeLessThan(5);
    await user.screenshot();
  });
  await step("a mistake leaves the last working version on the page", async () => {
    await world.edit("editor.tsx", "Book notes · {rows.length}", "Book notes · {rows.length");
    await world.said("not_updated");
    await user.see({ text: "Book notes · 1" });
    await world.edit("editor.tsx", "Book notes · {rows.length", "Club notes · {rows.length}");
    await user.see({ text: "Club notes · 1" }, ready);
  });
  await step("an unsaved note waits for the author to choose Update", async () => {
    await user.type({ label: "New note" }, "Ask about the ending");
    await world.edit("editor.tsx", "Club notes · {rows.length}", "Our notes · {rows.length}");
    await user.see({ text: "Reading notes (test) has an update. Anything unsaved on this page will be lost." }, ready);
    await user.see({ text: "Unsaved note" }, ready);
    await user.screenshot();
    await user.click(button("Update Reading notes (test)"));
    await user.see({ text: "Our notes · 1" }, ready);
  });
  await step("stopping removes the test copy, and its records return next time", async () => {
    const code = await world.stop();
    evidence.recordAssertionEvidence("The command stops cleanly", "Exit code " + code, code === 0);
    expect(code).toBe(0);
    await world.said("removed");
    await user.see({ text: "What do you need done?" }, ready);
    await user.notSee({ text: "Reading notes" });
    await world.restart();
    await user.navigate(world.home);
    await user.see({ text: "Reading notes" }, ready);
    await user.click({ text: "Reading notes" });
    await user.see(button("Open Spring books"), ready);
    await user.click(button("Open Spring books"));
    await user.see({ text: note }, ready);
    await user.screenshot();
  });
});
