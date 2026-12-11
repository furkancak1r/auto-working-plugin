import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { createSignal, Show, onCleanup, onMount } from "solid-js"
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
        .getSnapshot({ compact: true }, directory ? { location: { directory } } : undefined)) as {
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

// Status lives in the chat itself (instructions-entry card, like /goal);
// the TUI only contributes this one-line footer hint.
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
      append: "home.footer.status",
      render: () => <Footer />,
    })
  },
})
