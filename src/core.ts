/**
 * Pure logic for the auto-working plugin: state shapes, directive parsing,
 * candidate scoring, permission policy, measurement verdicts and learning.
 * No `@opencode/plugin` imports here so this module is unit-testable with
 * plain `node --test`.
 */

export type MissionStatus =
  | "idle"
  | "planning"
  | "awaiting_approval"
  | "running"
  | "blocked"
  | "awaiting_directive"
  | "stopped"

export type DirectiveDomain = "speed" | "quality" | "organization" | "general"

export interface DirectiveTarget {
  /** Metric name used in the trend series, e.g. "speedup". */
  metric: string
  comparator: "gte" | "lte"
  value: number
}

export interface Directive {
  id: string
  text: string
  domain: DirectiveDomain
  target: DirectiveTarget | null
  status: "active" | "achieved"
}

export type CandidateStatus = "queued" | "running" | "done" | "failed" | "reverted"

const METRIC_DENY =
  /\b(rm|sudo|curl|wget|chmod|chown|dd|kill|pkill|killall|shutdown|reboot|halt|poweroff|mkfs|fdisk|mv|cp|install|tee)\b|\bgit\s+(push|reset|clean|checkout|switch)\b|deploy/i

/**
 * Metric commands come from model output and are executed server-side, so
 * they get a conservative allowlist: one simple runner invocation, no
 * shell chaining/redirection/substitution, no destructive verbs. The
 * command is also shown verbatim in the approval summary.
 */
