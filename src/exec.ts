import { execFile } from "node:child_process"
import { readFile, rm } from "node:fs/promises"
import { join } from "node:path"

export interface ExecResult {
  ok: boolean
  stdout: string
  stderr: string
  code: number | null
}

function run(file: string, args: string[], cwd: string, timeoutMs: number): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(file, args, { cwd, timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err && typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : err ? 1 : 0
      resolve({ ok: !err, stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), code })
    })
  })
}

/** Run a shell command string (verification/metric commands come from local config/detection). */
export function runShell(command: string, cwd: string, timeoutMs = 10 * 60_000): Promise<ExecResult> {
  return run("sh", ["-c", command], cwd, timeoutMs)
}

export function git(cwd: string, args: string[], timeoutMs = 60_000): Promise<ExecResult> {
  return run("git", args, cwd, timeoutMs)
}

export async function isGitRepo(cwd: string): Promise<boolean> {
  const r = await git(cwd, ["rev-parse", "--is-inside-work-tree"])
  return r.ok && r.stdout.trim() === "true"
}

export async function headSHA(cwd: string): Promise<string | null> {
  const r = await git(cwd, ["rev-parse", "HEAD"])
  return r.ok ? r.stdout.trim() || null : null
}

/** Empty string means a clean tree. Throws nothing; errors surface as non-empty output. */
export async function workingTreeStatus(cwd: string): Promise<string> {
  const r = await git(cwd, ["status", "--porcelain"])
  return r.ok ? r.stdout : `git status failed: ${r.stderr.trim()}`
}

/** Untracked files (excluding plugin-owned state), relative paths. */
export async function untrackedFiles(cwd: string): Promise<string[]> {
  const r = await git(cwd, ["ls-files", "--others", "--exclude-standard"])
  if (!r.ok) return []
  return r.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith(".auto-working/") && !l.startsWith("AUTO_MISSION"))
}

export async function diffSince(cwd: string, sha: string | null): Promise<string> {
  const parts: string[] = []
  if (sha) {
    const r = await git(cwd, ["diff", `${sha}..HEAD`, "--", "."])
    const unstaged = await git(cwd, ["diff", "HEAD", "--", "."])
    parts.push(r.stdout, unstaged.stdout)
  } else {
    const r = await git(cwd, ["diff", "HEAD", "--", "."])
    parts.push(r.stdout)
  }
  // Reviewer must also see brand-new files, which git diff never shows.
  const untracked = await untrackedFiles(cwd)
  for (const file of untracked.slice(0, 20)) {
    try {
      const content = await readFile(join(cwd, file), "utf8")
      parts.push(`\n--- untracked: ${file} ---\n${content.slice(0, 20_000)}`)
    } catch {
      parts.push(`\n--- untracked: ${file} (unreadable/binary) ---`)
    }
  }
  return parts.filter(Boolean).join("\n")
}

/**
 * Restore sha, removing only untracked files that did not exist at
 * candidate start. A blanket `git clean -fd` could delete files the user
 * created in another session while the candidate was running.
 */
export async function revertTo(
  cwd: string,
  sha: string,
  preserveUntracked: string[] = [],
): Promise<ExecResult> {
  const reset = await git(cwd, ["reset", "--hard", sha])
  if (!reset.ok) return reset
  const preserve = new Set(preserveUntracked)
  const now = await untrackedFiles(cwd)
  for (const file of now) {
    if (preserve.has(file)) continue
    await rm(join(cwd, file), { force: true }).catch(() => {})
  }
  return { ok: true, stdout: "", stderr: "", code: 0 }
}

export async function commitAll(cwd: string, message: string): Promise<ExecResult> {
  // Never commit plugin-owned state files, even if an earlier version of
  // the mission left them tracked (info/exclude does not untrack files).
  const add = await git(cwd, ["add", "-A", "--", ".", ":!.auto-working", ":!AUTO_MISSION.md", ":!AUTO_MISSION-*.md"])
  if (!add.ok) return add
  const status = await workingTreeStatus(cwd)
  if (!status.trim()) return { ok: true, stdout: "nothing to commit", stderr: "", code: 0 }
  return git(cwd, ["commit", "-m", message])
}

/** Parse the last number in a command's stdout as a metric value. */
export function lastNumber(text: string): number | null {
  const matches = text.match(/-?\d+(?:[.,]\d+)?/g)
  if (!matches || matches.length === 0) return null
  const value = Number(matches[matches.length - 1].replace(",", "."))
  return Number.isFinite(value) ? value : null
}
