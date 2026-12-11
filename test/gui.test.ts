import { test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { readFileSync } from "node:fs"

const requireCjs = createRequire(import.meta.url)
const gui = requireCjs("../dist/gui-experimental.cjs") as {
  default: { setup: (ctx: unknown) => void; main: (ctx: unknown) => void }
  AUTOWORKING_RPC: { id: string; methods: Record<string, unknown> }
}

test("gui.cjs loads in plain Node and exports setup/main + RPC contract", () => {
  assert.equal(typeof gui.default.setup, "function")
  assert.equal(typeof gui.default.main, "function")
  assert.equal(gui.AUTOWORKING_RPC.id, "auto-working")
  assert.deepEqual(Object.keys(gui.AUTOWORKING_RPC.methods), ["getSnapshot", "clearSession"])
})

test("gui is chat-first: composer pill + slash command, no side panel", () => {
  const source = readFileSync(new URL("../dist/gui-experimental.cjs", import.meta.url), "utf8")
  assert.match(source, /ComposerPill/)
  assert.match(source, /name: 'autopanel'/)
  assert.match(source, /promptCmd\('onay'\)/)
  // Location-scoped snapshot: panel/pill must query their own session's project.
  assert.match(source, /location: \{ directory \}/)
  // Blocked must read as "tıkandı" (with reason), never a vague "bekliyor".
  assert.match(source, /auto · tıkandı/)
  // Tab switches must fetch that session immediately, not wait for poll.
  assert.match(source, /void fetchFor\(input\?\.session\)/)
  assert.match(source, /failAt/)
  assert.match(source, /new Map\(cache\)/)
  assert.match(source, /shortReason/)
  assert.match(source, /Tıkandı: \$\{String\(s\.blockedReason\)/)
  assert.match(source, /İptal et \(temizle\)/)
  assert.match(source, /clearSession/)
  // clearSession must be location-routed like getSnapshot, or it clears
  // the server-default location's runner instead of this session's mission.
  assert.match(source, /clearSession\([\s\S]*?location: \{ directory: input\.session\.directory \}/)
  assert.match(source, /input\?\.session\?\.id !== s\.approvalSessionID/)
  assert.match(source, /Tıkandı:/)
  assert.doesNotMatch(source, /auto · bekliyor/)
  // No side panel, menu launcher or bottom strip any more.
  assert.doesNotMatch(source, /ctx\.add\(gui\.Panel/)
  assert.doesNotMatch(source, /menu: 'session\.panel'/)
  assert.doesNotMatch(source, /window\.bottom/)
})

test("gui setup is a no-op without ctx.add (host without GUI APIs)", () => {
  gui.default.setup({})
  gui.default.setup({ add: () => {} })
})

test("gui main logs without throwing", () => {
  const lines: string[] = []
  gui.default.main({ log: { write: (_level: string, msg: string) => lines.push(msg) } })
  assert.equal(lines.length, 1)
})
