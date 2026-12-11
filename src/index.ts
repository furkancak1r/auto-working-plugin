import { Plugin } from "@opencode/plugin"
import { AutoWorking } from "./rpc.ts"
import {
  compactCandidates,
  createMission,
  decidePermission,
  directiveRemovalQuery,
  detectVerifyCommands,
  emptyMission,
  evaluateCandidate,
  extractAssistantText,
  extractTextByRole,
  extractTurnText,
  hasExternalUserMessage,
  isQuestionLike,
  isStuck,
  latestMetric,
  notifyDedupeKey,
  parseApprovalAnswer,
  parseCandidates,
  parseDirectives,
  rankQueue,
  recordMetric,
  removeDirectivesByText,
  renderStatusCard,
  retryDelayMs,
  trLower,
  userRequestedAutoStart,
  userRequestedDirectiveRemoval,
  validateMetricCommand,
  DEFAULT_CHILD_ATTEMPTS,
  refreshDirectiveProgress,
  type Candidate,
  type MissionState,
} from "./core.ts"
import {
  changedTrackedFiles,
  commitAll,
  diffSince,
  git,
  headSHA,
  isGitRepo,
  lastNumber,
  quarantineUntracked,
  restoreFilesFrom,
  revertTo,
  runShell,
  untrackedFiles,
  workingTreeStatus,
} from "./exec.ts"
import { renderMissionMarkdown } from "./render.ts"
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

const WORKER_SYSTEM = `You are an auto-working worker. Implement exactly the single assigned improvement candidate. Do not expand scope. Never push, deploy, delete recursively, use sudo, or touch secret files. Run the verification commands you are given when asked. End with a short summary: changed files, commands run and their results, and any measured value you observed.`

const REVIEWER_SYSTEM = `You are an auto-working reviewer. You are read-only: never edit files or run mutating commands. Review the diff you are given for correctness, regressions, and scope creep against the candidate title. Your first line must be exactly APPROVE or FINDINGS. If FINDINGS, follow with short bullet points.`

interface FormApiLike {
  create(input: { sessionID: string; title: string; fields: unknown[] }): Promise<{ id: string }>
  get(input: { sessionID: string; formID: string }): Promise<{
    state: { status: string; answer?: Record<string, unknown>; message?: string }
  }>
  cancel?: (input: { sessionID: string; formID: string; message?: string }) => Promise<void>
  reply?: (input: {
    sessionID: string
    formID: string
    answer: Record<string, unknown>
  }) => Promise<void>
  list?: (input: { sessionID: string }) => Promise<Array<{ id: string }>>
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms))

