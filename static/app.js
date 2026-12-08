const $ = (id) => document.getElementById(id);

let cachedRuns = [];
let activeRun = null;
let currentFilter = 'all';
let autoRefresh = true;
let pollTimer = null;

const VIEW_TITLES = {
  overview: 'Overview',
  pipeline: 'Pipeline',
  history: 'Run history',
  services: 'Services',
};

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));

function showToast(message, type = 'info') {
  const container = $('toastContainer');
  if (!container) return;
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.innerHTML = `<span>${escapeHtml(message)}</span><button type="button" class="toast-close" aria-label="Dismiss">✕</button>`;
  toast.querySelector('.toast-close').addEventListener('click', () => toast.remove());
  container.appendChild(toast);
  setTimeout(() => {
    if (toast.isConnected) toast.remove();
  }, 5500);
}

async function api(url, opts) {
  const res = await fetch(url, opts);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body.error || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return body;
}

function prettyDuration(ms) {
  if (ms === null || ms === undefined) return '—';
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function switchView(viewName) {
  const target = VIEW_TITLES[viewName] ? viewName : 'overview';
  document.querySelectorAll('.view').forEach((el) => el.classList.remove('active'));
  document.querySelectorAll('.nav[data-view]').forEach((el) => el.classList.remove('active'));
  const viewEl = $(`view-${target}`);
  if (viewEl) viewEl.classList.add('active');
  const navEl = document.querySelector(`.nav[data-view="${target}"]`);
  if (navEl) navEl.classList.add('active');
  $('crumbView').textContent = VIEW_TITLES[target];
}

function renderTrendChart(runs) {
  const wrap = $('trendChartWrap');
  if (!runs.length) {
    wrap.innerHTML = '<div class="chart-empty">No completed runs yet. Trigger <strong>Run tests</strong> to plot real execution latency.</div>';
    return;
  }
  const recent = runs.slice(0, 12).reverse();
  const maxMs = Math.max(...recent.map((r) => r.duration_ms || 300), 500);
  const width = 760;
  const height = 140;
  const padX = 28;
  const padTop = 18;
  const padBot = 24;
  const chartH = height - padTop - padBot;
  const slotW = (width - padX * 2) / recent.length;
  const barW = Math.min(34, Math.max(14, slotW * 0.56));

  const bars = recent
    .map((r, i) => {
      const val = r.duration_ms || 250;
      const barH = Math.max(8, Math.round((val / maxMs) * chartH));
      const x = Math.round(padX + i * slotW + (slotW - barW) / 2);
      const y = height - padBot - barH;
      const color =
        r.status === 'success' ? '#56d9a3' : r.status === 'failed' ? '#ff7b86' : '#ffc17b';
      const label = `#${r.id}`;
      const title = `${label} · ${r.kind} · ${r.status.toUpperCase()} · ${prettyDuration(r.duration_ms)}`;
      return `
        <g>
          <title>${escapeHtml(title)}</title>
          <rect x="${x}" y="${y}" width="${barW}" height="${barH}" rx="4" fill="${color}" opacity="0.88"></rect>
          <text x="${x + barW / 2}" y="${y - 5}" text-anchor="middle" fill="#9fb0c6" font-size="9" font-family="JetBrains Mono, monospace">${escapeHtml(prettyDuration(r.duration_ms))}</text>
          <text x="${x + barW / 2}" y="${height - 6}" text-anchor="middle" fill="#7c8fa8" font-size="9.5" font-family="JetBrains Mono, monospace">${escapeHtml(label)}</text>
        </g>`;
    })
    .join('');

  wrap.innerHTML = `<svg class="chart-svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="Execution duration trend">
    <line x1="${padX}" y1="${height - padBot}" x2="${width - padX}" y2="${height - padBot}" stroke="#233044" stroke-width="1"/>
    ${bars}
  </svg>`;
}

function renderRows(runs, limit = null) {
  const list = limit ? runs.slice(0, limit) : runs;
  if (!list.length) {
    return '<tr><td colspan="6" class="empty">No matching executions found.</td></tr>';
  }
  return list
    .map(
      (r) => `
      <tr>
        <td>#${r.id}</td>
        <td>${r.kind === 'tests' ? 'Unit tests' : 'Docker build'}</td>
        <td>${escapeHtml((r.started_at || '').replace('T', ' ').slice(0, 19))}</td>
        <td>${prettyDuration(r.duration_ms)}</td>
        <td><span class="chip ${escapeHtml(r.status)}">${escapeHtml(r.status.toUpperCase())}</span></td>
        <td><button type="button" class="logBtn" data-id="${r.id}">View logs →</button></td>
      </tr>`
    )
    .join('');
}

function applyHistoryFilters() {
  const q = ($('historySearch')?.value || '').trim().toLowerCase();
  const filtered = cachedRuns.filter((r) => {
    const matchesPill =
      currentFilter === 'all' ||
      r.status === currentFilter ||
      r.kind === currentFilter;
    if (!matchesPill) return false;
    if (!q) return true;
    const hay = `#${r.id} ${r.kind} ${r.status} ${r.started_at}`.toLowerCase();
    return hay.includes(q);
  });
  $('historyRunRows').innerHTML = renderRows(filtered);
}

function updatePipelineView(runs, health) {
  const latest = runs[0];
  const latestTest = runs.find((r) => r.kind === 'tests');
  const latestDocker = runs.find((r) => r.kind === 'docker');

  const testCard = $('stageTests');
  const testChip = $('stageTestsChip');
  const dockerCard = $('stageDocker');
  const dockerChip = $('stageDockerChip');

  testCard.className = 'stage-card';
  if (latestTest) {
    if (latestTest.status === 'running') {
      testCard.classList.add('active-run');
      testChip.className = 'chip running';
      testChip.textContent = 'RUNNING';
      $('overviewTestStage').textContent = 'RUNNING';
    } else if (latestTest.status === 'success') {
      testCard.classList.add('done');
      testChip.className = 'chip success';
      testChip.textContent = 'PASSED';
      $('overviewTestStage').textContent = 'PASSED';
    } else {
      testCard.classList.add('fail');
      testChip.className = 'chip failed';
      testChip.textContent = 'FAILED';
      $('overviewTestStage').textContent = 'FAILED';
    }
    $('stageTestsMeta').textContent = `Last run #${latestTest.id} · ${prettyDuration(latestTest.duration_ms)}`;
  } else {
    testChip.className = 'chip idle';
    testChip.textContent = 'IDLE';
    $('overviewTestStage').textContent = 'READY';
  }

  dockerCard.className = 'stage-card';
  if (latestDocker) {
    if (latestDocker.status === 'running') {
      dockerCard.classList.add('active-run');
      dockerChip.className = 'chip running';
      dockerChip.textContent = 'RUNNING';
    } else if (latestDocker.status === 'success') {
      dockerCard.classList.add('done');
      dockerChip.className = 'chip success';
      dockerChip.textContent = 'BUILT';
    } else {
      dockerCard.classList.add('fail');
      dockerChip.className = 'chip failed';
      dockerChip.textContent = 'FAILED';
    }
  } else {
    dockerChip.className = 'chip idle';
    dockerChip.textContent = health.docker_enabled ? 'READY' : 'GUARDED';
  }

  if (latest) {
    $('pipeStateTag').textContent = latest.status.toUpperCase();
    $('pipePreviewTitle').textContent = `Run #${latest.id} · ${latest.kind} (${latest.status.toUpperCase()})`;
    $('pipePreviewOutput').textContent =
      latest.output || 'Job is currently running. Output will appear here upon completion...';
  }
}

function updateServicesView(health, sysInfo) {
  $('svcRuntimeTag').textContent = health.environment.toUpperCase();
  $('svcFlaskSub').textContent = `Python ${health.python_version} · Uptime ${Math.floor(health.uptime_seconds / 60)}m ${health.uptime_seconds % 60}s`;
  $('svcFlaskStatus').textContent = 'Online';
  $('svcFlaskStatus').className = 'status';

  $('svcDbSub').textContent = `SQLite data/pipeline.db (${sysInfo.db_size_kb} KB)`;
  $('dbSizeSub').textContent = `SQLite (${sysInfo.db_size_kb} KB)`;
  $('pyVersionSub').textContent = `Python ${health.python_version} · ${health.environment}`;

  $('svcDockerStatus').textContent = health.docker_enabled ? 'Enabled' : 'Guarded';
  $('svcAzureStatus').textContent = health.azure_connected ? 'Connected' : 'Local mode';
  $('svcAzureStatus').className = health.azure_connected ? 'status' : 'unknown';

  const artifacts = sysInfo.artifacts || {};
  const entries = Object.entries(artifacts);
  $('artifactsList').innerHTML = entries.length
    ? entries
        .map(
          ([name, ok]) => `
        <div class="artifact-row">
          <span>${escapeHtml(name)}</span>
          <span class="chip ${ok ? 'success' : 'failed'}">${ok ? 'VERIFIED' : 'MISSING'}</span>
        </div>`
        )
        .join('')
    : '<div class="empty">No artifacts reported.</div>';
}

function formatHighlightedLog(text) {
  const lines = (text || 'Job is still running. Refresh to see logs after completion.').split('\n');
  return lines
    .map((line) => {
      let cls = 'log-line';
      if (/\b(PASSED|passed|success|OK)\b/.test(line)) cls += ' pass';
      else if (/\b(FAILED|ERROR|failed|Exception|Traceback)\b/.test(line)) cls += ' fail';
      else if (/\b(WARNING|SKIPPED|WARN)\b/.test(line)) cls += ' warn';
      return `<div class="${cls}">${escapeHtml(line) || '&nbsp;'}</div>`;
    })
    .join('');
}

function openLogModal(run) {
  activeRun = run;
  $('logTitle').textContent = `Run #${run.id} · ${run.kind === 'tests' ? 'Unit tests' : 'Docker build'}`;
  $('logMeta').innerHTML = `
    <span class="chip ${escapeHtml(run.status)}">${escapeHtml(run.status.toUpperCase())}</span>
    <span class="tag">${escapeHtml(prettyDuration(run.duration_ms))}</span>
    <span class="tag">${escapeHtml((run.started_at || '').replace('T', ' ').slice(0, 19))} UTC</span>
  `;
  $('logOutput').innerHTML = formatHighlightedLog(run.output);
  $('logDialog').showModal();
}

async function refresh(manual = false) {
  const spinner = $('refreshSpinner');
  if (manual && spinner) spinner.classList.add('spinning');
  try {
    const [health, stats, history, sysInfo] = await Promise.all([
      api('/api/health'),
      api('/api/stats'),
      api('/api/runs'),
      api('/api/system-info'),
    ]);

    $('total').textContent = stats.total;
    $('success').textContent = stats.successful;
    $('rate').textContent = stats.success_rate === null ? '—' : `${stats.success_rate}%`;
    $('duration').textContent = prettyDuration(stats.avg_duration_ms);

    // Sync Sidebar + Service Health + Topbar Environment Pill
    $('sidebarStatusBox').classList.remove('offline');
    $('sidebarConnTitle').textContent = 'ONLINE · HEALTHY';
    $('sidebarConnSub').textContent = health.environment;

    $('healthTag').textContent = 'HEALTHY';
    $('healthTag').className = 'tag greenTag';
    $('apiStatus').textContent = 'Online';
    $('apiStatus').className = 'status';
    $('uptime').textContent = `${Math.floor(health.uptime_seconds / 60)}m ${health.uptime_seconds % 60}s`;

    $('envLabel').textContent = health.azure_connected ? 'AZURE LIVE' : 'LOCAL DEV';
    $('envPill').className = health.azure_connected ? 'envpill azure' : 'envpill';
    $('overviewRunnerTag').textContent = health.azure_connected ? 'CLOUD RUNNER' : 'LOCAL RUNNER';
    $('azureStatusText').textContent = health.azure_connected ? 'Connected' : 'Local mode';
    $('azureStatusText').className = health.azure_connected ? 'status' : 'unknown';

    $('dockerLabel').textContent = health.docker_enabled ? 'READY' : 'GUARDED';
    $('dockerStatus').textContent = health.docker_enabled ? 'Enabled' : 'Guarded';

    const busy = stats.running > 0;
    document.querySelectorAll('[data-trigger]').forEach((btn) => {
      btn.disabled = busy;
    });

    cachedRuns = history.runs || [];
    $('overviewRunRows').innerHTML = renderRows(cachedRuns, 10);
    applyHistoryFilters();
    renderTrendChart(cachedRuns);
    updatePipelineView(cachedRuns, health);
    updateServicesView(health, sysInfo);

    if (manual) {
      showToast('Dashboard telemetry refreshed.', 'success');
    }
  } catch (e) {
    $('sidebarStatusBox').classList.add('offline');
    $('sidebarConnTitle').textContent = 'OFFLINE';
    $('sidebarConnSub').textContent = 'API unreachable';
    $('healthTag').textContent = 'OFFLINE';
    $('healthTag').className = 'tag redTag';
    $('apiStatus').textContent = 'Offline';
    $('apiStatus').className = 'status offline';
    $('svcFlaskStatus').textContent = 'Offline';
    $('svcFlaskStatus').className = 'status offline';
    $('svcRuntimeTag').textContent = 'OFFLINE';
    $('svcRuntimeTag').className = 'tag redTag';
    if (manual) {
      showToast('Server Offline — Backend is unreachable', 'error');
    }
  } finally {
    if (spinner) spinner.classList.remove('spinning');
  }
}

async function startJob(kind) {
  $('feedback').textContent = `Starting ${kind} job...`;
  try {
    const data = await api('/api/runs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind }),
    });
    $('feedback').textContent = `Job #${data.id} started. Live results update automatically.`;
    showToast(`Started ${kind} job #${data.id}.`, 'info');
    await refresh(false);
  } catch (e) {
    if (e.status === 403 && kind === 'docker') {
      const msg =
        'Docker builds are disabled by default for security (set ENABLE_DOCKER_BUILDS=1 locally). Production images are built & pushed via GitHub Actions CI.';
      $('feedback').textContent = msg;
      showToast(msg, 'warn');
    } else if (!e.status) {
      const offlineMsg = 'Server Offline — Backend is unreachable';
      $('feedback').textContent = offlineMsg;
      showToast(offlineMsg, 'error');
      document.querySelectorAll('[data-trigger]').forEach((btn) => {
        btn.disabled = false;
      });
      await refresh(false);
    } else {
      $('feedback').textContent = e.message;
      showToast(e.message, 'error');
      document.querySelectorAll('[data-trigger]').forEach((btn) => {
        btn.disabled = false;
      });
    }
  }
}

