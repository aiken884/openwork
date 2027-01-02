import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import type { Seed } from "@openwork/env";
import { enableOrganizationCapabilities } from "./organization-capabilities.ts";
import { denForAppWeb, signedInAppWeb } from "./signed-in-app-web.ts";

const cwd = resolve(import.meta.dirname, "../..");
const cli = "packages/cli/bin/openwork.mjs";

/** A new project followed by `openwork extensions dev`, and its author signed in to the app. */
export async function extensionDev(seed: Seed) {
  if (process.env.OPENWORK_EVAL_DEN_API_URL?.trim()) throw new Error("This proof requires a disposable Den.");
  const root = await realpath(await mkdtemp(seed.tmpPath("dev") + "-"));
  const project = join(root, "Reading notes");
  await promisify(execFile)(process.execPath, [cli, "extensions", "init", project, "--json"], { cwd });
  const { den, webPort } = await denForAppWeb(seed, { web: false, env: { DEN_DEPLOYMENT: "cloud" }, org: { name: "Book club" } });
  const organizationId = await enableOrganizationCapabilities(seed, den.admin, { openworkModules: true });

  function start(...args: string[]) {
    const child = spawn(process.execPath, [cli, "extensions", "dev", project, "--org", organizationId, "--json", ...args], {
      cwd, stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env, OPENWORK_CONFIG_DIR: join(root, ".openwork"), OPENWORK_API_KEY: "", OPENWORK_PROFILE: "",
        OPENWORK_API_URL: den.ref.apiUrl, OPENWORK_API_TOKEN: den.admin.token,
      },
    });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    const done = new Promise<number | null>(finish => child.once("exit", finish));
    return {
      done, read: () => output, stop: () => child.kill("SIGINT"),
      async said(event: string, times = 1) {
        for (let i = 0; i < 400; i++) {
          if (output.split(`"event":"${event}"`).length > times) return;
          if (child.exitCode !== null) break;
          await wait(50);
        }
        throw new Error("The command didn't report " + event + ". " + output);
      },
    };
  }

  async function begin() {
    const unapproved = start();
    await unapproved.done;
    const digest = unapproved.read().match(/--approve ([a-f0-9]{64})/)?.[1];
    if (!digest) throw new Error("The command didn't ask for a review. " + unapproved.read());
    const approved = start("--approve", digest);
    await approved.said("ready");
    return approved;
  }
  let session = await begin();

  const { app, workspace } = await signedInAppWeb(seed, {
    den, webPort, as: "admin", name: "extension-dev", workspacePath: seed.tmpPath("author"), engine: "v2", headless: true,
  });
  return {
    app, home: app.webUrl + "/workspace/" + encodeURIComponent(workspace.workspaceId) + "/session",
    said: (event: string, times?: number) => session.said(event, times),
    async edit(file: string, from: string, to: string) {
      const path = join(project, file);
      const source = await readFile(path, "utf8");
      if (!source.includes(from)) throw new Error(file + " doesn't contain " + from);
      await writeFile(path, source.replace(from, to));
    },
    async stop() {
      session.stop();
      return session.done;
    },
    async restart() {
      session = await begin();
    },
    async [Symbol.asyncDispose]() {
      session.stop();
      await session.done;
      await rm(root, { recursive: true, force: true });
    },
  };
}
