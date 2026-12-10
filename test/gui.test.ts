import { test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { readFileSync } from "node:fs"

const requireCjs = createRequire(import.meta.url)
const gui = requireCjs("../src/gui.cjs") as {
  default: { setup: (ctx: unknown) => void; main: (ctx: unknown) => void }
  AUTOWORKING_RPC: { id: string; methods: Record<string, unknown> }
}

test("gui.cjs loads in plain Node and exports setup/main + RPC contract", () => {
  assert.equal(typeof gui.default.setup, "function")
  assert.equal(typeof gui.default.main, "function")
  assert.equal(gui.AUTOWORKING_RPC.id, "auto-working")
  assert.deepEqual(Object.keys(gui.AUTOWORKING_RPC.methods), ["getSnapshot"])
})

test("gui.cjs registers panel, menu item, slash command and footer slot", () => {
  const source = readFileSync(new URL("../src/gui.cjs", import.meta.url), "utf8")
  assert.match(source, /gui\.Panel/)
  assert.match(source, /session\.panel/)
  assert.match(source, /name: 'autopanel'/)
  assert.match(source, /window\.bottom/)
  assert.match(source, /sendPrompt\('onay'\)/)
  // First refresh runs before host mount; only stop polling after having
  // been connected once (otherwise the panel sticks on "yükleniyor…").
  assert.match(source, /wasConnected/)
  // Panel must query its own session's location, not the server default.
  assert.match(source, /location: \{ directory \}/)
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