export function validateMetricCommand(cmd: string | null | undefined): { ok: boolean; reason: string } {
  if (!cmd || !cmd.trim()) return { ok: false, reason: "empty command" }
  const c = cmd.trim()
  if (c.length > 200) return { ok: false, reason: "command too long" }
  // A trailing stderr redirect to /dev/null is harmless and common.
  const noRedirect = c.replace(/\s*2>\/dev\/null\s*$/, "")
  // Scan metacharacters outside single quotes (grep patterns are quoted
  // literals); double quotes still reject on $, backtick or quote chars.
  const unquoted = noRedirect.replace(/'[^']*'/g, "''")
  if (/[;&|><`$"\n\r]/.test(unquoted) || unquoted.includes("$(")) {
    return { ok: false, reason: "shell chaining, redirection or substitution is not allowed" }
  }
  if (METRIC_DENY.test(unquoted)) return { ok: false, reason: "dangerous command rejected" }
  if (/(^|[\s/])(\.env(\.|$)|id_rsa|\.pem\b|credentials|\.ssh(\/|$))/.test(unquoted)) {
    return { ok: false, reason: "secret paths are not allowed in metric commands" }
  }
  const stripped = noRedirect.replace(/^(\/usr\/bin\/)?time\s+(-p\s+)?/, "")
  const first = stripped.split(/\s+/)[0] ?? ""
  const base = first.split("/").pop() ?? ""
  const allowed =
    /^(npm|pnpm|yarn|bun|node|go|cargo|pytest|python3?|make|grep|wc|uv)$/.test(base) ||
    first.startsWith("./")
  if (!allowed) return { ok: false, reason: `runner not allowlisted: ${first || "(none)"}` }
  return { ok: true, reason: "" }
}

export interface CandidateMetric {
  name: string
  /** "lower" is better (test duration), "higher" is better (throughput). */
  direction: "lower" | "higher"
  before: number | null
  after: number | null
  /** Shell command whose stdout's last number is the measured value. */
  command: string | null
}

export interface Candidate {
  id: string
  title: string
  domain: DirectiveDomain
  /** Short normalized summary of the approach; learning matches on this. */
  approach: string
  directiveIds: string[]
  impact: number
  effort: number
  risk: number
  status: CandidateStatus
  fixAttempts: number
  metric: CandidateMetric | null
  /** SHA the working tree was clean at when this candidate started. */
  startSHA: string | null
  /** Untracked files present at candidate start; revert must preserve them. */
  untrackedAtStart: string[]
  /** HEAD right after the worker turn; revert only if HEAD has not moved since. */
  endSHA: string | null
  /** Candidate started on a dirty tree by explicit user resume consent. */
  dirtyStart: boolean
  /** Tracked files already modified at candidate start; revert must not touch them. */
  trackedModifiedAtStart: string[]
  note: string
}

export interface LearningEntry {
  candidateID: string
  approach: string
  outcome: "success" | "failure"
  reason: string
  ts: number
}

export interface MetricPoint {
  ts: number
  name: string
  value: number
}

export interface MissionState {
  status: MissionStatus
  directives: Directive[]
  candidates: Candidate[]
  currentCandidateID: string | null
  iteration: number
  metrics: MetricPoint[]
  learning: LearningEntry[]
  blockedReason: string | null
  lastError: string | null
  /** Session that receives approval questions and notifications. */
  approvalSessionID: string | null
  /** Pending approval form id, so a reload can cancel the stale form. */
  pendingFormID: string | null
  /** Set by plugin cleanup; a fresh timestamp means "reload, not restart". */
  cleanShutdownAt: number | null
  /** Last planner raw output (truncated), kept for diagnosis. */
  lastPlannerOutput: string | null
  verifyCommands: string[]
  startedAt: number
  updatedAt: number
}

export type MissionSnapshot = MissionState

/**
 * Candidates to ship in a compact snapshot: the most recent 80 plus every
 * queued/running one (an old queued candidate must never vanish from the
 * queue view just because newer candidates were appended after it).
 */
export function compactCandidates(candidates: Candidate[]): Candidate[] {
  const recent = new Set(candidates.slice(-80).map((c) => c.id))
  return candidates.filter((c) => recent.has(c.id) || c.status === "queued" || c.status === "running")
}

/**
 * One-glance status card rendered into the approval session as an
 * instructions entry (the same channel /goal uses), so the state is visible
 * in normal chat without opening a panel.
 */
export function renderStatusCard(state: MissionState): string {
  const lines: string[] = []
  lines.push(`auto-working · ${state.status.toUpperCase()} · tur ${state.iteration}`)
  if (state.directives.length > 0) {
    const dirs = state.directives.map((d) => {
      if (!d.target) return `${d.text} [${d.status}]`
      const current = latestMetric(state, d.target.metric)
      return `${d.text} [${d.status}] (${d.target.metric}: ${current ?? "?"} / hedef ${d.target.comparator} ${d.target.value})`
    })
    lines.push(`Direktifler: ${dirs.join(" · ")}`)
  }
  const current = state.candidates.find((c) => c.id === state.currentCandidateID)
  lines.push(`Aktif aday: ${current ? current.title : "-"}`)
  const queued = state.candidates.filter((c) => c.status === "queued").length
  const last = [...state.candidates].reverse().find((c) => c.status === "done" || c.status === "reverted")
  lines.push(`Kuyruk: ${queued} aday${last ? ` · Son: ${last.title} (${last.status})` : ""}`)
  const metricNames = [...new Set(state.metrics.map((m) => m.name))]
  if (metricNames.length > 0) {
    lines.push(
      `Ölçüm: ${metricNames
        .map((n) => {
          const series = state.metrics.filter((m) => m.name === n).slice(-4).map((m) => m.value)
          return `${n}: ${series.join(" → ")}`
        })
        .join(" · ")}`,
    )
  }
  if (state.status === "awaiting_approval") {
    lines.push(`Onay bekleniyor: sohbete 'onay' yaz veya paneldeki Onayla'yı kullan.`)
  } else if (state.status === "blocked" && state.blockedReason) {
    lines.push(`Tıkandı: ${state.blockedReason}`)
  } else if (state.status === "stopped") {
    lines.push(`Durduruldu: /auto resume ile devam edebilirsin.`)
  } else if (state.status === "awaiting_directive") {
    lines.push(`Yeni yön bekleniyor: /auto add <yön> ile devam edebilirsin.`)
  }
  return lines.join("\n")
}

let counter = 0
function uid(prefix: string): string {
  counter += 1
  return `${prefix}-${Date.now().toString(36)}-${counter}`
}

export function emptyMission(now = Date.now()): MissionState {
  return {
    status: "idle",
    directives: [],
    candidates: [],
    currentCandidateID: null,
    iteration: 0,
    metrics: [],
    learning: [],
    blockedReason: null,
    lastError: null,
    approvalSessionID: null,
    pendingFormID: null,
    cleanShutdownAt: null,
    lastPlannerOutput: null,
    verifyCommands: [],
    startedAt: now,
    updatedAt: now,
  }
}

/** Turkish-aware lowercase: İ→i, I→ı (JS default lowercasing breaks both). */
export function trLower(s: string): string {
  return s
    .replace(/İ/g, "i")
    .replace(/I/g, "ı")
    .toLowerCase()
    .replace(/i̇/g, "i")
    .replace(/ı̇/g, "ı")
}

function domainOf(text: string): DirectiveDomain {
  const t = trLower(text)
  if (/hız|speed|perf|yavaş|slow|hizli|fast/.test(t)) return "speed"
  if (/düzen|organiz|klasör|dizin|yapılandır|restructure|refactor.*yapı/.test(t)) return "organization"
  if (/kalite|quality|test.*kapsam|coverage|lint|temiz kod|clean code/.test(t)) return "quality"
  return "general"
}

/** Deterministic target extraction: "5 kat" / "5x" / "5 katına". */
export function extractTarget(text: string): DirectiveTarget | null {
  const m = text.match(/(\d+(?:[.,]\d+)?)\s*(?:kat|x\b)/i)
  if (!m) return null
  const value = Number(m[1].replace(",", "."))
  if (!Number.isFinite(value) || value <= 0) return null
  return { metric: "speedup", comparator: "gte", value }
}

export function parseDirectives(text: string, now = Date.now()): Directive[] {
  // Protect decimal commas ("2,5 kat") from the separator split.
  const protectedText = text.replace(/(\d),(\d)/g, "$1\u0001$2")
  const parts = protectedText
    .split(/[,;\n]+/)
    .map((s) => s.trim().replace(/\u0001/g, ","))
    .filter(Boolean)
  const source = parts.length > 0 ? parts : [text.trim()].filter(Boolean)
  return source.map((part) => ({
    id: uid("dir"),
    text: part,
    domain: domainOf(part),
    target: extractTarget(part),
    status: "active" as const,
  }))
  void now
}

export function createMission(directiveText: string, now = Date.now()): MissionState {
  const state = emptyMission(now)
  state.directives = parseDirectives(directiveText, now)
  state.status = "planning"
  return state
}

/**
 * Server-side approval gate for the model-callable start tool: the user's
 * latest message in this session must explicitly ask for an auto mission
 * to be created/started, so the model can never launch one on its own.
 */
export function userRequestedAutoStart(text: string): boolean {
  const t = trLower(text)
  if (!/\bauto\b|auto-working|otonom/.test(t) && !t.includes("/auto")) return false
  if (t.includes("/auto")) return true
  return /\b(oluştur|başlat|kur|aç|çalıştır|kullan|yap)\b/.test(t)
}

const REMOVAL_VERB = /(kaldır|sil|remove|çıkar)/
const REMOVAL_NOUN = /(direktif|auto|yön|onu|şunu)/

/**
 * Intent gate for the model-callable remove tool: an explicit directive
 * removal request in the user's latest message.
 */
export function userRequestedDirectiveRemoval(text: string): boolean {
  const t = trLower(text)
  return REMOVAL_VERB.test(t) && REMOVAL_NOUN.test(t)
}

/**
 * If a chat answer is actually a removal instruction ("tamam kaldır",
 * "şu direktifi sil"), return the cleaned query instead of treating the
 * whole sentence as a new directive. Empty query means "remove the
 * question-like directives". Returns null for ordinary directive text.
 */
export function directiveRemovalQuery(text: string): string | null {
  const t = trLower(text).trim()
  const startsWithRemoval = /^(tamam\s+)?(kaldır|sil|remove|çıkar)\b/.test(t)
  if (!REMOVAL_VERB.test(t) || (!REMOVAL_NOUN.test(t) && !startsWithRemoval)) return null
  const filler = new Set([
    "tamam", "lütfen", "direktifi", "direktif", "direktifini", "auto", "auto-working",
    "kaldır", "sil", "remove", "çıkar", "onu", "şunu", "ikinci", "üçüncü", "ilgilidir",
  ])
  const query = t
    .split(/\s+/)
    .filter((w) => w && !filler.has(w))
    .join(" ")
    .trim()
  return query
}

/** Remove directives matching a query; empty query removes question-like ones. */
export function removeDirectivesByText(
  directives: Directive[],
  query: string,
): { kept: Directive[]; removed: Directive[] } {
  const q = trLower(query).trim()
  const matches = (d: Directive): boolean => {
    if (!q) return isQuestionLike(d.text)
    const hay = trLower(d.text)
    if (hay.includes(q)) return true
    return q.split(/\s+/).every((tok) => tok && hay.includes(tok))
  }
  return {
    kept: directives.filter((d) => !matches(d)),
    removed: directives.filter(matches),
  }
}

/** A chat question captured as a directive can never produce a candidate. */
export function isQuestionLike(text: string): boolean {
  return text.trim().endsWith("?")
}

/** Normalize an approach summary so learning matches are stable. */
export function approachKey(approach: string): string {
  return approach
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ")
}

function tokenOverlap(a: string, b: string): number {
  const sa = new Set(approachKey(a).split(" ").filter(Boolean))
  const sb = new Set(approachKey(b).split(" ").filter(Boolean))
  if (sa.size === 0 || sb.size === 0) return 0
  let shared = 0
  for (const t of sa) if (sb.has(t)) shared += 1
  return shared / Math.min(sa.size, sb.size)
}

/** A failed approach with high token overlap must not be retried. */
export function hasFailedSimilarApproach(candidate: Candidate, learning: LearningEntry[]): boolean {
  return learning.some(
    (e) => e.outcome === "failure" && tokenOverlap(e.approach, candidate.approach) >= 0.7,
  )
}

export function scoreCandidate(candidate: Candidate, learning: LearningEntry[]): number {
  let score = candidate.impact * 2 - candidate.effort - candidate.risk
  if (hasFailedSimilarApproach(candidate, learning)) score -= 100
  if (
    learning.some(
      (e) => e.outcome === "success" && tokenOverlap(e.approach, candidate.approach) >= 0.7,
    )
  ) {
    score += 2
  }
  return score
}

/** Rank queued candidates; called fresh every iteration (dynamic queue). */
export function rankQueue(state: MissionState): Candidate[] {
  return state.candidates
    .filter((c) => c.status === "queued" && !hasFailedSimilarApproach(c, state.learning))
    .map((c) => ({ c, score: scoreCandidate(c, state.learning) }))
    .sort((a, b) => b.score - a.score)
    .map((x) => x.c)
}

export function latestMetric(state: MissionState, name: string): number | null {
  for (let i = state.metrics.length - 1; i >= 0; i -= 1) {
    if (state.metrics[i].name === name) return state.metrics[i].value
  }
  return null
}

export function recordMetric(state: MissionState, name: string, value: number, ts = Date.now()): void {
  state.metrics.push({ ts, name, value })
  state.updatedAt = ts
}

/** Update directive statuses from current metric values. Returns newly achieved directives. */
export function refreshDirectiveProgress(state: MissionState): Directive[] {
  const newly: Directive[] = []
  for (const d of state.directives) {
    if (!d.target || d.status === "achieved") continue
    const current = latestMetric(state, d.target.metric)
    if (current === null) continue
    const hit = d.target.comparator === "gte" ? current >= d.target.value : current <= d.target.value
    if (hit) {
      d.status = "achieved"
      newly.push(d)
    }
  }
  return newly
}

export type CandidateVerdict =
  | { verdict: "pass"; reason: string }
  | { verdict: "fix"; reason: string }
  | { verdict: "revert"; reason: string }

/**
 * Decide a finished candidate. Measurable candidates must show a real
 * improvement; unmeasurable ones pass on verify + review alone. A missing
 * AFTER measurement (baseline existed, then vanished) is a fix: the worker
 * likely broke the metric. A missing BEFORE measurement means the plugin
 * never established a baseline (command rejected, or the measured
 * file/feature did not exist yet) — that must not loop fix→revert on a
 * worker who cannot change how the plugin measures, so it passes on
 * verify + review alone.
 */
export function evaluateCandidate(input: {
  verifyOk: boolean
  reviewOk: boolean
  metric: CandidateMetric | null
}): CandidateVerdict {
  if (!input.verifyOk) return { verdict: "fix", reason: "verification commands failed" }
  if (!input.reviewOk) return { verdict: "fix", reason: "reviewer reported findings" }
  const m = input.metric
  if (m && m.before !== null && m.after === null) {
    return { verdict: "fix", reason: `metric ${m.name} after measurement missing (${m.before} -> null)` }
  }
  if (m && m.before !== null && m.after !== null) {
    if (m.direction === "lower" && m.after >= m.before)
      return { verdict: "revert", reason: `metric ${m.name} did not improve (${m.before} -> ${m.after})` }
    if (m.direction === "higher" && m.after <= m.before)
      return { verdict: "revert", reason: `metric ${m.name} did not improve (${m.before} -> ${m.after})` }
  }
  return { verdict: "pass", reason: "verification, review and (if measurable) metric all pass" }
}

/** Stable dedupe key for identical notifications (reload duplicates). */
export function notifyDedupeKey(sessionID: string, text: string): string {
  let hash = 0x811c9dc5
  const input = `${sessionID}:${text}`
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, "0")
}

