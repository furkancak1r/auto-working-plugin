# auto-working mission

- Durum: `awaiting_directive`
- İterasyon: 8
- Başlangıç: 2026-12-10T08:40:27.521Z

## Direktifler

- [ ] bu bir testtir

## Adaylar

- `done` Measurable candidate passes when after-measurement is missing (quality) — passing_tests: 12 -> 18
- `done` Permission deny patterns are case-sensitive (.ENV / ID_RSA allowed) (quality) — passing_tests: 16 -> 17
- `done` Queue eventually executes approaches that already failed (quality) — passing_tests: 12 -> 18
- `reverted` Turkish uppercase İ/I breaks directive domains and approval parsing (quality) — passing_tests: 18 -> 18
- `reverted` Incremental typecheck for repeated verification runs (speed) — typecheck_seconds: 1.193 -> 1.111
- `reverted` Resume after restart bypasses plan approval (quality) — passing_tests: 18 -> 18
- `reverted` Extract TUI snapshot formatting into testable pure module (organization) — passing_tests: 18 -> 18

## Ölçüm trendi (son değerler)

- passing_tests: 18 (9 ölçüm)
- typecheck_seconds: 2.123 (1 ölçüm)

## Öğrenme hafızası

- TEKRAR DENEME: Move snapshotLines from tui.tsx (JSX/plugin imports) into core.ts or render.ts as a pure formatter over MissionSnapshot; add unit tests for directive/metric/queue/learning lines — düzeltme hakkı doldu veya aynı hata tekrar etti: reviewer reported findings
- TEKRAR DENEME: Shared Turkish-aware lowercase helper (İ->i, I->ı before toLowerCase) applied in domainOf, parseApprovalAnswer, isStuck, approachKey; uppercase Turkish tests — düzeltme hakkı doldu veya aynı hata tekrar etti: reviewer reported findings
- TEKRAR DENEME: Enable tsc incremental with tsBuildInfoFile under node_modules/.cache so warm typecheck runs skip unchanged files; keep npm run typecheck semantics — düzeltme hakkı doldu veya aynı hata tekrar etti: reviewer reported findings
- TEKRAR DENEME: Persist pre-restart status on load and extract a pure resume-target decision into core.ts: never-approved missions resume to awaiting_approval, approved ones to running; unit tests — metric passing_tests did not improve (18 -> 18)

_Bu dosya auto-working plugin'i tarafından üretilir; kaynak plugin storage'ıdır._
