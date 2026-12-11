import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile, access } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { changedTrackedFiles, diffSince, restoreFilesFrom, revertTo, untrackedFiles } from "../src/exec.ts"

const run = promisify(execFile)

async function makeRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "aw-exec-"))
  await run("git", ["init", "-q"], { cwd: dir })
  await run("git", ["config", "user.email", "t@t"], { cwd: dir })
  await run("git", ["config", "user.name", "t"], { cwd: dir })
  await writeFile(join(dir, "a.txt"), "v1\n")
  await run("git", ["add", "-A"], { cwd: dir })
  await run("git", ["commit", "-qm", "init"], { cwd: dir })
  return dir
}

async function head(dir: string): Promise<string> {
  const { stdout } = await run("git", ["rev-parse", "HEAD"], { cwd: dir })
  return stdout.trim()
}

test("diffSince includes untracked new files for the reviewer", async () => {
  const dir = await makeRepo()
  try {
    const sha = await head(dir)
    await writeFile(join(dir, "a.txt"), "v2\n")
    await writeFile(join(dir, "new.txt"), "brand new file\n")
    const diff = await diffSince(dir, sha)
    assert.match(diff, /v2/)
    assert.match(diff, /untracked: new\.txt/)
    assert.match(diff, /brand new file/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("diffSince does not read oversized untracked files into memory", async () => {
  const dir = await makeRepo()
  try {
    await writeFile(join(dir, "big.txt"), "x".repeat(1_100_000))
    const diff = await diffSince(dir, await head(dir))
    assert.match(diff, /too large/)
    assert.doesNotMatch(diff, /xxxx/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("restoreFilesFrom only restores listed files, preserving user edits elsewhere", async () => {
  const dir = await makeRepo()
  try {
    const sha = await head(dir)
    await writeFile(join(dir, "a.txt"), "worker change\n")
    await writeFile(join(dir, "user.txt"), "user work\n")
    await run("git", ["add", "user.txt"], { cwd: dir })
    await run("git", ["commit", "-qm", "user file"], { cwd: dir })
    await writeFile(join(dir, "user.txt"), "user edit unstaged\n")
    const changed = await changedTrackedFiles(dir, sha)
    assert.ok(changed.includes("a.txt"))
    await restoreFilesFrom(dir, sha, ["a.txt"])
    assert.equal(await readFile(join(dir, "a.txt"), "utf8"), "v1\n")
    assert.equal(await readFile(join(dir, "user.txt"), "utf8"), "user edit unstaged\n")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("revertTo restores tracked files and only removes candidate-created untracked files", async () => {
  const dir = await makeRepo()
  try {
    const sha = await head(dir)
    // User file exists at candidate start and must survive a revert.
    await writeFile(join(dir, "user.txt"), "keep me\n")
    const preserved = await untrackedFiles(dir)
    await writeFile(join(dir, "a.txt"), "worker change\n")
    await writeFile(join(dir, "worker.txt"), "worker file\n")
    const result = await revertTo(dir, sha, preserved)
    assert.equal(result.ok, true)
    assert.equal(await readFile(join(dir, "a.txt"), "utf8"), "v1\n")
    assert.equal(await readFile(join(dir, "user.txt"), "utf8"), "keep me\n")
    await assert.rejects(access(join(dir, "worker.txt")))
    // Worker file is quarantined, not destroyed.
    const quarantined = join(dir, ".auto-working", `reverted-${sha.slice(0, 8)}`, "worker.txt")
    assert.equal(await readFile(quarantined, "utf8"), "worker file\n")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