async function runHealthProbe() {
  const endpoints = ['/api/health', '/api/stats', '/api/runs', '/api/system-info'];
  const tbody = $('healthProbeRows');
  tbody.innerHTML = '<tr><td colspan="5" class="empty">Probing endpoints...</td></tr>';
  const results = [];

  for (const ep of endpoints) {
    const t0 = performance.now();
    try {
      const res = await fetch(ep, { cache: 'no-store' });
      const ms = Math.round(performance.now() - t0);
      results.push({ ep, status: res.status, ms, ok: res.ok });
    } catch {
      const ms = Math.round(performance.now() - t0);
      results.push({ ep, status: 'ERR', ms, ok: false });
    }
  }

  tbody.innerHTML = results
    .map(
      (r) => `
      <tr>
        <td><code>${escapeHtml(r.ep)}</code></td>
        <td>GET</td>
        <td>${escapeHtml(String(r.status))}</td>
        <td>${r.ms} ms</td>
        <td><span class="chip ${r.ok ? 'success' : 'failed'}">${r.ok ? 'HEALTHY' : 'FAILED'}</span></td>
      </tr>`
    )
    .join('');

  $('probeTimestamp').textContent = new Date().toLocaleTimeString();
  showToast('Live endpoint health probe completed.', 'success');
}

