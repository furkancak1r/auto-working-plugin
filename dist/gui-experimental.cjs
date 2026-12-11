// GUI part of auto-working for OpenCode Desktop. No side panel by design:
// mission status lives in the chat itself (an instructions-entry card like
// /goal, updated every turn) and as a progress pill above the composer
// (ComposerPill, beside the app's background-work pills) with action rows
// (Onayla / Reddet / Durdur / Devam et). /autopanel writes the current status
// into the chat as a synthetic message. Prebuilt CommonJS by design: the
// host evaluates this one file in every window (setup) and in the main
// process (main), and `@opencode/plugin/gui` is provided at runtime. The RPC
// literal below is a structural copy of src/rpc.ts.
'use strict';

const AUTOWORKING_RPC = {
  id: 'auto-working',
  methods: {
    getSnapshot: {
      input: {
        type: 'object',
        properties: { sessionID: { type: 'string' }, compact: { type: 'boolean' } },
        required: [],
        additionalProperties: false,
      },
      output: {
        type: 'object',
        properties: { snapshotJson: { type: 'string' } },
        required: ['snapshotJson'],
        additionalProperties: false,
      },
    },
    clearSession: {
      input: {
        type: 'object',
        properties: { sessionID: { type: 'string' } },
        required: ['sessionID'],
        additionalProperties: false,
      },
      output: {
        type: 'object',
        properties: { ok: { type: 'boolean' } },
        required: ['ok'],
        additionalProperties: false,
      },
    },
  },
  events: {
    changed: {
      schema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    },
  },
};

function formatSnapshot(s) {
  const lines = [];
  lines.push(`auto-working — ${s.status} · tur ${s.iteration}`);
  if (s.blockedReason) lines.push(`blocked: ${s.blockedReason}`);
  if (s.lastError) lines.push(`son hata: ${s.lastError}`);
  lines.push('');
  lines.push('Direktifler:');
  if (!s.directives?.length) lines.push('  (yok — /auto <direktifler> ile başlat)');
  for (const d of s.directives ?? []) {
    const target = d.target ? ` hedef=${s.latestMetrics?.[d.target.metric] ?? '?'} / ${d.target.comparator} ${d.target.value}` : '';
    lines.push(`  [${d.status === 'achieved' ? 'x' : ' '}] ${d.text}${target}`);
  }
  lines.push('');
  lines.push('Ölçümler (son değer):');
  const names = Object.keys(s.latestMetrics ?? {});
  if (names.length === 0) lines.push('  (ölçüm yok)');
  for (const name of names) lines.push(`  ${name}: ${s.latestMetrics[name]}`);
  lines.push('');
  const current = (s.candidates ?? []).find((c) => c.id === s.currentCandidateID);
  lines.push(`Aktif aday: ${current ? current.title : '(yok)'}`);
  lines.push('');
  lines.push('Kuyruk:');
  const queued = (s.queueCandidateIDs ?? [])
    .map((id) => (s.candidates ?? []).find((c) => c.id === id))
    .filter(Boolean)
    .slice(0, 6);
  if (queued.length === 0) lines.push('  (boş)');
  for (const c of queued) lines.push(`  · ${c.title} [${c.domain}]`);
  lines.push('');
  lines.push('Adaylar:');
  for (const c of (s.candidates ?? []).slice(-8)) lines.push(`  ${c.status}: ${c.title}`);
  lines.push('');
  lines.push('Öğrenme (tekrar denenmez):');
  const failures = (s.learning ?? []).filter((e) => e.outcome === 'failure').slice(-3);
  if (failures.length === 0) lines.push('  (kayıt yok)');
  for (const f of failures) lines.push(`  · ${f.approach} — ${f.reason}`);
  lines.push('');
  lines.push(`Doğrulama: ${(s.verifyCommands ?? []).join(' ; ') || '(tespit edilmedi)'}`);
  if (s.status === 'awaiting_approval') {
    lines.push('');
    lines.push('Plan onayı bekliyor: yukarıdaki Onayla butonu ya da sohbete düz metin "onay" yaz.');
  }
  return lines.join('\n');
}

