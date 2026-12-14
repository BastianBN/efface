const $ = (id) => document.getElementById(id);

let currentRange = 'fine'; // 'fine' (15m) | 'coarse' (24h)
let paused = false;
let latestData = null;

function formatDuration(seconds) {
  const s = Math.max(0, Math.floor(seconds || 0));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return `${m}m ${remS}s`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  if (h < 24) return `${h}h ${remM}m`;
  const d = Math.floor(h / 24);
  return `${d}d ${h % 24}h`;
}

function createSvgEl(tag, attrs = {}) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  return node;
}

function renderChart(points) {
  const wrap = $('chart-wrap');
  wrap.replaceChildren();

  const width = 920;
  const height = 210;
  const pad = { top: 14, right: 16, bottom: 26, left: 36 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const svg = createSvgEl('svg', { viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': 'Connections history chart' });

  const safePoints = points.length > 0 ? points : [{ ts: Date.now(), connected: 0, activeRooms: 0, waiting: 0 }];
  let maxVal = 4;
  for (const p of safePoints) {
    maxVal = Math.max(maxVal, p.connected, p.activeRooms, p.waiting);
  }
  // Round Y max neatly
  const yMax = Math.ceil(maxVal / 4) * 4;

  // Horizontal grid lines + Y labels
  for (let i = 0; i <= 4; i += 1) {
    const val = Math.round((yMax * i) / 4);
    const y = pad.top + plotH - (plotH * i) / 4;
    svg.appendChild(
      createSvgEl('line', {
        x1: pad.left,
        y1: y,
        x2: width - pad.right,
        y2: y,
        stroke: '#273142',
        'stroke-width': 1,
      })
    );
    const label = createSvgEl('text', {
      x: pad.left - 8,
      y: y + 4,
      fill: '#8b98ae',
      'font-size': 11,
      'text-anchor': 'end',
    });
    label.textContent = String(val);
    svg.appendChild(label);
  }

  const xFor = (idx) => {
    if (safePoints.length <= 1) return pad.left + plotW;
    return pad.left + (plotW * idx) / (safePoints.length - 1);
  };
  const yFor = (val) => pad.top + plotH - (plotH * Math.min(val, yMax)) / yMax;

  function drawSeries(key, stroke, fillOpacity = 0) {
    if (safePoints.length === 1) {
      svg.appendChild(
        createSvgEl('circle', {
          cx: xFor(0),
          cy: yFor(safePoints[0][key]),
          r: 4,
          fill: stroke,
        })
      );
      return;
    }

    const coords = safePoints.map((p, idx) => `${xFor(idx).toFixed(1)},${yFor(p[key]).toFixed(1)}`);
    if (fillOpacity > 0) {
      const area = `M ${xFor(0).toFixed(1)},${(pad.top + plotH).toFixed(1)} L ${coords.join(' L ')} L ${xFor(safePoints.length - 1).toFixed(1)},${(pad.top + plotH).toFixed(1)} Z`;
      svg.appendChild(createSvgEl('path', { d: area, fill: stroke, 'fill-opacity': fillOpacity }));
    }
    svg.appendChild(
      createSvgEl('polyline', {
        points: coords.join(' '),
        fill: 'none',
        stroke,
        'stroke-width': 2.2,
        'stroke-linejoin': 'round',
        'stroke-linecap': 'round',
      })
    );
  }

  drawSeries('connected', '#5ca2ff', 0.14);
  drawSeries('activeRooms', '#2ec486', 0.12);
  drawSeries('waiting', '#e89b32', 0);

  // Start & end time labels
  const fmt = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
  const firstLabel = createSvgEl('text', {
    x: pad.left,
    y: height - 6,
    fill: '#8b98ae',
    'font-size': 11,
  });
  firstLabel.textContent = fmt.format(new Date(safePoints[0].ts));
  svg.appendChild(firstLabel);

  const lastLabel = createSvgEl('text', {
    x: width - pad.right,
    y: height - 6,
    fill: '#8b98ae',
    'font-size': 11,
    'text-anchor': 'end',
  });
  lastLabel.textContent = fmt.format(new Date(safePoints[safePoints.length - 1].ts));
  svg.appendChild(lastLabel);

  wrap.appendChild(svg);
}

function renderCountries(countriesMap) {
  const list = $('country-list');
  list.replaceChildren();

  const entries = Object.entries(countriesMap || {}).sort((a, b) => b[1] - a[1]);
  const total = entries.reduce((sum, [, c]) => sum + c, 0);
  $('country-total').textContent = `${total} active`;

  if (entries.length === 0) {
    const p = document.createElement('p');
    p.className = 'empty';
    p.textContent = 'No active connections right now.';
    list.appendChild(p);
    return;
  }

  const max = entries[0][1] || 1;
  for (const [code, count] of entries.slice(0, 12)) {
    const row = document.createElement('div');
    row.className = 'bar-row';

    const codeEl = document.createElement('span');
    codeEl.className = 'bar-code';
    codeEl.textContent = code;

    const track = document.createElement('div');
    track.className = 'bar-track';

    const fill = document.createElement('div');
    fill.className = 'bar-fill';
    fill.style.width = `${Math.max(6, Math.round((count / max) * 100))}%`;
    track.appendChild(fill);

    const countEl = document.createElement('span');
    countEl.className = 'bar-count';
    countEl.textContent = String(count);

    row.appendChild(codeEl);
    row.appendChild(track);
    row.appendChild(countEl);
    list.appendChild(row);
  }
}

function render(data) {
  latestData = data;
  $('meta-uptime').textContent = `Uptime: ${formatDuration(data.uptimeSeconds)}`;
  $('meta-ram').textContent = `RAM: ${data.process.rssMB} MB (heap ${data.process.heapUsedMB} MB)`;

  $('kpi-connected').textContent = String(data.live.connected);
  $('kpi-connected-sub').textContent = `Peak: ${data.peaks.connected}`;

  $('kpi-rooms').textContent = String(data.live.activeRooms);
  $('kpi-rooms-sub').textContent = `${data.live.chatting} chatting (peak ${data.peaks.activeRooms} rooms)`;

  $('kpi-waiting').textContent = String(data.live.waiting);
  $('kpi-idle-sub').textContent = `${data.live.idle} idle`;

  $('kpi-avg-dur').textContent = formatDuration(data.totals.avgChatDurationSec);
  $('kpi-matches-sub').textContent = `${data.totals.matches} matches total`;

  $('tot-conns').textContent = String(data.totals.connections);
  $('tot-matches').textContent = String(data.totals.matches);
  $('tot-skips').textContent = String(data.totals.skips);
  $('tot-msgs').textContent = String(data.totals.messagesRelayed);
  $('sec-burst').textContent = String(data.security.blockedUpgradesBurst);
  $('sec-bots').textContent = String(data.security.botDisconnects);
  $('sec-msg-rl').textContent = String(data.security.rateLimitedMsgs);
  $('sec-act-rl').textContent = String(data.security.rateLimitedActions);
  $('sec-origins').textContent = String(data.security.blockedOrigins);

  $('last-updated').textContent = `Updated ${new Date(data.now).toLocaleTimeString()}`;

  $('chart-title').textContent =
    currentRange === 'fine'
      ? 'Connections & Active Chats (last 15 min)'
      : 'Connections & Active Chats (last 24 hours)';
  renderChart(currentRange === 'fine' ? data.history.fine : data.history.coarse);
  renderCountries(data.live.countries);
}

async function poll() {
  if (paused) return;
  try {
    const res = await fetch('/api/metrics', { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP error');
    const data = await res.json();
    $('live-dot').classList.remove('is-error');
    render(data);
  } catch {
    $('live-dot').classList.add('is-error');
  }
}

document.querySelectorAll('.seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    currentRange = btn.dataset.range;
    document.querySelectorAll('.seg-btn').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.range === currentRange);
    });
    if (latestData) render(latestData);
  });
});

$('btn-pause').addEventListener('click', () => {
  paused = !paused;
  $('btn-pause').textContent = paused ? 'Resume' : 'Pause';
  $('live-dot').classList.toggle('is-paused', paused);
  if (!paused) poll();
});

poll();
setInterval(poll, 3000);