function setAutoRefresh(enabled) {
  autoRefresh = enabled;
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  const btn = $('autoRefreshBtn');
  if (autoRefresh) {
    pollTimer = setInterval(() => refresh(false), 4000);
    btn.classList.remove('off');
    btn.classList.add('on');
    $('autoRefreshLabel').textContent = 'Live 4s: ON';
  } else {
    btn.classList.remove('on');
    btn.classList.add('off');
    $('autoRefreshLabel').textContent = 'Live 4s: OFF';
  }
}

// Navigation
document.querySelectorAll('.nav[data-view]').forEach((btn) => {
  btn.addEventListener('click', () => switchView(btn.dataset.view));
});
$('viewAllHistoryBtn').addEventListener('click', () => switchView('history'));

// Trigger buttons
document.querySelectorAll('[data-trigger]').forEach((btn) => {
  btn.addEventListener('click', () => startJob(btn.dataset.trigger));
});

// Topbar & Refresh controls
$('topRefreshBtn').addEventListener('click', () => refresh(true));
$('overviewRefreshBtn').addEventListener('click', () => refresh(true));
$('autoRefreshBtn').addEventListener('click', () => {
  setAutoRefresh(!autoRefresh);
  showToast(`Auto-refresh turned ${autoRefresh ? 'ON' : 'OFF'}.`, 'info');
});

