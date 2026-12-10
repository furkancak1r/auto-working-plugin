import { test } from "node:test"
import assert from "node:assert/strict"
import { createMission, recordMetric } from "../src/core.ts"
import { renderMissionMarkdown } from "../src/render.ts"
import { lastNumber } from "../src/exec.ts"

test("renderMissionMarkdown shows directives, metrics and learning failures", () => {
  const state = createMission("5 kat hızlansın", 1000)
  recordMetric(state, "speedup", 2.5, 2000)
  state.learning.push({
    candidateID: "c1",
    approach: "cache config at load",
    outcome: "failure",
    reason: "stale values",
    ts: 3000,
  })
  const md = renderMissionMarkdown(state)
  assert.match(md, /5 kat hızlansın/)
  assert.match(md, /speedup: 2\.5/)
  assert.match(md, /TEKRAR DENEME: cache config at load/)
})

test("lastNumber extracts the trailing metric value", () => {
  assert.equal(lastNumber("duration: 12.5s\n"), 12.5)
  assert.equal(lastNumber("no numbers here"), null)
  assert.equal(lastNumber("1.5\n2,5\n"), 2.5)
})