/** Default total attempts for a child session (mirrors core provider retries). */
export const DEFAULT_CHILD_ATTEMPTS = 9

/**
 * Backoff between child attempts: exponential from 2s capped at 60s, but at
 * least a provider-supplied retry-after (capped at 30s so a multi-hour quota
 * window still surfaces as blocked instead of hanging the mission).
 */
export function retryDelayMs(attempt: number, retryAfterMs?: number | null): number {
  const exp = Math.min(2000 * 2 ** Math.max(0, attempt - 1), 60_000)
  const ra = retryAfterMs && retryAfterMs > 0 ? Math.min(retryAfterMs, 30_000) : 0
  return Math.max(exp, ra)
}

/** Same-error loop guard: identical normalized errors back to back. */
export function isStuck(errors: string[]): boolean {
  if (errors.length < 3) return false
  const norm = (s: string) => trLower(s).trim().replace(/\s+/g, " ").slice(0, 200)
  const last = errors.slice(-3).map(norm)
  return last[0] === last[1] && last[1] === last[2]
}

export type PermissionEffect = "allow" | "deny" | "ask"

const DENY_PATTERNS: { re: RegExp; reason: string }[] = [
  { re: /\bgit\s+push\b/, reason: "git push is never autonomous" },
  { re: /\b(deploy|vercel\b.*deploy|netlify\s+deploy|kubectl\s+apply|helm\s+upgrade|serverless\s+deploy|sls\s+deploy)\b/, reason: "deploys are never autonomous" },
  { re: /\brm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r/, reason: "recursive force delete is denied" },
  { re: /\bsudo\b/, reason: "sudo is denied" },
  { re: /(^|[\s/])\.env(\.|$|\s)|id_rsa|\.pem\b|credentials|~\/\.ssh\//, reason: "secret files are denied" },
]

const SECRET_RESOURCE = /(^|[\s/])\.env(\.|$|\s)|id_rsa|\.pem$|credentials|\.ssh\//

const ALLOW_SHELL: RegExp[] = [
  /\bgit\s+(add|commit|status|diff|log|rev-parse|rev-list|show|branch)\b/,
  /\b(npm|pnpm|yarn|bun)\s+(test|run\s+(lint|test|check|typecheck|build))\b/,
  /\b(go\s+test|cargo\s+(test|check|build)|pytest|python3?\s+-m\s+pytest|make\s+(test|check|lint|build))\b/,
  /\b(tsc|eslint|prettier|biome|ruff|golangci-lint)\b/,
  /\b(ls|cat|head|tail|grep|rg|find|wc|pwd|stat|file|echo)\b/,
  /\buv\s+run\b/,
  /\bnode\s+[\w./-]+\.(mjs|cjs|js|ts)\b/,
  /\bpython3?\s+[\w./-]+\.py\b/,
]

/**
 * Deterministic permission policy (spec: edit/shell-test/commit free;
 * push/deploy/rm/sudo/secrets denied; everything else asks a human).
 */
export function decidePermission(input: {
  action: string
  resources: readonly string[]
}): { effect: PermissionEffect; reason: string } {
  // ASCII lowercase on purpose: deny patterns are English keywords
  // (GIT PUSH, ID_RSA) where trLower's I→ı mapping would break matching.
  const text = input.resources.join(" ").toLowerCase()
  const action = input.action.toLowerCase()

  if (SECRET_RESOURCE.test(text)) return { effect: "deny", reason: "secret file access is denied" }

  for (const p of DENY_PATTERNS) {
    if (p.re.test(text)) return { effect: "deny", reason: p.reason }
  }

  if (["read", "edit", "write", "grep", "glob", "list"].includes(action)) {
    return { effect: "allow", reason: "code read/edit is free in auto-working" }
  }

  if (action === "shell" || action === "bash" || action === "external_directory") {
    // Allowlist matches are substring-based, so a chained command could
    // smuggle a second command past them. Only auto-allow single simple
    // invocations (quoted literals and a trailing 2>/dev/null aside);
    // anything chained still asks a human.
    const unquoted = text.replace(/'[^']*'/g, "''").replace(/\s*2>\/dev\/null\s*$/, "")
    const chained = /[;&|><`$]/.test(unquoted) || unquoted.includes("$(")
    if (!chained && ALLOW_SHELL.some((re) => re.test(text))) {
      return { effect: "allow", reason: "test/lint/build/git-read commands are free" }
    }
    return { effect: "ask", reason: "unclassified shell command needs human approval" }
  }

  return { effect: "ask", reason: "unclassified action needs human approval" }
}

export interface VerifyDetectionInput {
  optionCommands?: string[] | null
  agentsMdText?: string | null
  packageScripts?: Record<string, string> | null
  presentFiles?: string[]
}

/**
 * Verification command precedence: plugin options > AGENTS.md > auto-detect.
 * Returns at most four commands, test first.
 */
export function detectVerifyCommands(input: VerifyDetectionInput): string[] {
  if (input.optionCommands && input.optionCommands.length > 0) {
    return input.optionCommands.slice(0, 4)
  }
  const fromAgents: string[] = []
  if (input.agentsMdText) {
    const spans = input.agentsMdText.match(/`([^`]+)`/g) ?? []
    for (const raw of spans) {
      const cmd = raw.slice(1, -1).trim()
      // Only plausible runner invocations count. Docs often mention test
      // file globs (test/browser-*.mjs) in backticks; those are not commands.
      const startsWithRunner = /^(npm|pnpm|yarn|bun|make|go|cargo|pytest|python3?|node)\b/.test(cmd)
      if (
        startsWithRunner &&
        !cmd.includes("*") &&
        /\b(test|lint|check|typecheck|build)\b/.test(cmd) &&
        cmd.length <= 120
      ) {
        fromAgents.push(cmd)
      }
    }
  }

  const out: string[] = []
  const files = new Set(input.presentFiles ?? [])
  const scripts = input.packageScripts ?? {}
  if (files.has("package.json")) {
    const runner = files.has("pnpm-lock.yaml")
      ? "pnpm"
      : files.has("bun.lockb") || files.has("bun.lock")
        ? "bun"
        : files.has("yarn.lock")
          ? "yarn"
          : "npm"
    if (scripts.test) out.push(runner === "npm" ? "npm test" : `${runner} test`)
    if (scripts.lint) out.push(runner === "npm" ? "npm run lint" : `${runner} lint`)
    if (scripts.typecheck) out.push(runner === "npm" ? "npm run typecheck" : `${runner} typecheck`)
    if (scripts.build) out.push(runner === "npm" ? "npm run build" : `${runner} build`)
  }
  if (files.has("go.mod")) out.push("go test ./...")
  if (files.has("Cargo.toml")) out.push("cargo test")
  if (files.has("pyproject.toml") || files.has("pytest.ini") || files.has("setup.cfg")) out.push("pytest")
  if (files.has("Makefile") && out.length === 0) out.push("make test")

  // Deterministic package test script first, then AGENTS.md commands,
  // then the remaining detected commands.
  const pkgTest = out.find((c) => /(^|\s)test($|\s)/.test(c) && !c.includes("lint"))
  const merged = [...(pkgTest ? [pkgTest] : []), ...fromAgents, ...out]
  return [...new Set(merged)].slice(0, 4)
}

/** Extract candidate objects a planner/worker model returned as JSON. */
export function parseCandidates(text: string): Candidate[] {
  const match = text.match(/```json\s*([\s\S]*?)```/) ?? text.match(/(\[\s*\{[\s\S]*\}\s*\])/)
  if (!match) return []
  let raw: unknown
  try {
    raw = JSON.parse(match[1])
  } catch {
    return []
  }
  if (!Array.isArray(raw)) return []
  const out: Candidate[] = []
  for (const item of raw) {
    if (!item || typeof item !== "object") continue
    const o = item as Record<string, unknown>
    const title = typeof o.title === "string" ? o.title : ""
    if (!title) continue
    const num = (v: unknown, dflt: number) => (typeof v === "number" && Number.isFinite(v) ? v : dflt)
    const domainRaw = typeof o.domain === "string" ? o.domain : "general"
    const domain: DirectiveDomain =
      domainRaw === "speed" || domainRaw === "quality" || domainRaw === "organization" ? domainRaw : "general"
    out.push({
      id: uid("cand"),
      title,
      domain,
      approach: typeof o.approach === "string" && o.approach ? o.approach : title,
      directiveIds: Array.isArray(o.directiveIds) ? o.directiveIds.filter((x): x is string => typeof x === "string") : [],
      impact: clampScore(num(o.impact, 3)),
      effort: clampScore(num(o.effort, 3)),
      risk: clampScore(num(o.risk, 3)),
      status: "queued",
      fixAttempts: 0,
      untrackedAtStart: [],
      endSHA: null,
      dirtyStart: false,
      trackedModifiedAtStart: [],
      metric: parseMetric(o.metric),
      startSHA: null,
      note: typeof o.note === "string" ? o.note : "",
    })
  }
  return out
}

/**
 * Extract the last assistant text from a session message list. The exact
 * message shape is server-version dependent, so this walks defensively:
 * prefer messages whose role is "assistant", collect `text`/`content`
 * string fields recursively.
 */
export function extractTextByRole(messages: unknown[], role: string, fromIndex = 0): string {
  const collect = (node: unknown, out: string[]): void => {
    if (typeof node === "string") return
    if (Array.isArray(node)) {
      for (const item of node) collect(item, out)
      return
    }
    if (node && typeof node === "object") {
      const obj = node as Record<string, unknown>
      const type = typeof obj.type === "string" ? obj.type : ""
      if (type === "text" && typeof obj.text === "string") out.push(obj.text)
      for (const [key, value] of Object.entries(obj)) {
        if (key === "content" && typeof value === "string") {
          out.push(value)
          continue
        }
        if (key === "text" && typeof value === "string") {
          // Typed text parts were already pushed above; payload-style
          // messages carry their text only here.
          if (type !== "text") out.push(value)
          continue
        }
        collect(value, out)
      }
    }
  }
  const roleOf = (m: unknown): string => {
    if (!m || typeof m !== "object") return ""
    const o = m as Record<string, unknown>
    if (typeof o.role === "string") return o.role
    // Real SessionMessageInfo shape: discriminated by `type`
    // ("user" | "assistant" | "system" | ...), text under payload/content.
    if (
      typeof o.type === "string" &&
      ["user", "assistant", "system", "synthetic", "compaction"].includes(o.type)
    ) {
      return o.type
    }
    const info = o.info as Record<string, unknown> | undefined
    if (info && typeof info.role === "string") return info.role
    return ""
  }
  let sawRole = false
  for (let i = messages.length - 1; i >= Math.max(0, fromIndex); i -= 1) {
    if (roleOf(messages[i]) !== role) continue
    sawRole = true
    const out: string[] = []
    collect(messages[i], out)
    const joined = out.join("\n").trim()
    if (joined) return joined
  }
  // An assistant turn that exists but produced no text (e.g. provider
  // error) must not fall back to echoing the user's prompt.
  if (sawRole || role !== "assistant") return ""
  const out: string[] = []
  collect(messages.slice(Math.max(0, fromIndex)), out)
  return out.join("\n").trim()
}

export function extractAssistantText(messages: unknown[]): string {
  return extractTextByRole(messages, "assistant")
}

/** True when a real user message (not one of our own prompts) appears in the slice. */
export function hasExternalUserMessage(
  messages: unknown[],
  ownPromptTexts: ReadonlySet<string>,
): boolean {
  for (const m of messages) {
    const text = extractTextByRole([m], "user").trim()
    if (text && !ownPromptTexts.has(text)) return true
  }
  return false
}

/**
 * Assistant text belonging to our own prompt(s) in an in-place session.
 * If the user steered/redirected mid-turn (a user message that is not one
 * of our prompts), the outcome is inconclusive: return "" so the caller
 * retries instead of mistaking the user's thread for worker success.
 */
export function extractTurnText(messages: unknown[], ownPromptTexts: ReadonlySet<string>): string {
  const roleOf = (m: unknown): string => {
    if (!m || typeof m !== "object") return ""
    const o = m as Record<string, unknown>
    if (typeof o.role === "string") return o.role
    if (
      typeof o.type === "string" &&
      ["user", "assistant", "system", "synthetic", "compaction"].includes(o.type)
    ) {
      return o.type
    }
    const info = o.info as Record<string, unknown> | undefined
    if (info && typeof info.role === "string") return info.role
    return ""
  }
  let sawOwnPrompt = false
  for (const m of messages) {
    if (roleOf(m) !== "user") continue
    const text = extractTextByRole([m], "user").trim()
    if (ownPromptTexts.has(text)) {
      sawOwnPrompt = true
    } else if (sawOwnPrompt) {
      return ""
    }
  }
  return extractTextByRole(messages, "assistant")
}

const APPROVE_WORDS = ["onay", "onayla", "onaylıyorum", "approve", "evet", "devam", "başlat", "baslat", "yes", "ok"]
const REJECT_WORDS = ["iptal", "reddet", "reddediyorum", "cancel", "hayır", "hayir", "dur "]

/** Parse a short human approval/rejection reply (polling fallback path). */
export function parseApprovalAnswer(text: string): "approve" | "reject" | null {
  const t = ` ${trLower(text).trim()} `
  if (REJECT_WORDS.some((w) => t.includes(w))) return "reject"
  if (APPROVE_WORDS.some((w) => t.includes(` ${w}`) || t.includes(` ${w} `))) return "approve"
  return null
}

function clampScore(n: number): number {
  return Math.min(5, Math.max(1, Math.round(n)))
}

function parseMetric(v: unknown): CandidateMetric | null {
  if (!v || typeof v !== "object") return null
  const o = v as Record<string, unknown>
  if (typeof o.name !== "string" || !o.name) return null
  return {
    name: o.name,
    direction: o.direction === "higher" ? "higher" : "lower",
    before: typeof o.before === "number" ? o.before : null,
    after: typeof o.after === "number" ? o.after : null,
    command: typeof o.command === "string" && o.command ? o.command : null,
  }
}
