import { latestMetric, type MissionState } from "./core.ts"

/** Human-readable mirror of the mission state, written to AUTO_MISSION.md. */
export function renderMissionMarkdown(state: MissionState): string {
  const lines: string[] = []
  lines.push("# auto-working mission")
  lines.push("")
  lines.push(`- Durum: \`${state.status}\``)
  lines.push(`- İterasyon: ${state.iteration}`)
  lines.push(`- Başlangıç: ${new Date(state.startedAt).toISOString()}`)
  if (state.blockedReason) lines.push(`- Blocked nedeni: ${state.blockedReason}`)
  lines.push("")
  lines.push("## Direktifler")
  lines.push("")
  if (state.directives.length === 0) lines.push("- (yok)")
  for (const d of state.directives) {
    const target = d.target ? ` (hedef: ${d.target.metric} ${d.target.comparator} ${d.target.value})` : ""
    const current = d.target ? latestMetric(state, d.target.metric) : null
    const progress = current !== null ? ` — güncel: ${current}` : ""
    lines.push(`- [${d.status === "achieved" ? "x" : " "}] ${d.text}${target}${progress}`)
  }
  lines.push("")
  lines.push("## Adaylar")
  lines.push("")
  if (state.candidates.length === 0) lines.push("- (yok)")
  for (const c of state.candidates) {
    const metric = c.metric && c.metric.before !== null && c.metric.after !== null
      ? ` — ${c.metric.name}: ${c.metric.before} -> ${c.metric.after}`
      : c.metric?.command
        ? ` — ölçüm komutu: ${c.metric.command}`
        : ""
    lines.push(`- \`${c.status}\` ${c.title} (${c.domain})${metric}`)
  }
  lines.push("")
  lines.push("## Ölçüm trendi (son değerler)")
  lines.push("")
  const names = [...new Set(state.metrics.map((m) => m.name))]
  if (names.length === 0) lines.push("- (ölçüm yok)")
  for (const name of names) {
    lines.push(`- ${name}: ${latestMetric(state, name)} (${state.metrics.filter((m) => m.name === name).length} ölçüm)`)
  }
  lines.push("")
  lines.push("## Öğrenme hafızası")
  lines.push("")
  const failures = state.learning.filter((e) => e.outcome === "failure")
  if (failures.length === 0) lines.push("- (başarısız yaklaşım kaydı yok)")
  for (const f of failures) lines.push(`- TEKRAR DENEME: ${f.approach} — ${f.reason}`)
  lines.push("")
  lines.push("_Bu dosya auto-working plugin'i tarafından üretilir; kaynak plugin storage'ıdır._")
  lines.push("")
  return lines.join("\n")
}