export default Plugin.define({
  id: "auto-working",
  async setup(ctx) {
    const directory = String(ctx.location.directory)
    const options = (ctx.options ?? {}) as {
      verifyCommands?: unknown
      maxFixAttempts?: unknown
      maxChildAttempts?: unknown
    }
    const optionVerify = Array.isArray(options.verifyCommands)
      ? options.verifyCommands.filter((x): x is string => typeof x === "string" && x.length > 0)
      : null
    const maxFixAttempts =
      typeof options.maxFixAttempts === "number" && options.maxFixAttempts >= 1
        ? Math.floor(options.maxFixAttempts)
        : 3
    const maxChildAttempts =
      typeof options.maxChildAttempts === "number" && options.maxChildAttempts >= 1
        ? Math.floor(options.maxChildAttempts)
        : DEFAULT_CHILD_ATTEMPTS

    // One mission per chat session. Runners are created lazily per session;
    // a location-wide lock serializes iteration execution across sessions
    // so two missions in the same tree never work at the same time.
    let emitChanged: (() => Promise<void>) | null = null
    const runners = new Map<string, ReturnType<typeof makeRunner>>()
    const childOwner = new Map<string, string>()
    let locationLockTail: Promise<void> = Promise.resolve()
    async function acquireLocationLock(): Promise<() => void> {
      let release!: () => void
      const next = new Promise<void>((resolve) => {
        release = resolve
      })
      const prev = locationLockTail
      locationLockTail = prev.then(() => next)
      await prev
      return release
    }

    function makeRunner(sessionID: string) {
    const storageKey = `mission:${directory}:${sessionID}`
    const legacyStorageKey = `mission:${directory}`
    const safeSessionID = sessionID.replace(/[^A-Za-z0-9_-]/g, "_")
    // Backup lives outside the project: an in-repo state file that ends up
    // tracked makes every persist dirty the tree and blocks candidate
    // selection. In-repo legacy backups remain readable as a fallback.
    const backupDir = join(homedir(), ".local", "share", "opencode", "auto-working")
    const backupFile = join(backupDir, `${notifyDedupeKey(directory, "::backup")}-${safeSessionID}.json`)
    const legacyBackupFile = join(directory, ".auto-working", "state.json")
    const legacySessionBackupFile = join(directory, ".auto-working", `state-${safeSessionID}.json`)

    let state: MissionState = emptyMission()
    let stopRequested = false
    let loopPromise: Promise<void> | null = null
    let approvalSessionID: string | null = sessionID
    let lastStatusCard: string | null = null
    let currentChildID: string | null = null
    let currentChildInPlace = false
    const childSessionIDs = new Set<string>()
    let pendingForm: { api: FormApiLike; sessionID: string; formID: string } | null = null
    let recentErrors: string[] = []
    let autoResume = false
    let resumeFromVerifyCandidateID: string | null = null
    let allowDirtyStart = false
    let loadPromise: Promise<void> | null = null

    function snapshot(compact = false) {
      const latest: Record<string, number> = {}
      for (const name of new Set(state.metrics.map((m) => m.name))) {
        const v = latestMetric(state, name)
        if (v !== null) latest[name] = v
      }
      return {
        ...state,
        // Compact snapshots (GUI/TUI polling) ship only recent history so a
        // long-running mission's payload stays small; full snapshots remain
        // available for API diagnostics.
        ...(compact
          ? {
              candidates: compactCandidates(state.candidates),
              learning: state.learning.slice(-50),
              metrics: state.metrics.slice(-300),
            }
          : {}),
        // Closure value wins: it is set by every /auto command in this
        // instance even when the persisted field predates that fix.
        approvalSessionID: approvalSessionID ?? state.approvalSessionID,
        queueCandidateIDs: rankQueue(state).map((c) => c.id),
        latestMetrics: latest,
      }
    }

    async function persist(): Promise<void> {
      state.updatedAt = Date.now()
      state.approvalSessionID = sessionID
      // Bound state growth over very long missions: ranking and planner
      // prompts only ever consult recent failures.
      if (state.learning.length > 300) state.learning = state.learning.slice(-300)
      // A pristine idle runner (created by a snapshot peek) must not write
      // state files into the project just by being queried.
      const pristine =
        state.status === "idle" &&
        state.directives.length === 0 &&
        state.candidates.length === 0 &&
        state.iteration === 0
      if (!pristine) {
        try {
          await ctx.storage.set(storageKey, state as never)
        } catch {
          // File backup below is the fallback if storage is unavailable.
        }
        try {
          await mkdir(backupDir, { recursive: true })
          await writeFile(backupFile, JSON.stringify(state, null, 2), "utf8")
        } catch {
          // best effort
        }
      }
      if (state.directives.length > 0) {
        try {
          await writeFile(
            join(directory, `AUTO_MISSION-${safeSessionID.slice(-8)}.md`),
            renderMissionMarkdown(state),
            "utf8",
          )
        } catch {
          // best effort
        }
      }
      // Keep a goal-like status card in the approval session's instructions
      // so the state is visible in normal chat, not only in panels.
      const cardTarget = approvalSessionID ?? state.approvalSessionID
      if (cardTarget && state.directives.length > 0) {
        const card = renderStatusCard(state)
        if (card !== lastStatusCard) {
          lastStatusCard = card
          try {
            await ctx.session.instructions.entry.put({
              sessionID: cardTarget as never,
              key: "auto-working",
              value: card,
            })
          } catch {
            // best effort; panels and AUTO_MISSION.md still show the state
          }
        }
      }
      try {
        await emitChanged?.()
      } catch {
        // subscribers are live-only; a missed emit is fine
      }
    }

    async function load(): Promise<void> {
      let loaded: unknown
      try {
        loaded = await ctx.storage.get(storageKey)
      } catch {
        loaded = undefined
      }
      if (!loaded) {
        try {
          loaded = JSON.parse(await readFile(backupFile, "utf8")) as unknown
        } catch {
          loaded = undefined
        }
      }
      if (!loaded) {
        try {
          loaded = JSON.parse(await readFile(legacySessionBackupFile, "utf8")) as unknown
        } catch {
          loaded = undefined
        }
      }
      if (!loaded) {
        // Legacy per-location state (pre per-session binding): adopt only
        // when this session owns it (recorded approval session, or it holds
        // the pending approval form from that mission).
        let legacy: unknown
        try {
          legacy = await ctx.storage.get(legacyStorageKey)
        } catch {
          legacy = undefined
        }
        if (!legacy) {
          try {
            legacy = JSON.parse(await readFile(legacyBackupFile, "utf8")) as unknown
          } catch {
            legacy = undefined
          }
        }
        if (legacy && typeof legacy === "object") {
          const l = legacy as MissionState
          let adopt = l.approvalSessionID === sessionID
          if (!adopt && l.pendingFormID) {
            adopt = await sessionHasForm(sessionID, l.pendingFormID)
          }
          if (adopt) loaded = legacy
        }
      }
      if (loaded && typeof loaded === "object") {
        const candidate = loaded as MissionState
        if (typeof candidate.status === "string" && Array.isArray(candidate.directives)) {
          state = { ...emptyMission(candidate.startedAt ?? Date.now()), ...candidate }
          approvalSessionID = sessionID
          state.approvalSessionID = sessionID
          const wasActive = ["planning", "awaiting_approval", "running"].includes(state.status)
          // Missions blocked by the old restart-ask behavior also self-resume.
          const restartBlocked =
            state.status === "blocked" && !!state.blockedReason?.includes("Servis yeniden başladı")
          state.cleanShutdownAt = null
          if (wasActive || restartBlocked) {
            // Active missions restart themselves after plugin reloads AND
            // service restarts (user directive). A running candidate resumes
            // at verification, keeping the worker's already-applied changes
            // in the tree. Explicitly stopped missions and missions blocked
            // for a cause (dirty tree, planner failure) are untouched.
            autoResume = true
            if (restartBlocked) {
              state.status =
                state.candidates.length > 0 ? "running" : "planning"
              state.blockedReason = null
            }
            if (state.status === "awaiting_approval" && state.candidates.length === 0) {
              // Empty plan from a failed planner must be replanned, not re-asked.
              state.status = "planning"
            }
            if (state.status === "running") {
              const current = state.candidates.find((c) => c.status === "running")
              if (current) resumeFromVerifyCandidateID = current.id
            }
          } else if (
            state.status === "blocked" &&
            state.blockedReason?.includes("yeni aday bulunamadı") &&
            state.candidates.some((c) => c.status === "queued")
          ) {
            // Inconsistent persisted state (blocked for "no candidate" while
            // the queue is non-empty, e.g. written by a previous instance
            // racing a reload): heal on load and keep working.
            state.status = "running"
            state.blockedReason = null
            autoResume = true
            const current = state.candidates.find((c) => c.status === "running")
            if (current) resumeFromVerifyCandidateID = current.id
          }
        }
      }
    }

    function isMissionFileLine(line: string): boolean {
      return line.includes("AUTO_MISSION") || line.includes(".auto-working/")
    }

    function treeDirtyIgnoringMissionFiles(statusText: string): boolean {
      return statusText
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !isMissionFileLine(l)).length > 0
    }

    async function ensureMissionIgnored(): Promise<void> {
      // Local-only exclusion via .git/info/exclude: never dirties the tree
      // and never touches the user's tracked .gitignore.
      try {
        const r = await git(directory, ["rev-parse", "--git-path", "info/exclude"])
        if (!r.ok) return
        const excludePath = join(directory, r.stdout.trim())
        let current = ""
        try {
          current = await readFile(excludePath, "utf8")
        } catch {
          current = ""
        }
        const lines = current.split("\n").map((l) => l.trim())
        const wanted = [".auto-working/", "AUTO_MISSION.md", "AUTO_MISSION-*.md"].filter(
          (w) => !lines.includes(w),
        )
        if (wanted.length > 0) {
          const sep = current === "" || current.endsWith("\n") ? "" : "\n"
          await writeFile(excludePath, `${current}${sep}${wanted.join("\n")}\n`, "utf8")
        }
      } catch {
        // best effort
      }
    }

    async function notify(text: string, announce = false): Promise<void> {
      // Routine progress is card-only: a synthetic message starts a full
      // model turn in the approval session (phantom "Working" with no real
      // progress). Only questions that need the human announce in chat.
      if (!announce) return
      if (!approvalSessionID) return
      // Reload can briefly run two instances; suppress identical repeats
      // within 30s. One ledger key per session (no unbounded key growth).
      const dedupeKey = `notify:${approvalSessionID}`
      const hash = notifyDedupeKey(approvalSessionID, text)
      try {
        const prev = (await ctx.storage.get(dedupeKey)) as { h?: unknown; t?: unknown } | undefined
        const now = Date.now()
        if (prev && prev.h === hash && typeof prev.t === "number" && now - prev.t < 30_000) return
        await ctx.storage.set(dedupeKey, { h: hash, t: now } as never)
      } catch {
        // storage unavailable: notify anyway
      }
      try {
        await ctx.session.synthetic({ sessionID: approvalSessionID as never, text: `[auto-working] ${text}` })
      } catch {
        // session may be gone; panel still shows the state
      }
    }

    /** Phone push for moments that need a human (approval / blocked). */
    async function pushNotify(body: string): Promise<void> {
      const sid = approvalSessionID ?? state.approvalSessionID
      if (!sid) return
      try {
        const push = (
          ctx as unknown as {
            experimental?: {
              push?: { send?: (input: Record<string, unknown>) => Promise<void> }
            }
          }
        ).experimental?.push
        await push?.send?.({ id: `auto-working-${sid}`, sessionID: sid, body, attention: true })
      } catch {
        // no phone registered / push unavailable: chat card still shows it
      }
    }

    async function sessionMessages(sessionID: string): Promise<unknown[]> {
      try {
        return (await ctx.session.context({ sessionID: sessionID as never })) as unknown[]
      } catch {
        return []
      }
    }

    function formApi(): FormApiLike | null {
      const raw = (ctx.session as unknown as { form?: FormApiLike }).form
      return raw && typeof raw.create === "function" && typeof raw.get === "function" ? raw : null
    }

    async function sessionHasForm(sid: string, formID: string): Promise<boolean> {
      try {
        const api = formApi()
        if (!api?.list) return false
        const forms = await api.list({ sessionID: sid })
        return forms.some((f) => f.id === formID)
      } catch {
        return false
      }
    }

    /**
     * Ask the human a question in the approval session. Uses a form when the
     * host exposes one (newer hosts); otherwise falls back to a synthetic
     * prompt and polling for the next user reply in that session.
     */
    async function askHuman(question: string, mode: "approval" | "text"): Promise<string | null> {
      if (!approvalSessionID) return null
      const sessionID = approvalSessionID
      await pushNotify(
        mode === "approval" ? "auto-working plan onayı bekliyor" : "auto-working bir soru sordu",
      )

      const api = formApi()
      if (api) {
        try {
          const fields =
            mode === "approval"
              ? [
                  { key: "approve", type: "boolean", title: "Planı onaylıyor musun?", required: true },
                  { key: "note", type: "string", title: "Not (opsiyonel)", required: false },
                ]
              : [{ key: "answer", type: "string", title: question, required: true }]
          const baselineMessages = await sessionMessages(sessionID)
          const baselineCount = baselineMessages.length
          const baselineLastUser = extractTextByRole(baselineMessages, "user").trim()
          const form = await api.create({ sessionID, title: "auto-working", fields })
          pendingForm = { api, sessionID, formID: form.id }
          state.pendingFormID = form.id
          await persist()
          await notify(
            mode === "approval"
              ? "Onay formu açıldı. Form görünmezse sohbete 'onay' yazman yeterli."
              : "Soru soruldu. Form görünmezse cevabını sohbete yazabilirsin.",
            true,
          )
          // Settle via reply first (cancel alone left orphan pending forms
          // on some hosts); fall back to cancel.
          const settlePending = async (answer: Record<string, unknown>) => {
            pendingForm = null; state.pendingFormID = null
            try {
              await api.reply?.({ sessionID, formID: form.id, answer })
            } catch {
              try {
                await api.cancel?.({ sessionID, formID: form.id, message: "sohbetten cevaplandı" })
              } catch {
                // already settled
              }
            }
          }
          while (!stopRequested) {
            const detail = await api.get({ sessionID, formID: form.id })
            if (detail.state.status === "answered") {
              pendingForm = null; state.pendingFormID = null
              const answer = detail.state.answer ?? {}
              if (mode === "approval") return answer.approve === true ? "onay" : "iptal"
              const value = answer.answer
              return typeof value === "string" && value.trim() ? value.trim() : "devam"
            }
            if (detail.state.status === "cancelled") {
              pendingForm = null; state.pendingFormID = null
              return mode === "approval" ? "iptal" : null
            }
            // Dual channel: some clients (OpenCode Desktop) do not render
            // plugin forms. Accept the answer from chat as well.
            const messages = await sessionMessages(sessionID)
            const chatText = extractTextByRole(messages, "user", baselineCount).trim()
            if (chatText && chatText !== baselineLastUser) {
              if (mode === "text") {
                await settlePending({ answer: chatText })
                return chatText
              }
              const parsed = parseApprovalAnswer(chatText)
              if (parsed) {
                await settlePending({ approve: parsed === "approve" })
                return parsed === "approve" ? "onay" : "iptal"
              }
            }
            await delay(1500)
          }
          pendingForm = null; state.pendingFormID = null
          return null
        } catch {
          // fall through to the polling path
        }
      }

      const beforeMessages = await sessionMessages(sessionID)
      const baselineCount = beforeMessages.length
      await notify(question, true)
      let remindedFor = ""
      while (!stopRequested) {
        const messages = await sessionMessages(sessionID)
        const text = extractTextByRole(messages, "user", baselineCount).trim()
        if (text) {
          if (mode === "text") return text
          const parsed = parseApprovalAnswer(text)
          if (parsed === "approve") return "onay"
          if (parsed === "reject") return "iptal"
          if (text !== remindedFor) {
            remindedFor = text
            await notify("Onay için 'onay', durdurmak için 'iptal' yazman yeterli.", true)
          }
        }
        await delay(1500)
      }
      return null
    }

    /** Surface a child turn's provider/tool error instead of an empty reply. */
    function findChildError(
      messages: unknown[],
    ): { message: string; retryAfterMs: number | null } | null {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const m = messages[i] as Record<string, unknown> | null
        if (!m || typeof m !== "object") continue
        const failed = m.finish === "error" || m.outcome === "failed"
        const err = m.error as
          | { type?: unknown; message?: unknown; retryAfterMs?: unknown }
          | undefined
        if (failed && err && typeof err.message === "string" && err.message) {
          const type = typeof err.type === "string" ? `${err.type}: ` : ""
          return {
            message: `${type}${err.message}`,
            retryAfterMs: typeof err.retryAfterMs === "number" ? err.retryAfterMs : null,
          }
        }
      }
      return null
    }

    /**
     * Run a model turn. Default: a throwaway child session. With
     * `inPlace`, the turn runs in the approval session itself so the user
     * sees the work live in normal chat and can steer/stop it there;
     * only that turn's messages are read back.
     */
    async function runChild(
      agent: string,
      title: string,
      promptText: string,
      opts?: { inPlace?: boolean },
    ): Promise<string> {
      const inPlace = !!opts?.inPlace && !!approvalSessionID
      let childID = ""
      if (inPlace) {
        childID = approvalSessionID as string
      } else {
        const child = await ctx.session.create({ title: `auto: ${title}`, agent })
        childID = String((child as { id?: unknown }).id ?? "")
        if (!childID) return ""
      }
      currentChildID = childID
      currentChildInPlace = inPlace
      childSessionIDs.add(childID)
      childOwner.set(childID, sessionID)
      try {
        let lastError: string | null = null
        const ownPrompts: string[] = []
        for (let attempt = 1; attempt <= maxChildAttempts; attempt += 1) {
          const attemptPrompt =
            attempt === 1
              ? promptText
              : `Continue the same task. Previous attempt failed (${lastError ?? "empty response"}). Complete it and reply exactly as originally requested.`
          ownPrompts.push(attemptPrompt)
          await ctx.session.prompt({
            sessionID: childID as never,
            text: attemptPrompt,
            // In the user's own chat a queued prompt runs as its own turn
            // after theirs, instead of steering into (and mangling) it.
            ...(inPlace ? { delivery: "queue" as const } : {}),
          })
          await ctx.session.wait({ sessionID: childID as never })
          await delay(300)
          const messagesAll = await sessionMessages(childID)
          // Locate our prompt by text instead of a numeric baseline: context
          // compaction during a long turn can shrink/replace the message
          // list, which would invalidate an index-based slice.
          let sliced = messagesAll
          if (inPlace) {
            let startIdx = 0
            for (let i = messagesAll.length - 1; i >= 0; i -= 1) {
              if (extractTextByRole([messagesAll[i]], "user").trim() === attemptPrompt.trim()) {
                startIdx = i
                break
              }
            }
            sliced = messagesAll.slice(startIdx)
          }
          const text = inPlace
            ? extractTurnText(sliced, new Set(ownPrompts))
            : extractAssistantText(sliced)
          if (text) return text
          if (inPlace && hasExternalUserMessage(sliced, new Set(ownPrompts))) {
            // The user steered this chat mid-turn; do not spam retries into
            // their conversation — surface as a blocked mission instead.
            lastError = "kullanıcı araya girdi (steer); worker turu bölündü"
            break
          }
          const errObj = findChildError(sliced)
          lastError = errObj?.message ?? "empty response"
          if (stopRequested || attempt === maxChildAttempts) break
          let waitMs = retryDelayMs(attempt, errObj?.retryAfterMs)
          while (waitMs > 0 && !stopRequested) {
            const chunk = Math.min(500, waitMs)
            await delay(chunk)
            waitMs -= chunk
          }
          if (stopRequested) break
        }
        throw new Error(lastError ?? "child session failed")
      } finally {
        currentChildID = null
        currentChildInPlace = false
        childSessionIDs.delete(childID)
        childOwner.delete(childID)
        if (!inPlace) {
          try {
            await ctx.session.remove({ sessionID: childID as never })
          } catch {
            // keep the transcript if removal is unavailable
          }
        }
      }
    }

    async function detectVerify(): Promise<string[]> {
      const presentFiles = await readdir(directory).catch(() => [] as string[])
      const agentsMd = await readFile(join(directory, "AGENTS.md"), "utf8").catch(() => null)
      let scripts: Record<string, string> | null = null
      try {
        const pkg = JSON.parse(await readFile(join(directory, "package.json"), "utf8")) as {
          scripts?: Record<string, string>
        }
        scripts = pkg.scripts ?? null
      } catch {
        scripts = null
      }
      return detectVerifyCommands({
        optionCommands: optionVerify,
        agentsMdText: agentsMd,
        packageScripts: scripts,
        presentFiles,
      })
    }

    function plannerPrompt(mode: "initial" | "rescan"): string {
      const directives = state.directives
        .map((d, i) => `${i + 1}. ${d.text} [domain=${d.domain}]`)
        .join("\n")
      const failures = state.learning
        .filter((e) => e.outcome === "failure")
        .slice(-20)
        .map((e) => `- ${e.approach}: ${e.reason}`)
        .join("\n")
      const queuedTitles = state.candidates
        .filter((c) => c.status === "queued")
        .map((c) => `- ${c.title} (queued)`)
      const recentTitles = state.candidates
        .filter((c) => c.status !== "queued")
        .slice(-30)
        .map((c) => `- ${c.title} (${c.status})`)
      const existing = [...queuedTitles, ...recentTitles].join("\n")
      return [
        `You are planning improvement candidates for the repository at ${directory}.`,
        mode === "initial"
          ? "This is the initial planning pass."
          : "The candidate queue ran empty. Scan again within the same directive domains and propose fresh candidates.",
        "",
        "User directives:",
        directives,
        "",
        "Failed approaches that must NOT be retried:",
        failures || "(none)",
        "",
        "Existing candidates:",
        existing || "(none)",
        "",
        "Explore the repository (read-only) and return ONLY a ```json array of 3-8 candidate objects. No other text. Exploration only: do not edit any files.",
        'Each object: {"title": string, "domain": "speed"|"quality"|"organization"|"general", "approach": short stable summary of the technique, "impact": 1-5, "effort": 1-5, "risk": 1-5, "directiveIds": [], "metric": {"name": string, "direction": "lower"|"higher", "command": shell command whose stdout last number is the value, "before": null, "after": null} | null, "note": string}',
        "For speed candidates, prefer a metric command that prints a duration in seconds (lower is better), e.g. timing the test suite. Set metric to null only when the improvement is genuinely unmeasurable (e.g. folder organization). The metric command must be ONE simple invocation with no shell chaining or redirection (except a trailing 2>/dev/null), e.g. `grep -c 'pattern' file`, `wc -l file`, or `node scripts/bench.mjs`.",
      ].join("\n")
    }

    function adoptCandidates(parsed: Candidate[]): number {
      let added = 0
      // Dedupe only against live/finished work: a reverted title may be
      // re-proposed and re-executed (metrics were the usual failure cause,
      // and those are fixed now); blocking it forever starves the queue.
      const existingTitles = new Set(
        state.candidates
          .filter((c) => c.status !== "reverted" && c.status !== "failed")
          .map((c) => c.title.toLowerCase().trim()),
      )
      for (const c of parsed) {
        if (existingTitles.has(c.title.toLowerCase().trim())) continue
        c.directiveIds = c.directiveIds.filter((id) => state.directives.some((d) => d.id === id))
        if (c.directiveIds.length === 0) {
          const match = state.directives.find((d) => d.domain === c.domain) ?? state.directives[0]
          if (match) c.directiveIds = [match.id]
        }
        state.candidates.push(c)
        existingTitles.add(c.title.toLowerCase().trim())
        added += 1
      }
      return added
    }

    async function measure(command: string | null): Promise<number | null> {
      if (!command) return null
      const validation = validateMetricCommand(command)
      if (!validation.ok) {
        state.lastError = `metric komutu reddedildi (${validation.reason}): ${command}`
        return null
      }
      const r = await runShell(command, directory, 180_000)
      // Parse stdout even on non-zero exit: grep -c prints 0 and exits 1
      // when nothing matches, which is a valid baseline of zero.
      return lastNumber(r.stdout)
    }

    async function measureBaselines(candidates: Candidate[]): Promise<void> {
      // Baseline measurements are independent read-only commands; run them
      // concurrently so planning does not serialize 8 slow measurements.
      await Promise.all(
        candidates.map(async (c) => {
          if (c.metric?.command && c.metric.before === null) {
            const value = await measure(c.metric.command)
            if (value !== null) {
              c.metric.before = value
              recordMetric(state, c.metric.name, value)
            }
          }
        }),
      )
    }

    async function askRetryOrStop(reason: string): Promise<void> {
      state.status = "blocked"
      state.blockedReason = reason
      await persist()
      const answer = await askHuman(
        `auto-working: ${reason}\nYeniden denemek için 'tekrar' yaz, yeni yön için onu yaz, beklemeye almak için 'iptal' yaz.`,
        "text",
      )
      if (!answer || parseApprovalAnswer(answer) === "reject") {
        state.status = "awaiting_directive"
        state.blockedReason = null
        await persist()
        return
      }
      const removalQuery = directiveRemovalQuery(answer)
      if (removalQuery !== null) {
        state.directives = removeDirectivesByText(state.directives, removalQuery).kept
      } else if (!/tekrar|retry|yeniden/i.test(answer) && !isQuestionLike(answer)) {
        for (const d of parseDirectives(answer)) {
          if (!state.directives.some((x) => x.text === d.text)) state.directives.push(d)
        }
      }
      state.status = "planning"
      state.blockedReason = null
      await persist()
    }

    async function planningPhase(): Promise<void> {
      await ensureMissionIgnored()
      if (state.verifyCommands.length === 0) state.verifyCommands = await detectVerify()
      let text: string
      try {
        text = await runChild("auto-worker", "planning", plannerPrompt("initial"), { inPlace: true })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        state.lastError = message
        state.lastPlannerOutput = null
        await persist()
        await notify(`Planner çalışamadı: ${message}`)
        await askRetryOrStop(`Planner çalışamadı: ${message}`)
        return
      }
      state.lastPlannerOutput = text.slice(0, 2000)
      const added = adoptCandidates(parseCandidates(text))
      if (added === 0) {
        await askRetryOrStop("Planner aday üretemedi (model çıktısı ayrıştırılamadı).")
        return
      }
      await measureBaselines(state.candidates.filter((c) => c.status === "queued"))
      state.status = "awaiting_approval"
      state.blockedReason = null
      await persist()
    }

    async function scanPhase(): Promise<number> {
      const text = await runChild("auto-worker", "rescan", plannerPrompt("rescan"), { inPlace: true })
      state.lastPlannerOutput = text.slice(0, 2000)
      const added = adoptCandidates(parseCandidates(text))
      await measureBaselines(state.candidates.filter((c) => c.status === "queued"))
      await persist()
      return added
    }

    async function commitCandidate(candidate: Candidate): Promise<boolean> {
      candidate.status = "done"
      state.learning.push({
        candidateID: candidate.id,
        approach: candidate.approach,
        outcome: "success",
        reason: candidate.note || "verification, review and metric passed",
        ts: Date.now(),
      })
      const m = candidate.metric
      if (m && m.before !== null && m.after !== null) {
        recordMetric(state, m.name, m.after)
        const linked = state.directives.filter(
          (d) => d.target?.metric === "speedup" && (candidate.directiveIds.includes(d.id) || d.domain === candidate.domain),
        )
        if (linked.length > 0 && m.name !== "speedup" && m.after > 0 && m.before > 0) {
          const speedup = m.direction === "lower" ? m.before / m.after : m.after / m.before
          recordMetric(state, "speedup", Number(speedup.toFixed(3)))
        }
      }
      refreshDirectiveProgress(state)
      await persist()
      if (candidate.startSHA) {
        const r = await commitAll(directory, `auto-working: ${candidate.title}`)
        if (!r.ok) {
          candidate.status = "failed"
          candidate.note = `commit failed: ${(r.stderr || r.stdout).trim().slice(0, 300)}`
          if (!(await safeRevert(candidate))) {
            candidate.note += " (HEAD ilerlediği için geri alma atlandı)"
          }
          state.learning.push({
            candidateID: candidate.id,
            approach: candidate.approach,
            outcome: "failure",
            reason: candidate.note,
            ts: Date.now(),
          })
          await persist()
          return false
        }
      }
      return true
    }

    /**
     * Revert only if HEAD is still where the worker left it. Commits made
     * outside the candidate (e.g. the user's own work in the same session
     * between worker turns) must never be wiped by a reset.
     */
    async function safeRevert(candidate: Candidate): Promise<boolean> {
      if (!candidate.startSHA) return true
      const nowHead = await headSHA(directory).catch(() => null)
      if (candidate.endSHA && nowHead && nowHead !== candidate.endSHA) return false
      if (candidate.dirtyStart) {
        // Started on a dirty tree by explicit resume consent: restore only
        // the files the worker changed, never the user's pre-existing edits.
        const changed = await changedTrackedFiles(directory, candidate.startSHA)
        const preserved = new Set(candidate.trackedModifiedAtStart ?? [])
        await restoreFilesFrom(directory, candidate.startSHA, changed.filter((f) => !preserved.has(f)))
        await quarantineUntracked(directory, candidate.startSHA, candidate.untrackedAtStart ?? [])
        return true
      }
      await revertTo(directory, candidate.startSHA, candidate.untrackedAtStart ?? [])
      return true
    }

    async function revertCandidate(candidate: Candidate, reason: string): Promise<void> {
      if (candidate.startSHA && !(await safeRevert(candidate))) {
        candidate.status = "failed"
        candidate.note = `HEAD aday dışında ilerledi; otomatik geri alma atlandı: ${reason}`
        state.learning.push({
          candidateID: candidate.id,
          approach: candidate.approach,
          outcome: "failure",
          reason: candidate.note,
          ts: Date.now(),
        })
        await persist()
        return
      }
      candidate.status = "reverted"
      candidate.note = reason
      state.learning.push({
        candidateID: candidate.id,
        approach: candidate.approach,
        outcome: "failure",
        reason,
        ts: Date.now(),
      })
      await persist()
    }

    async function runOneIteration(): Promise<boolean> {
      refreshDirectiveProgress(state)
      let ranked = rankQueue(state)
      if (ranked.length === 0 && !resumeFromVerifyCandidateID) {
        const added = await scanPhase()
        ranked = rankQueue(state)
        if (ranked.length === 0) {
          void added
          const allAchieved = state.directives.every((d) => d.status === "achieved")
          if (allAchieved) {
            state.status = "awaiting_directive"
            state.blockedReason = null
            await persist()
            await notify("Tüm direktif hedefleri tamamlandı. Yeni yön için /auto add kullanabilirsin.")
            return false
          }
          state.status = "blocked"
          state.blockedReason = "Aktif direktifler için yeni aday bulunamadı."
          await persist()
          const answer = await askHuman(
            "auto-working: Aktif direktifler için yeni iyileştirme adayı bulamadım. Yeni bir yön yaz ya da 'iptal' diyerek beklemeye al.",
            "text",
          )
          if (!answer || parseApprovalAnswer(answer) === "reject") {
            state.status = "awaiting_directive"
            state.blockedReason = null
            await persist()
            return false
          }
          const removalQuery = directiveRemovalQuery(answer)
          if (removalQuery !== null) {
            state.directives = removeDirectivesByText(state.directives, removalQuery).kept
          } else if (!isQuestionLike(answer)) {
            for (const d of parseDirectives(answer)) {
              if (!state.directives.some((x) => x.text === d.text)) state.directives.push(d)
            }
          }
          state.status = "running"
          state.blockedReason = null
          await persist()
          return true
        }
      }

      const resumedCandidate = resumeFromVerifyCandidateID
        ? state.candidates.find((c) => c.id === resumeFromVerifyCandidateID && c.status === "running")
        : undefined
      const candidate = resumedCandidate ?? ranked[0]
      let skipWorkerOnce = !!resumedCandidate
      if (resumedCandidate) resumeFromVerifyCandidateID = null
      // Serialize candidate execution across sessions in this location:
      // two missions must never edit/verify/revert the same tree at once.
      const releaseLocationLock = await acquireLocationLock()
      try {
      await ensureMissionIgnored()
      const inRepo = await isGitRepo(directory)
      if (inRepo && !resumedCandidate) {
        const tree = await workingTreeStatus(directory)
        const dirtyLines = tree
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => l.length > 0 && !isMissionFileLine(l))
        if (dirtyLines.length > 0) {
          if (!allowDirtyStart) {
            state.status = "blocked"
            state.blockedReason = "Çalışma ağacı kirli; aday temiz ağaç gerektirir."
            await persist()
            await notify(
              "Çalışma ağacı kirli olduğu için aday başlatılamadı. Değişikliklerini düzenleyip /auto resume ile devam edebilirsin.",
            )
            return false
          }
          // Explicit resume consent: start on the dirty tree, recording the
          // pre-existing tracked edits so revert never touches them.
          candidate.dirtyStart = true
          candidate.trackedModifiedAtStart = dirtyLines
            .filter((l) => !l.startsWith("??"))
            .map((l) => (l.slice(3).trim().split(" -> ").pop() ?? l.slice(3).trim()))
        }
        allowDirtyStart = false
        candidate.startSHA = await headSHA(directory)
        candidate.untrackedAtStart = await untrackedFiles(directory).catch(() => [])
      }

      if (!resumedCandidate) {
        candidate.status = "running"
        candidate.fixAttempts = 0
        state.currentCandidateID = candidate.id
        state.iteration += 1
        recentErrors = []
      }
      state.blockedReason = null

      let metricBefore: number | null = candidate.metric?.before ?? null
      if (!resumedCandidate && candidate.metric?.command) {
        const measured = await measure(candidate.metric.command)
        if (measured !== null) metricBefore = measured
      }
      await persist()
      if (!resumedCandidate) await notify(`Tur ${state.iteration}: "${candidate.title}" başladı.`)

      let fixAttempts = candidate.fixAttempts ?? 0
      let fixContext = ""
      for (;;) {
        if (stopRequested) return false
        // Fix rounds reuse this session's context: a short continuation
        // prompt carries only the new failure details, not the full task
        // restatement, so long sessions do not accumulate prompt copies.
        const workerPromptText = fixContext
          ? `Fix these problems in your previous attempt at "${candidate.title}":\n${fixContext}\n\nComplete the same candidate and end with a short summary of changed files and results.`
          : [
              `Implement exactly this improvement candidate in ${directory}.`,
              `Title: ${candidate.title}`,
              `Approach: ${candidate.approach}`,
              candidate.note ? `Note: ${candidate.note}` : "",
              "",
              "Rules: only this candidate; no scope creep; never push/deploy/delete recursively/use sudo/touch secrets.",
              state.verifyCommands.length > 0
                ? `Verification commands (an independent runner will also execute them): ${state.verifyCommands.join(" ; ")}`
                : "No verification commands were detected for this repository.",
              candidate.metric
                ? `Measurement: the plugin measures "${candidate.metric.name}" (${candidate.metric.direction} is better) before/after itself; if you run it too, report the number you saw.`
                : "This candidate has no metric; correctness evidence is tests + review.",
              "",
              "End your reply with a short summary of changed files and results.",
            ]
              .filter(Boolean)
              .join("\n")
        const workerText = skipWorkerOnce
          ? ""
          : await runChild("auto-worker", candidate.title, workerPromptText, { inPlace: true })
        void workerText
        const ranWorker = !skipWorkerOnce
        skipWorkerOnce = false
        if (ranWorker && inRepo && !candidate.endSHA) {
          // Capture once: later fix rounds must not absorb commits made
          // outside the candidate (e.g. the user's own work in this chat
          // between turns) into the revert baseline.
          const h = await headSHA(directory)
          if (h) candidate.endSHA = h
        }
        if (stopRequested) return false

        const verifyLines: string[] = []
        let verifyOk = true
        for (const cmd of state.verifyCommands) {
          const r = await runShell(cmd, directory)
          verifyLines.push(`$ ${cmd}\n${(r.ok ? r.stdout : r.stderr || r.stdout).trim().slice(-1500) || "(no output)"} [exit ${r.code}]`)
          if (!r.ok) verifyOk = false
        }
        const verifySummary = verifyLines.join("\n\n") || "(no verification commands detected)"

        let metricAfter: number | null = null
        if (candidate.metric?.command) metricAfter = await measure(candidate.metric.command)
        if (candidate.metric) {
          candidate.metric.before = metricBefore
          candidate.metric.after = metricAfter
        }

        const diff = inRepo ? await diffSince(directory, candidate.startSHA) : "(no git repository)"
        const reviewText = await runChild(
          "auto-reviewer",
          `review ${candidate.title}`,
          [
            `Review this candidate diff. Candidate: ${candidate.title}`,
            `Approach: ${candidate.approach}`,
            `Verification output:\n${verifySummary.slice(-4000)}`,
            "",
            "Diff:",
            diff.slice(0, 30000) || "(empty diff)",
            "",
            "First line must be exactly APPROVE or FINDINGS.",
          ].join("\n"),
        )
        const head = reviewText.slice(0, 400).toLowerCase()
        const reviewOk = head.includes("approve") && !head.includes("findings")
        if (stopRequested) return false
        await notify(`Reviewer tur ${state.iteration}: ${reviewOk ? "APPROVE" : "FINDINGS"}`)

        const verdict = evaluateCandidate({ verifyOk, reviewOk, metric: candidate.metric })
        if (verdict.verdict === "pass") {
          await commitCandidate(candidate)
          state.currentCandidateID = null
          await persist()
          await notify(`Tur ${state.iteration} tamamlandı: "${candidate.title}" commit'lendi.`)
          return true
        }
        if (verdict.verdict === "revert") {
          await revertCandidate(candidate, verdict.reason)
          state.currentCandidateID = null
          await notify(`Tur ${state.iteration}: "${candidate.title}" ölçülemediği/gerilediği için geri alındı (${verdict.reason}).`)
          return true
        }

        recentErrors.push(verdict.reason)
        if (fixAttempts >= maxFixAttempts || isStuck(recentErrors)) {
          await revertCandidate(
            candidate,
            `düzeltme hakkı doldu veya aynı hata tekrar etti: ${verdict.reason}`,
          )
          state.currentCandidateID = null
          await notify(`Tur ${state.iteration}: "${candidate.title}" düzeltilemedi, geri alındı.`)
          return true
        }
        fixAttempts += 1
        candidate.fixAttempts = fixAttempts
        fixContext = [
          `Problem: ${verdict.reason}`,
          verifyOk ? "" : `Verification failures:\n${verifySummary.slice(-1500)}`,
          reviewOk ? "" : `Reviewer:\n${reviewText.slice(-1500)}`,
        ]
          .filter(Boolean)
          .join("\n")
        await persist()
      }
      } finally {
        releaseLocationLock()
      }
    }

    async function runLoop(): Promise<void> {
      for (;;) {
        if (stopRequested || state.status === "stopped") return
        // Self-heal: "no candidate found" while the queue is non-empty is
        // an inconsistent state (e.g. scan results adopted after the block
        // was recorded by a previous instance) — just keep working.
        if (
          state.status === "blocked" &&
          state.blockedReason?.includes("yeni aday bulunamadı") &&
          rankQueue(state).length > 0
        ) {
          state.status = "running"
          state.blockedReason = null
          await persist()
          continue
        }
        if (state.status === "planning") {
          await planningPhase()
          continue
        }
        if (state.status === "awaiting_approval") {
          const summary = [
            "auto-working planı hazır:",
            ...state.directives.map((d) => `- ${d.text}${d.target ? ` (hedef: ${d.target.metric} ${d.target.comparator} ${d.target.value})` : ""}`),
            "",
            `Adaylar (${state.candidates.length}):`,
            ...state.candidates
              .slice(0, 8)
              .map(
                (c) =>
                  `- ${c.title} [${c.domain}]${c.metric?.command ? ` (ölçüm komutu: ${c.metric.command})` : ""}`,
              ),
            "",
            `Doğrulama komutları: ${state.verifyCommands.join(" ; ") || "(yok)"}`,
            "Başlamak için 'onay' yaz, vazgeçmek için 'iptal' yaz.",
          ].join("\n")
          const answer = await askHuman(summary, "approval")
          if (stopRequested) return
          if (answer !== "onay") {
            state.status = "stopped"
            await persist()
            await notify("Plan onaylanmadı; mission durduruldu. /auto ile yeniden başlatabilirsin.")
            return
          }
          state.status = "running"
          state.blockedReason = null
          await persist()
          continue
        }
        if (state.status !== "running") return
        const progressed = await runOneIteration()
        if (!progressed || stopRequested) return
        await delay(200)
      }
    }

    function launchLoop(): void {
      if (loopPromise) return
      loopPromise = runLoop()
        .catch(async (err) => {
          state.lastError = err instanceof Error ? err.message : String(err)
          if (!stopRequested) {
            state.status = "blocked"
            state.blockedReason = `Beklenmedik hata: ${state.lastError}`
            await persist().catch(() => {})
            await notify(`Mission beklenmedik hatayla durdu: ${state.lastError}. /auto resume ile devam edebilirsin.`).catch(() => {})
          }
        })
        .finally(() => {
          loopPromise = null
        })
      void loopPromise
    }

    function statusSummary(): string {
      const lines = [
        `durum: ${state.status}`,
        `iterasyon: ${state.iteration}`,
        `direktif: ${state.directives.map((d) => `${d.text} [${d.status}]`).join("; ") || "(yok)"}`,
        `kuyruk: ${rankQueue(state).length} aday`,
        `son adaylar: ${state.candidates.slice(-3).map((c) => `${c.title}=${c.status}`).join("; ") || "(yok)"}`,
      ]
      if (state.blockedReason) lines.push(`blocked: ${state.blockedReason}`)
      if (state.lastError) lines.push(`son hata: ${state.lastError}`)
      return lines.join("\n")
    }

    /** Remove directives matching a query; heals a no-candidate block. */
    async function removeDirective(query: string): Promise<string[]> {
      const { kept, removed } = removeDirectivesByText(state.directives, query)
      state.directives = kept
      await persist()
      if (
        removed.length > 0 &&
        state.status === "blocked" &&
        state.blockedReason?.includes("yeni aday bulunamadı") &&
        rankQueue(state).length > 0
      ) {
        state.status = "running"
        state.blockedReason = null
        await persist()
        launchLoop()
      }
      return removed.map((d) => d.text)
    }

    /** Start a fresh mission (bypasses /auto subcommand parsing). */
    async function startMission(text: string): Promise<void> {
      stopRequested = false
      state = createMission(text || "repoyu ölçülebilir şekilde sürekli iyileştir")
      state.approvalSessionID = sessionID
      state.verifyCommands = []
      await persist()
      await notify("Mission planlanıyor; adaylar çıkarılınca onay isteyeceğim.")
      launchLoop()
    }

    async function handleCommand(sessionID: string, rawText: string): Promise<void> {
      approvalSessionID = sessionID
      state.approvalSessionID = sessionID
      const text = (rawText ?? "").trim()
      const lower = trLower(text)
      const sub = (word: string) => lower === word || lower.startsWith(`${word} `) || lower.startsWith(`${word}\n`)
      const rest = (word: string) => text.slice(word.length).trim()

      if (sub("stop")) {
        stopRequested = true
        state.status = "stopped"
        if (currentChildID) {
          try {
            await ctx.session.interrupt({ sessionID: currentChildID as never, resume: false })
          } catch {
            // child may already be idle
          }
        }
        if (pendingForm) {
          const pf = pendingForm
          pendingForm = null; state.pendingFormID = null
          try {
            await pf.api.reply?.({
              sessionID: pf.sessionID,
              formID: pf.formID,
              answer: { approve: false },
            })
          } catch {
            try {
              await pf.api.cancel?.({
                sessionID: pf.sessionID,
                formID: pf.formID,
                message: "auto-working durduruldu",
              })
            } catch {
              // form may already be settled
            }
          }
        }
        await persist()
        await notify("Durduruldu. /auto resume ile kaldığı yerden devam edebilirsin.")
        return
      }
      if (sub("status")) {
        await notify(`\n${statusSummary()}`)
        return
      }
      if (sub("resume")) {
        stopRequested = false
        // Explicit user resume = consent to start on the current (possibly
        // dirty) tree; revert stays limited to worker-touched files.
        allowDirtyStart = true
        for (const c of state.candidates) if (c.status === "running") c.status = "queued"
        state.currentCandidateID = null
        if (state.directives.length === 0) {
          await notify("Devam edilecek mission yok. Önce /auto <direktifler> ile başlat.")
          return
        }
        state.status = state.candidates.length > 0 ? "running" : "planning"
        state.blockedReason = null
        await persist()
        await notify("Mission devam ettiriliyor.")
        launchLoop()
        return
      }
      if (sub("remove")) {
        const removed = await removeDirective(rest("remove"))
        await notify(
          removed.length > 0
            ? `Direktif kaldırıldı: ${removed.join(" · ")}`
            : "Eşleşen direktif bulunamadı.",
        )
        return
      }
      if (sub("add")) {
        const added = parseDirectives(rest("add"))
        for (const d of added) {
          if (!state.directives.some((x) => x.text === d.text)) state.directives.push(d)
        }
        await persist()
        await notify(`Yeni direktif kuyruğa eklendi: ${added.map((d) => d.text).join(", ") || "(boş)"}`)
        if (["awaiting_directive", "blocked"].includes(state.status) && !stopRequested) {
          state.status = "running"
          state.blockedReason = null
          allowDirtyStart = true
          await persist()
          launchLoop()
        }
        return
      }

      // Steering while a mission is active behaves like /auto add.
      if (["planning", "awaiting_approval", "running", "blocked"].includes(state.status) && state.directives.length > 0) {
        const added = parseDirectives(text || "repoyu sürekli iyileştir")
        for (const d of added) {
          if (!state.directives.some((x) => x.text === d.text)) state.directives.push(d)
        }
        const wasBlocked = state.status === "blocked"
        if (wasBlocked) {
          state.status = "running"
          state.blockedReason = null
          allowDirtyStart = true
        }
        await persist()
        await notify(`Direktif eklendi: ${added.map((d) => d.text).join(", ")}`)
        if (wasBlocked && !stopRequested) launchLoop()
        return
      }

      await startMission(text)
    }

    async function ensureLoaded(): Promise<void> {
      loadPromise ??= (async () => {
        await load()
        await persist()
        if (state.pendingFormID && approvalSessionID) {
          const staleFormID = state.pendingFormID
          state.pendingFormID = null
          try {
            await formApi()?.cancel?.({
              sessionID: approvalSessionID,
              formID: staleFormID,
              message: "plugin yeniden yüklendi",
            })
          } catch {
            // already settled
          }
          await persist()
        }
        if (autoResume) {
          launchLoop()
          await notify("Plugin yeniden yüklendi; mission kaldığı yerden sürdürülüyor.")
        }
      })()
      return loadPromise
    }

    return {
      sessionID,
      ensureLoaded,
      handleCommand,
      startMission,
      removeDirective,
      snapshot,
      get state() {
        return state
      },
      isChild: (id: string) => childSessionIDs.has(id),
      permissionDecision: (event: {
        sessionID: string
        agent?: string
        action: string
        resources: readonly string[]
        effect: string
        message?: string
      }) => {
        const isWorker =
          event.agent === "auto-worker" ||
          event.agent === "auto-reviewer" ||
          childSessionIDs.has(String(event.sessionID))
        if (!isWorker) return
        const action = event.action.toLowerCase()
        if (event.agent === "auto-reviewer" && ["edit", "write", "shell", "bash"].includes(action)) {
          event.effect = "deny"
          event.message = "auto-reviewer yalnızca okur"
          return
        }
        const decision = decidePermission({ action: event.action, resources: event.resources })
        if (decision.effect !== "ask") {
          event.effect = decision.effect
          event.message = decision.reason
        }
      },
      noteToolError: (event: { status: string; error?: unknown }) => {
        if (event.status === "error") {
          recentErrors.push(event.error instanceof Error ? event.error.message : "tool error")
          if (recentErrors.length > 20) recentErrors = recentErrors.slice(-20)
        }
      },
      clearMission: async () => {
        stopRequested = true
        if (currentChildID) {
          try {
            await ctx.session.interrupt({ sessionID: currentChildID as never, resume: false })
          } catch {
            // child may already be idle
          }
        }
        if (loopPromise) {
          try {
            await loopPromise
          } catch {
            // loop already terminated with the stop flag set
          }
        }
        state = emptyMission()
        state.approvalSessionID = sessionID
        pendingForm = null
        lastStatusCard = null
        try {
          await ctx.storage.remove(storageKey)
        } catch {
          // best effort
        }
        try {
          const legacy = (await ctx.storage.get(legacyStorageKey)) as MissionState | undefined
          if (legacy?.approvalSessionID === sessionID) {
            await ctx.storage.remove(legacyStorageKey)
            await rm(legacyBackupFile, { force: true }).catch(() => {})
          }
        } catch {
          // best effort
        }
        await rm(backupFile, { force: true }).catch(() => {})
        await rm(legacySessionBackupFile, { force: true }).catch(() => {})
        try {
          await ctx.session.instructions.entry.remove({
            sessionID: sessionID as never,
            key: "auto-working",
          })
        } catch {
          // best effort
        }
      },
      healIfStuck: async () => {
        if (
          state.status === "blocked" &&
          state.blockedReason?.includes("yeni aday bulunamadı") &&
          rankQueue(state).length > 0
        ) {
          state.status = "running"
          state.blockedReason = null
          await persist()
          launchLoop()
        }
      },
      cleanup: async () => {
        stopRequested = true
        state.cleanShutdownAt = Date.now()
        const pristine =
          state.status === "idle" &&
          state.directives.length === 0 &&
          state.candidates.length === 0 &&
          state.iteration === 0
        if (!pristine) {
          try {
            await ctx.storage.set(storageKey, state as never)
          } catch {
            // a hard kill simply loses the marker and falls back to resume-ask
          }
        }
        // Never interrupt the approval session on reload: an in-place
        // worker turn there may contain the user's own steered messages,
        // and killing it can make those messages vanish. The turn finishes
        // naturally; the new instance resumes from verification.
        if (currentChildID && !currentChildInPlace) {
          try {
            await ctx.session.interrupt({ sessionID: currentChildID as never, resume: false })
          } catch {
            // child may already be idle
          }
        }
      },
    }
    }

    async function getRunner(sessionID: string) {
      let runner = runners.get(sessionID)
      if (!runner) {
        runner = makeRunner(sessionID)
        runners.set(sessionID, runner)
      }
      await runner.ensureLoaded()
      return runner
    }

    /**
     * Read-only peek for snapshot queries: never retains a pristine idle
     * runner, so merely viewing panels in many sessions cannot grow the
     * runner map without bound.
     */
    async function peekRunner(sessionID: string) {
      const existing = runners.get(sessionID)
      if (existing) {
        await existing.healIfStuck()
        return existing
      }
      const runner = await getRunner(sessionID)
      await runner.healIfStuck()
      const st = runner.state
      const pristine =
        st.status === "idle" && st.directives.length === 0 && st.candidates.length === 0 && st.iteration === 0
      if (pristine) runners.delete(sessionID)
      return runner
    }

    function runnerForChild(sessionID: string) {
      const owner = childOwner.get(sessionID)
      return owner ? runners.get(owner) : undefined
    }

    await ctx.agent.transform((editor) => {
      editor.update("auto-worker", (agent) => {
        agent.description = "auto-working worker: implements one assigned improvement candidate"
        agent.mode = "subagent"
        agent.system = WORKER_SYSTEM
      })
      editor.update("auto-reviewer", (agent) => {
        agent.description = "auto-working reviewer: read-only diff review (APPROVE/FINDINGS)"
        agent.mode = "subagent"
        agent.system = REVIEWER_SYSTEM
        agent.permissions = [
          { action: "edit", resource: "**", effect: "deny" },
          { action: "write", resource: "**", effect: "deny" },
          { action: "shell", resource: "**", effect: "deny" },
          { action: "bash", resource: "**", effect: "deny" },
        ]
      })
    })

    // Model-callable start tool. The server-side gate re-checks the user's
    // latest message in this session: without an explicit "auto oluştur /
    // başlat" instruction from the user, the call is refused — the model
    // can never start a mission on its own initiative. Worker/reviewer
    // sessions are refused outright.
    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "auto_working",
        description: "auto-working sürekli iyileştirme mission'ı araçları",
      })
      editor.add({
        name: "start",
        description:
          "Bu oturum için auto-working mission'ı başlatır. YALNIZCA kullanıcı bu sohbette açıkça auto oluşturmamı/başlatmamı istediğinde çağır; asla kendi başına çağırma. directives: kullanıcının istediği yönlerin kısa özeti (örn. 'kaliteyi artır, npm test yeşil kalsın').",
        input: {
          type: "object",
          properties: { directives: { type: "string" } },
          required: ["directives"],
          additionalProperties: false,
        },
        options: { namespace: "auto_working", codemode: true },
        execute: async (input, context) => {
          const sid = String(context.sessionID)
          if (context.agent === "auto-worker" || context.agent === "auto-reviewer") {
            return { content: "Worker/reviewer oturumları auto başlatamaz." }
          }
          const runner = await getRunner(sid)
          const active = ["planning", "awaiting_approval", "running", "blocked"].includes(
            runner.state.status,
          )
          if (active) {
            return {
              content: `Bu oturumda zaten aktif bir auto mission var (${runner.state.status}). Önce kullanıcının onayıyla /auto stop veya /auto resume kullan.`,
            }
          }
          let lastUserText = ""
          try {
            const messages = (await ctx.session.context({
              sessionID: sid as never,
            })) as unknown[]
            lastUserText = extractTextByRole(messages, "user")
          } catch {
            lastUserText = ""
          }
          if (!userRequestedAutoStart(lastUserText)) {
            return {
              content:
                "Bu araç yalnızca kullanıcı bu sohbette açıkça auto oluşturmamı/başlatmamı istediğinde çalışır. Önce kullanıcıdan açık onay iste ('bu konu için auto oluştur' demesini bekle), sonra tekrar dene.",
            }
          }
          const rawDirectives = (input as { directives?: unknown } | undefined)?.directives
          const directives =
            typeof rawDirectives === "string" && rawDirectives.trim() ? rawDirectives.trim() : lastUserText
          await runner.startMission(directives)
          const startedStatus = runner.state.status
          if (!["planning", "awaiting_approval", "running"].includes(startedStatus)) {
            return {
              content: `auto-working başlatılamadı (durum: ${startedStatus}). Kullanıcıya durumu bildir.`,
            }
          }
          return {
            content: `auto-working başlatıldı: ${directives}. Plan hazırlanıyor; onay bu sohbette sorulacak, turlar burada görünecek.`,
          }
        },
      })
      editor.add({
        name: "remove",
        description:
          "Bu oturumdaki auto mission'dan direktif kaldırır. YALNIZCA kullanıcı bu sohbette açıkça direktif kaldırmamı istediğinde çağır. query: kaldırılacak direktifin ayırt edici parçası (örn. 'repo pathini'); boş query soru şeklindeki direktifleri kaldırır.",
        input: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"],
          additionalProperties: false,
        },
        options: { namespace: "auto_working", codemode: true },
        execute: async (input, context) => {
          const sid = String(context.sessionID)
          if (context.agent === "auto-worker" || context.agent === "auto-reviewer") {
            return { content: "Worker/reviewer oturumları direktif kaldıramaz." }
          }
          const runner = await getRunner(sid)
          let lastUserText = ""
          try {
            const messages = (await ctx.session.context({
              sessionID: sid as never,
            })) as unknown[]
            lastUserText = extractTextByRole(messages, "user")
          } catch {
            lastUserText = ""
          }
          if (!userRequestedDirectiveRemoval(lastUserText)) {
            return {
              content:
                "Bu araç yalnızca kullanıcı bu sohbette açıkça direktif kaldırmamı istediğinde çalışır. Önce kullanıcıdan açık onay iste, sonra tekrar dene.",
            }
          }
          const rawQuery = (input as { query?: unknown } | undefined)?.query
          const query = typeof rawQuery === "string" ? rawQuery : ""
          const removed = await runner.removeDirective(query)
          return {
            content:
              removed.length > 0
                ? `Kaldırıldı: ${removed.join(" · ")}. Kalan direktifler: ${runner.state.directives.map((d) => d.text).join(" · ") || "(yok)"}`
                : "Eşleşen aktif direktif bulunamadı.",
          }
        },
      })
    })

    await ctx.command.transform((editor) => {
      editor.add({
        name: "auto",
        description:
          "auto-working: sürekli iyileştirme başlat/durdur/durum/devam/ekle. Kullanım: /auto <direktifler> | stop | status | resume | add <yeni yön>",
        execute: async ({ sessionID, prompt }) => {
          const runner = await getRunner(String(sessionID))
          await runner.handleCommand(String(sessionID), typeof prompt.text === "string" ? prompt.text : "")
        },
      })
    })

    await ctx.permission.hook("evaluate", (event) => {
      const runner =
        runnerForChild(String(event.sessionID)) ??
        [...runners.values()].find((r) => r.isChild(String(event.sessionID)))
      runner?.permissionDecision(event)
    })

    await ctx.tool.hook("execute.after", (event) => {
      runnerForChild(String(event.sessionID))?.noteToolError(event)
    })

    const registration = await ctx.rpc.register(AutoWorking, {
      getSnapshot: async (input) => {
        const parsed = input as { sessionID?: unknown; compact?: unknown } | undefined
        const sid = parsed?.sessionID
        const compact = parsed?.compact === true
        if (typeof sid === "string" && sid) {
          const runner = await peekRunner(sid)
          return { snapshotJson: JSON.stringify(runner.snapshot(compact)) }
        }
        const all = [...runners.values()]
        const active = all.find((r) =>
          ["planning", "awaiting_approval", "running", "blocked"].includes(r.state.status),
        )
        const fallback = active ?? all[0]
        return {
          snapshotJson: JSON.stringify(
            fallback ? fallback.snapshot(compact) : { ...emptyMission(), approvalSessionID: null },
          ),
        }
      },
      clearSession: async (input) => {
        const sid = (input as { sessionID?: unknown } | undefined)?.sessionID
        if (typeof sid !== "string" || !sid) return { ok: false }
        const runner = await getRunner(sid)
        await runner.clearMission()
        return { ok: true }
      },
    })
    emitChanged = async () => {
      await registration.events.emit("changed", {})
    }

    // Eagerly resume persisted active missions in this location so a
    // service restart continues them even before anyone opens a session.
    try {
      const prefix = `mission:${directory}:`
      let cursor: string | undefined
      for (let pageNo = 0; pageNo < 10; pageNo += 1) {
        const page = await ctx.storage.scan({
          prefix,
          limit: 100,
          ...(cursor ? { after: cursor } : {}),
        })
        for (const entry of page.entries) {
          const sid = entry.key.slice(prefix.length)
          if (sid) await getRunner(sid)
        }
        cursor = page.next
        if (!cursor) break
      }
    } catch {
      // storage unavailable: runners lazy-load on first use
    }

    return async () => {
      for (const runner of runners.values()) await runner.cleanup()
    }
  },
})
