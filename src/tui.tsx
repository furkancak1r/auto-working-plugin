import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { createSignal, For, Show, onCleanup, onMount } from "solid-js"
import { AutoWorking } from "./rpc.ts"
import type { MissionState } from "./core.ts"

interface Snapshot extends MissionState {
  queueCandidateIDs: string[]
  latestMetrics: Record<string, number>
}

function useSnapshot(pollMs: number) {
  const context = usePlugin()
  const [snap, setSnap] = createSignal<Snapshot | null>(null)
  const load = async () => {
    try {
      const directory = context.location?.directory
      const result = (await context.client
        .rpc(AutoWorking)
        .getSnapshot({}, directory ? { location: { directory } } : undefined)) as {
        snapshotJson: string
      }
      setSnap(JSON.parse(result.snapshotJson) as Snapshot)
    } catch {
      // server unreachable or RPC not registered yet; next poll retries
    }
  }
  onMount(() => {
    void load()
    const timer = setInterval(() => void load(), pollMs)
    let unsubscribe: (() => void) | undefined
    try {
      unsubscribe = context.client.rpc(AutoWorking).events.on("changed", () => void load())
    } catch {
      unsubscribe = undefined
    }
    onCleanup(() => {
      clearInterval(timer)
      unsubscribe?.()
    })
  })
  return snap
}

function snapshotLines(s: Snapshot): string[] {
  const lines: string[] = []
  lines.push(`auto-working — ${s.status} · tur ${s.iteration}`)
  if (s.blockedReason) lines.push(`blocked: ${s.blockedReason}`)
  if (s.lastError) lines.push(`son hata: ${s.lastError}`)
  lines.push("")
  lines.push("Direktifler:")
  if (s.directives.length === 0) lines.push("  (yok — /auto <direktifler> ile başlat)")
  for (const d of s.directives) {
    const target = d.target ? ` hedef=${s.latestMetrics[d.target.metric] ?? "?"} / ${d.target.comparator} ${d.target.value}` : ""
    lines.push(`  [${d.status === "achieved" ? "x" : " "}] ${d.text}${target}`)
  }
  lines.push("")
  lines.push("Ölçümler (son değer):")
  const metricNames = Object.keys(s.latestMetrics)
  if (metricNames.length === 0) lines.push("  (ölçüm yok)")
  for (const name of metricNames) lines.push(`  ${name}: ${s.latestMetrics[name]}`)
  lines.push("")
  const current = s.candidates.find((c) => c.id === s.currentCandidateID)
  lines.push(`Aktif aday: ${current ? current.title : "(yok)"}`)
  lines.push("")
  lines.push("Kuyruk (yeniden puanlanmış):")
  const queued = s.queueCandidateIDs
    .map((id) => s.candidates.find((c) => c.id === id))
    .filter((c) => c !== undefined)
    .slice(0, 6)
  if (queued.length === 0) lines.push("  (boş)")
  for (const c of queued) lines.push(`  · ${c.title} [${c.domain}] etki=${c.impact} çaba=${c.effort} risk=${c.risk}`)
  lines.push("")
  lines.push("Son adaylar:")
  const recent = s.candidates.slice(-5)
  if (recent.length === 0) lines.push("  (yok)")
  for (const c of recent) lines.push(`  ${c.status}: ${c.title}`)
  lines.push("")
  lines.push("Öğrenme (tekrar denenmez):")
  const failures = s.learning.filter((e) => e.outcome === "failure").slice(-3)
  if (failures.length === 0) lines.push("  (kayıt yok)")
  for (const f of failures) lines.push(`  · ${f.approach} — ${f.reason}`)
  lines.push("")
  lines.push(`Doğrulama: ${s.verifyCommands.join(" ; ") || "(tespit edilmedi)"}`)
  return lines
}

function Panel() {
  const snap = useSnapshot(4000)
  return (
    <box flexDirection="column" padding={1}>
      <Show when={snap()} fallback={<text>auto-working paneli yükleniyor…</text>}>
        {(s) => (
          <box flexDirection="column">
            <For each={snapshotLines(s())}>{(line) => <text>{line || " "}</text>}</For>
          </box>
        )}
      </Show>
    </box>
  )
}

function Footer() {
  const snap = useSnapshot(10000)
  return (
    <Show when={snap() && snap()!.status !== "idle"}>
      <text>{`auto: ${snap()!.status} · tur ${snap()!.iteration}`}</text>
    </Show>
  )
}

export default Plugin.define({
  id: "auto-working.tui",
  setup(context) {
    context.ui.slot({
      append: "session.panel",
      render: (panel) => (
        <Show when={panel.name === "auto-working"}>
          <Panel />
        </Show>
      ),
    })
    context.ui.slot({
      append: "home.footer.status",
      render: () => <Footer />,
    })
    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "auto-working.panel",
          title: "Open auto-working panel",
          group: "auto-working",
          palette: true,
          slash: { name: "autopanel" },
          run: () => {
            const opened = context.ui.panel.open("auto-working")
            if (!opened) {
              context.ui.toast.show({ message: "auto-working paneli yalnızca session içinde açılır", variant: "warning" })
              return false
            }
          },
        },
      ],
      bindings: ["auto-working.panel"],
    }))
  },
})