async function fetchSnapshot(ctx, directory, sessionID) {
  const result = await ctx.client
    .rpc(AUTOWORKING_RPC)
    .getSnapshot(
      sessionID ? { sessionID, compact: true } : { compact: true },
      directory ? { location: { directory } } : undefined,
    );
  return JSON.parse(result.snapshotJson);
}

exports.default = {
  i18n: {
    en: { 'command.panel': 'Show auto-working status in chat' },
    tr: { 'command.panel': 'auto-working durumunu sohbete yaz' },
  },

  // Window setup: runs in every desktop window. Guarded throughout so a
  // host without the GUI contribution APIs simply contributes nothing.
  setup(ctx) {
    if (typeof ctx?.add !== 'function') return;
    let gui;
    try {
      gui = require('@opencode/plugin/gui');
    } catch {
      return;
    }

    const postStatusToChat = async () => {
      const session = ctx.sessions?.current?.();
      if (!session) return;
      try {
        const snap = await fetchSnapshot(ctx, session.directory, session.id);
        const text = snap ? formatSnapshot(snap) : 'auto-working durumu alınamadı';
        await ctx.client.session.synthetic({ sessionID: session.id, text: `[auto-working]\n${text}` });
      } catch {
        // best effort; the instructions-entry card still shows the state
      }
    };

    // Composer pill state: per-session snapshot cache. A Solid signal
    // (host-provided in windows) holds a Map copy so show() re-runs when
    // any session's snapshot changes; switching tabs fetches that session
    // immediately instead of waiting for the next poll.
    let pillGet = null;
    let pillSet = null;
    try {
      const solid = require('solid-js');
      if (solid?.createSignal) {
        const pair = solid.createSignal(null);
        pillGet = pair[0];
        pillSet = pair[1];
      }
    } catch {
      pillGet = null;
      pillSet = null;
    }
    const cache = new Map();
    const failAt = new Map();
    const fetchFor = async (session) => {
      if (!session?.id || !session?.directory) return;
      try {
        const snapshot = await fetchSnapshot(ctx, session.directory, session.id);
        cache.set(session.id, { directory: session.directory, snapshot });
        failAt.delete(session.id);
        pillSet?.(new Map(cache));
      } catch {
        cache.delete(session.id);
        failAt.set(session.id, Date.now());
        pillSet?.(new Map(cache));
      }
    };
    const pollPill = async () => {
      const current = ctx.sessions?.current?.();
      if (current) await fetchFor(current);
    };
    void pollPill();
    const timer = setInterval(() => void pollPill(), 1000);
    try {
      ctx.client.rpc(AUTOWORKING_RPC).events?.on?.('changed', () => void pollPill());
    } catch {
      // polling above still keeps the pill fresh
    }

    try {
      if (gui?.ComposerPill) {
        ctx.add(gui.ComposerPill, {
          id: 'status',
          show: (input) => {
            const active = pillGet ? pillGet() : cache;
            const value = active?.get?.(input?.session?.id) ?? cache.get(input?.session?.id);
            if (!value) {
              const lastFail = failAt.get(input?.session?.id);
              if (!lastFail || Date.now() - lastFail > 5000) void fetchFor(input?.session);
              return undefined;
            }
            const s = value.snapshot;
            if (!s || s.status === 'idle') return undefined;
            // Only the session that started the mission shows the pill;
            // other sessions in the same project stay auto-free.
            if (s.approvalSessionID && input?.session?.id !== s.approvalSessionID) return undefined;
            const sessionID = s.approvalSessionID ?? input.session.id;
            // Refresh immediately after an action so the pill reflects the
            // new state (running, or blocked again with its reason) instead
            // of staying stale until the next poll.
            const promptCmd = (text) => async () => {
              try { await ctx.client.session.prompt({ sessionID, text }); } catch { /* best effort */ }
              await pollPill();
            };
            const commandCmd = (text) => async () => {
              try { await ctx.client.session.command({ sessionID, name: 'auto', text }); } catch { /* best effort */ }
              await pollPill();
            };
            const rows = [];
            if (s.status === 'blocked' && s.blockedReason) {
              rows.push({ id: 'reason', label: `Tıkandı: ${String(s.blockedReason).slice(0, 90)}`, icon: 'circle-x' });
            }
            if (s.status === 'awaiting_approval') {
              rows.push(
                { id: 'approve', label: 'Onayla', icon: 'circle-check', run: promptCmd('onay') },
                { id: 'reject', label: 'Reddet', icon: 'circle-x', run: promptCmd('iptal') },
              );
            }
            if (['blocked', 'stopped', 'awaiting_directive'].includes(s.status)) {
              rows.push({ id: 'resume', label: 'Devam et', icon: 'circle-check', run: commandCmd('resume') });
            }
            if (s.status !== 'stopped') {
              rows.push({ id: 'stop', label: 'Durdur', icon: 'circle-x', run: commandCmd('stop') });
            }
            rows.push({
              id: 'clear',
              label: 'İptal et (temizle)',
              icon: 'circle-x',
              run: async () => {
                try {
                  await ctx.client
                    .rpc(AUTOWORKING_RPC)
                    .clearSession(
                      { sessionID },
                      input?.session?.directory
                        ? { location: { directory: input.session.directory } }
                        : undefined,
                    );
                } catch { /* best effort */ }
                await pollPill();
              },
            });
            const shortReason = (r) => {
              if (!r) return '';
              const text = String(r);
              if (text.includes('yeni aday bulunamadı')) return 'yeni aday yok';
              if (text.includes('Çalışma ağacı kirli')) return 'çalışma ağacı kirli';
              if (text.includes('Servis yeniden başladı')) return 'servis yeniden başladı';
              const first = text.split(/[;—]/)[0].trim();
              return first.length > 38 ? `${first.slice(0, 37)}…` : first;
            };
            const label =
              s.status === 'running' ? `auto · çalışıyor · tur ${s.iteration}`
              : s.status === 'awaiting_approval' ? 'auto · onay bekliyor'
              : s.status === 'blocked'
                ? `auto · tıkandı${shortReason(s.blockedReason) ? `: ${shortReason(s.blockedReason)}` : ''}`
              : s.status === 'planning' ? 'auto · planlanıyor'
              : s.status === 'stopped' ? 'auto · durduruldu'
              : 'auto · yön bekleniyor';
            return {
              icon: 'server',
              label,
              tone: s.status === 'blocked' ? 'danger' : s.status === 'awaiting_approval' ? 'warning' : undefined,
              title:
                s.status === 'blocked' && s.blockedReason
                  ? `auto-working · TIKANDI · tur ${s.iteration} — ${String(s.blockedReason).slice(0, 120)}`
                  : `auto-working ${s.status} · tur ${s.iteration}`,
              rows: rows.length > 0 ? rows : undefined,
              run: rows.length > 0 ? undefined : () => void postStatusToChat(),
            };
          },
        });
      }
    } catch { /* pill is best-effort */ }

    try {
      if (gui?.Command) {
        ctx.add(gui.Command, () => ({
          id: 'panel',
          title: 'auto-working',
          description: 'Mission durumunu sohbete yaz',
          slash: { name: 'autopanel' },
          run: () => void postStatusToChat(),
        }));
      }
    } catch { /* command is best-effort */ }

    return () => clearInterval(timer);
  },

  // Main-process setup: the pill talks to the server part directly via RPC.
  main(ctx) {
    try {
      ctx.log?.write?.('info', 'auto-working GUI ready');
    } catch { /* logging is best-effort */ }
  },
};

exports.AUTOWORKING_RPC = AUTOWORKING_RPC;