// Team Info Modal
$('teamInfoBtn').addEventListener('click', () => $('teamDialog').showModal());
$('closeTeamDialog').addEventListener('click', () => $('teamDialog').close());

// History search & filters
$('historySearch').addEventListener('input', applyHistoryFilters);
$('filterPills').addEventListener('click', (e) => {
  const pill = e.target.closest('.pill[data-filter]');
  if (!pill) return;
  currentFilter = pill.dataset.filter;
  document.querySelectorAll('#filterPills .pill').forEach((p) => p.classList.remove('active'));
  pill.classList.add('active');
  applyHistoryFilters();
});

// Log Modal triggers (Overview & History tables)
[$('overviewRunRows'), $('historyRunRows')].forEach((tbody) => {
  tbody.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-id]');
    if (!btn) return;
    const run = cachedRuns.find((r) => r.id === Number(btn.dataset.id));
    if (run) openLogModal(run);
  });
});

$('closeDialog').addEventListener('click', () => $('logDialog').close());

$('copyLogBtn').addEventListener('click', async () => {
  if (!activeRun) return;
  try {
    await navigator.clipboard.writeText(activeRun.output || '');
    showToast(`Copied logs for Run #${activeRun.id}.`, 'success');
  } catch {
    showToast('Clipboard permission blocked by browser.', 'warn');
  }
});

$('downloadLogBtn').addEventListener('click', () => {
  if (!activeRun) return;
  const blob = new Blob([activeRun.output || ''], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `run-${activeRun.id}-${activeRun.kind}.txt`;
  a.click();
  URL.revokeObjectURL(url);
  showToast(`Downloaded run-${activeRun.id}-${activeRun.kind}.txt`, 'success');
});

$('pipeCopyBtn').addEventListener('click', async () => {
  const text = $('pipePreviewOutput').textContent || '';
  try {
    await navigator.clipboard.writeText(text);
    showToast('Copied latest pipeline output.', 'success');
  } catch {
    showToast('Clipboard permission blocked by browser.', 'warn');
  }
});

$('runHealthCheckBtn').addEventListener('click', runHealthProbe);

// Initialize
refresh(false);
setAutoRefresh(true);
