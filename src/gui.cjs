// GUI part of auto-working for OpenCode Desktop: a side panel (mission status,
// directives, metrics trend, queue, learning), session-panel menu entry,
// /autopanel palette/slash command, and a bottom status strip. Approve/reject/
// stop/resume buttons act through the owner's session (plain "onay" chat
// message or the /auto command), so Desktop needs no form rendering.
// Prebuilt CommonJS by design (like dsh-composer-plus): the host evaluates
// this one file in every window (setup) and in the main process (main), and
// `@opencode/plugin/gui` is provided by the host at runtime. Render returns
// plain DOM elements. RPC below is a structural copy of src/rpc.ts.
'use strict';

const AUTOWORKING_RPC = {
  id: 'auto-working',
  methods: {
    getSnapshot: {
      input: { type: 'object', properties: {}, required: [], additionalProperties: false },
      output: {
        type: 'object',
        properties: { snapshotJson: { type: 'string' } },
        required: ['snapshotJson'],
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

function el(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

function btn(label) {
  const node = el('button', label);
  node.setAttribute?.('type', 'button');
  node.style.padding = '4px 10px';
  node.style.margin = '2px 4px 2px 0';
  node.style.borderRadius = '6px';
  node.style.border = '1px solid rgba(127,127,127,0.45)';
  node.style.background = 'transparent';
  node.style.color = 'inherit';
  node.style.cursor = 'pointer';
  node.style.whiteSpace = 'nowrap';
  node.style.lineHeight = '1.4';
  return node;
}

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

function renderPanel(ctx, props) {
  const rpc = () => ctx.client.rpc(AUTOWORKING_RPC);
  const root = el('div');
  root.style.padding = '12px';
  root.style.height = '100%';
  root.style.overflowY = 'auto';
  root.style.boxSizing = 'border-box';

  const heading = el('div', 'auto-working');
  heading.style.fontWeight = '600';
  heading.style.fontSize = '15px';
  heading.style.marginBottom = '8px';
  root.appendChild(heading);

  const errorLine = el('div', '');
  errorLine.style.color = 'red';
  errorLine.setAttribute?.('role', 'alert');
  root.appendChild(errorLine);

  const actions = el('div');
  actions.style.display = 'flex';
  actions.style.flexWrap = 'wrap';
  actions.style.marginBottom = '8px';
  root.appendChild(actions);

  const approveBtn = btn('Onayla');
  const rejectBtn = btn('Reddet');
  const stopBtn = btn('Durdur');
  const resumeBtn = btn('Devam et');
  for (const b of [approveBtn, rejectBtn, stopBtn, resumeBtn]) actions.appendChild(b);

  const pre = el('pre', 'yükleniyor…');
  pre.style.whiteSpace = 'pre-wrap';
  pre.style.fontSize = '12px';
  pre.style.lineHeight = '1.5';
  pre.style.margin = '0';
  root.appendChild(pre);

  let snapshot = null;
  const showError = (error) => {
    errorLine.textContent = error ? `Kullanılamıyor: ${error?.message ?? error}` : '';
  };
  const targetSessionID = () =>
    snapshot?.approvalSessionID ?? props?.session?.id ?? ctx.sessions?.current?.()?.id ?? null;
  const sendPrompt = async (text) => {
    const sessionID = targetSessionID();
    if (!sessionID) throw new Error('önce bir oturum açın');
    await ctx.client.session.prompt({ sessionID, text });
  };
  const sendCommand = async (text) => {
    const sessionID = targetSessionID();
    if (!sessionID) throw new Error('önce bir oturum açın');
    await ctx.client.session.command({ sessionID, name: 'auto', text });
  };
  const act = async (run) => {
    try {
      showError(null);
      await run();
      await refresh();
    } catch (error) {
      showError(error);
    }
  };
  approveBtn.onclick = () => void act(() => sendPrompt('onay'));
  rejectBtn.onclick = () => void act(() => sendPrompt('iptal'));
  stopBtn.onclick = () => void act(() => sendCommand('stop'));
  resumeBtn.onclick = () => void act(() => sendCommand('resume'));

  let wasConnected = false;
  async function refresh() {
    // First call happens before the host mounts the element.
    if (root.isConnected) wasConnected = true;
    else if (wasConnected) {
      clearInterval(timer);
      return;
    }
    try {
      // RPC is location-scoped: without an explicit directory the server
      // answers for its default location (idle), not this session's project.
      const directory = props?.session?.directory;
      const result = await rpc().getSnapshot({}, directory ? { location: { directory } } : undefined);
      snapshot = JSON.parse(result.snapshotJson);
      showError(null);
      pre.textContent = formatSnapshot(snapshot);
      const status = snapshot.status;
      approveBtn.style.display = status === 'awaiting_approval' ? '' : 'none';
      rejectBtn.style.display = status === 'awaiting_approval' ? '' : 'none';
      stopBtn.style.display = ['planning', 'awaiting_approval', 'running', 'blocked'].includes(status) ? '' : 'none';
      resumeBtn.style.display = ['blocked', 'stopped', 'awaiting_directive'].includes(status) ? '' : 'none';
    } catch (error) {
      showError(error);
    }
  }

  const timer = setInterval(() => void refresh(), 4000);
  try {
    rpc().events?.on?.('changed', () => void refresh());
  } catch {
    // polling above still keeps the panel fresh
  }
  void refresh();
  return root;
}

function renderFooter(ctx) {
  const root = el('div', '');
  root.style.padding = '2px 10px';
  root.style.fontSize = '12px';
  root.style.opacity = '0.85';
  root.style.display = 'none';
  let wasConnected = false;
  const load = async () => {
    if (root.isConnected) wasConnected = true;
    else if (wasConnected) {
      clearInterval(timer);
      return;
    }
    try {
      const directory = ctx.sessions?.current?.()?.directory;
      const result = await ctx.client
        .rpc(AUTOWORKING_RPC)
        .getSnapshot({}, directory ? { location: { directory } } : undefined);
      const s = JSON.parse(result.snapshotJson);
      if (s.status !== 'idle') {
        root.textContent = `auto: ${s.status} · tur ${s.iteration}`;
        root.style.display = '';
      } else {
        root.style.display = 'none';
      }
    } catch {
      root.style.display = 'none';
    }
  };
  const timer = setInterval(() => void load(), 6000);
  void load();
  return root;
}

exports.default = {
  i18n: {
    en: { 'panel.title': 'auto-working', 'command.panel': 'Open auto-working panel' },
    tr: { 'panel.title': 'auto-working', 'command.panel': 'auto-working panelini aç' },
  },

  // Window setup: runs in every desktop window. Everything is guarded so a
  // host without the GUI contribution APIs simply contributes nothing.
  setup(ctx) {
    if (typeof ctx?.add !== 'function') return;
    let gui;
    try {
      gui = require('@opencode/plugin/gui');
    } catch {
      return;
    }
    const title = () => {
      try {
        return ctx.t?.('panel.title') ?? 'auto-working';
      } catch {
        return 'auto-working';
      }
    };
    const openPanel = () => {
      const session = ctx.sessions?.current?.();
      if (session) ctx.layout?.open?.(`${ctx.id}:main`, session);
    };
    try {
      if (gui?.Panel) {
        const mainTab = { id: 'main', get title() { return title(); }, closable: 'compact', fallback: true };
        ctx.add(gui.Panel, {
          id: 'main',
          region: 'side',
          list: (input) => (input?.open?.includes('main') ? [mainTab] : []),
          render: (props) => renderPanel(ctx, props),
        });
      }
    } catch { /* panel is best-effort */ }
    try {
      if (gui?.MenuItem) {
        ctx.add(gui.MenuItem, () => {
          const session = ctx.sessions?.current?.();
          return {
            menu: 'session.panel',
            id: 'open',
            title: title(),
            icon: 'folder',
            opened: !!session && ctx.layout?.state?.(`${ctx.id}:main`, session) !== 'closed',
            run: openPanel,
          };
        });
      }
    } catch { /* menu entry is best-effort */ }
    try {
      if (gui?.Command) {
        ctx.add(gui.Command, () => ({
          id: 'panel',
          title: title(),
          description: 'Mission durumu, kuyruk ve ölçüm trendi',
          slash: { name: 'autopanel' },
          run: () => openPanel(),
        }));
      }
    } catch { /* command is best-effort */ }
    try {
      if (gui?.Slot) {
        ctx.add(gui.Slot, {
          at: 'window.bottom',
          order: 10,
          render: () => renderFooter(ctx),
        });
      }
    } catch { /* footer slot is best-effort */ }
  },

  // Main-process setup: the panel talks to the server part directly via RPC.
  main(ctx) {
    try {
      ctx.log?.write?.('info', 'auto-working GUI ready');
    } catch { /* logging is best-effort */ }
  },
};

exports.AUTOWORKING_RPC = AUTOWORKING_RPC;
