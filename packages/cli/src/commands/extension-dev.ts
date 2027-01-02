import { extensionChange, extensionDigest, isTestCopy, testCopyId, verifyExtensionRelease, type ExtensionAudience, type ExtensionSourcePin } from "#extension-schema"
import { watch } from "node:fs"
import { resolve } from "node:path"
import { setTimeout as pause } from "node:timers/promises"
import { api, ApiError } from "../api.ts"
import { resolveSession } from "../config.ts"
import { oneArg } from "../context.ts"
import { sameAudience } from "../extension-audience.ts"
import { loadExtension } from "../extension-source.ts"
import { CliError } from "../io.ts"
import { capabilities, catalog, confirmedRevision, path, privileges, put, type ChangeContext } from "./extensions.ts"

const SETTLE_MS = 150
const ignored = /(^|[\\/])(node_modules|\.[^\\/]*)([\\/]|$)/
type Installed = Pick<ExtensionSourcePin, "digest" | "revision" | "audienceRevision">

async function testCopy(directory: string, memberId: string) {
  const { release: source, digest } = await loadExtension(directory, "build")
  if (isTestCopy(source.id)) throw new CliError("invalid_extension", "Choose an extension ID that doesn't end in -test- and six characters. Test copies use that ending.")
  if (!source.client || source.backend) {
    throw new CliError("unsupported_extension", "This command tries an extension that has a page and no backend.json or model behavior. Build and install a release to try this one.")
  }
  const id = await testCopyId(source.id, memberId)
  if (id.length > 64) throw new CliError("invalid_extension", "Shorten the extension ID to 52 characters or fewer to try it.")
  const release = await verifyExtensionRelease({ ...source, id, name: source.name.slice(0, 83).trimEnd() + " (test)" })
  return { source, sourceDigest: digest, release, digest: await extensionDigest(release), access: capabilities(release, [], []) }
}
type Copy = Awaited<ReturnType<typeof testCopy>>

/** Keep the signed-in member's own copy of an extension in step with a local project until they stop. */
export async function dev(context: ChangeContext) {
  const { io, flags, json } = context
  const directory = resolve(oneArg(context, "extension directory"))
  const { session, data: { organizationId, memberId, installations } } = await catalog(context)
  let copy = await testCopy(directory, memberId)
  const { id, name } = copy.release
  const audience: ExtensionAudience = { mode: "members", members: [memberId] }
  const say = (event: string, message: string, details: object = {}) => {
    io.out(json ? JSON.stringify({ event, id, ...details, message }) : message)
  }
  const current = () => ({ ...resolveSession(io, flags), orgId: session.orgId })

  function own(pins: readonly ExtensionSourcePin[]): Installed | undefined {
    const pin = pins.find(entry => entry.id === id)
    if (pin && !sameAudience(pin.audience, audience)) {
      throw new CliError("audience_changed", "Other people can open this test copy, so it can't follow your files. Remove it first. " + removal(pin))
    }
    return pin
  }
  const removal = (pin: Installed) => "openwork extensions remove " + id + " --org " + organizationId + " --approve " + pin.digest

  let installed = own(installations)
  let confirmed = true
  const review = [
    copy.source.name + " (" + copy.source.id + " " + copy.source.version + ") in " + organizationId,
    ...privileges(copy.release).lines,
    "Release digest  " + copy.sourceDigest,
    "While this command runs, every file saved in " + directory + " runs in your signed-in OpenWork without another review.",
    "Only you get this test copy. It keeps its own records, apart from any installed version.",
  ].join("\n")
  if (flags.dryRun) return say("review", review, { digest: copy.sourceDigest, access: [...copy.access], dryRun: true })

  async function approved(question: string, digest: string) {
    if (flags.devApproval === digest) return true
    return io.interactive && !json && await io.confirm(question)
  }
  if (!json) io.out(review)
  if (!await approved("Try changes from this folder?", copy.sourceDigest)) {
    throw new CliError("approval_required", "Nothing was installed. Review the project, then pass --approve " + copy.sourceDigest + ".")
  }

  async function publish(next: Copy) {
    if (!confirmed) installed = own((await catalog(context)).data.installations)
    const pin = installed
    confirmed = false
    const expectedRevision = pin?.revision ?? 0
    const reply = await put(context, current(), path, extensionChange.parse({
      organizationId, id, expectedRevision, expectedAudienceRevision: pin?.audienceRevision, approvedDigest: next.digest, release: next.release,
      ...(!pin && { audience }),
    })).catch(error => {
      if (!(error instanceof CliError) || error.code !== "conflict") throw error
      installed = undefined
      throw new CliError("conflict", "This test copy was changed or removed somewhere else, such as in another terminal. Check openwork extensions list, then run this command again.")
    })
    const revision = confirmedRevision(reply, "revision", expectedRevision, pin?.digest === next.digest)
    installed = { digest: next.digest, revision, audienceRevision: pin?.audienceRevision ?? 1 }
    confirmed = true
  }

  const controller = new AbortController()
  const { signal } = controller
  const stop = () => controller.abort()
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const
  for (const name of signals) process.on(name, stop)
  let changed = false
  const watcher = watch(directory, { recursive: true }, (_, file) => { if (!file || !ignored.test(file)) changed = true })
  watcher.on("error", () => {
    say("unwatched", "This folder can't be followed any more. Check that it still exists.")
    stop()
  })

  async function update() {
    const next = await testCopy(directory, memberId)
    if (next.digest === copy.digest && installed?.digest === next.digest) return
    if (next.release.id !== id) throw new CliError("id_changed", "The extension ID changed. Stop and run this command again to try it under the new ID.")
    const added = [...next.access].filter(key => !copy.access.has(key))
    if (added.length && !await approved("This version also asks for " + added.join(", ") + ". Allow it?", next.sourceDigest)) {
      throw new CliError("approval_required", "This version also asks for " + added.join(", ") + ". To allow it, run this command again with --approve " + next.sourceDigest + ".")
    }
    await publish(next)
    copy = next
    say("updated", "Updated at " + new Date().toLocaleTimeString() + ".", { version: next.release.version, digest: next.sourceDigest })
  }

  try {
    await publish(copy)
    say("ready", "Ready. Open OpenWork to see " + name + ". Each file you save shows up there. Press Ctrl+C to stop.",
      { version: copy.release.version, digest: copy.sourceDigest })
    while (!signal.aborted) {
      await pause(SETTLE_MS)
      if (!changed) continue
      changed = false
      try {
        await update()
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") break
        if (!(error instanceof CliError) || error.code === "conflict") throw error
        say("not_updated", "Not updated. " + error.message + " Your last working version is still running.", { error: error.code })
      }
    }
  } finally {
    watcher.close()
    for (const name of signals) process.off(name, stop)
    if (installed) await remove(installed)
  }

  async function remove(pin: Installed) {
    try {
      await api(io, current(), "PUT", path, extensionChange.parse({
        organizationId, id, expectedRevision: pin.revision, approvedDigest: pin.digest, release: null,
      }))
      say("removed", "Stopped. Your test copy is removed and its records are kept for next time.")
    } catch (error) {
      const reason = error instanceof ApiError && error.needsRecentSignIn ? "Removing it needs a recent sign-in." : "It couldn't be removed."
      say("kept", "Stopped. Your test copy is still in OpenWork. " + reason + " Run: " + removal(pin))
    }
  }
}
