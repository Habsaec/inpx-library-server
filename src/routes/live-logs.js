import { t, getLocale } from '../i18n.js';
import { cspNonceAttr } from '../middleware/security-headers.js';
import { renderAdminHelpLink } from '../templates/admin/helpers.js';

export function registerLiveLogsRoutes(app, { requireAdminWeb }) {
  app.get('/admin/live-logs', requireAdminWeb, (req, res) => {
    const title = t('admin.liveLogs.title');
    const csrf = req.csrfToken || '';
    const htmlLang = getLocale() === 'en' ? 'en' : 'ru';
    /* Строки для клиентского скрипта; JSON экранируем от «</script>». */
    const liveLogsI18n = JSON.stringify({
      pause: t('admin.liveLogs.pause'),
      resume: t('admin.liveLogs.resume'),
      connecting: t('admin.liveLogs.connecting'),
      live: t('admin.liveLogs.live'),
      snapshot: t('admin.liveLogs.snapshot'),
      reconnecting: t('admin.liveLogs.reconnecting'),
      lines: t('admin.liveLogs.lines'),
      filtered: t('admin.liveLogs.filtered'),
      snapshotFailed: t('admin.liveLogs.snapshotFailed'),
      context: t('admin.liveLogs.context')
    }).replace(/</g, '\\u003c');
    const html = `<!doctype html>
<html lang="${htmlLang}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  ${csrf ? `<meta name="csrf-token" content="${csrf}">` : ''}
  <title>${title}</title>
  <style>
    :root { --bg:#0f1218; --fg:#e6edf3; --muted:#9fb0c0; --border:#263140; --err:#ff6b6b; --warn:#ffcc66; --ok:#85d896; --panel:#141b24; --accent:#6cb3ff; }
    * { box-sizing:border-box; }
    body { margin:0; font:13px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background:var(--bg); color:var(--fg); }
    .bar { position:sticky; top:0; z-index:10; display:flex; flex-wrap:wrap; gap:8px; align-items:center; padding:10px 12px; border-bottom:1px solid var(--border); background:var(--panel); }
    .ll-title { margin:0 8px 0 0; font:600 14px/1.2 inherit; color:var(--fg); }
    .bar a,.bar button { color:var(--fg); background:#1d2733; border:1px solid var(--border); border-radius:6px; padding:6px 10px; text-decoration:none; cursor:pointer; font:inherit; }
    .bar button:hover,.bar a:hover { background:#233142; }
    .bar .admin-context-help { display:grid; place-items:center; width:30px; height:30px; padding:0; color:var(--muted); border-radius:50%; }
    .bar .admin-context-help:is(:hover,:focus-visible) { color:var(--accent); }
    @media (pointer:coarse) { .bar .admin-context-help { width:44px; height:44px; } }
    .bar label { color:var(--muted); font-size:12px; display:flex; align-items:center; gap:4px; }
    .bar select,.bar input[type="search"] { background:#0d1117; color:var(--fg); border:1px solid var(--border); border-radius:6px; padding:5px 8px; min-width:8rem; font:inherit; }
    .bar input[type="search"] { min-width:10rem; }
    .meta { margin-left:auto; color:var(--muted); font-size:12px; max-width:28rem; text-align:right; }
    #logs { padding:10px 12px 24px; }
    .line { padding:8px 0 10px; border-bottom:1px solid rgba(159,176,192,.12); }
    .line-head { display:flex; flex-wrap:wrap; gap:6px 10px; align-items:baseline; margin-bottom:4px; }
    .line .t { color:var(--muted); font-size:12px; }
    .line .iso { color:#6e7a87; font-size:11px; margin-left:4px; }
    .badge { font-size:11px; padding:2px 7px; border-radius:4px; background:#1d2733; border:1px solid var(--border); color:var(--muted); }
    .badge.lvl-error { border-color:#8b3a3a; color:var(--err); }
    .badge.lvl-warn { border-color:#6b5a2a; color:var(--warn); }
    .badge.lvl-debug { border-color:#2d5a3a; color:var(--ok); }
    .badge.cat { border-color:#2a4a6b; color:var(--accent); }
    .msg { white-space:pre-wrap; word-break:break-word; margin:2px 0 0; }
    .line.error .msg { color:var(--err); }
    .line.warn .msg { color:var(--warn); }
    .line.debug .msg { color:var(--ok); }
    details.ctx { margin-top:6px; font-size:12px; color:var(--muted); }
    details.ctx summary { cursor:pointer; color:var(--accent); user-select:none; }
    details.ctx pre { margin:6px 0 0; padding:8px 10px; background:#0d1117; border:1px solid var(--border); border-radius:6px; overflow:auto; max-height:22rem; color:var(--fg); font-size:11px; line-height:1.4; }
  </style>
</head>
<body>
  <div class="bar">
    <h1 class="ll-title">${title}</h1>
    ${renderAdminHelpLink('live-logs-controls')}
    <a href="/admin">${t('admin.liveLogs.back')}</a>
    <a href="/api/admin/runtime-logs/download" target="_blank" rel="noopener noreferrer" title="${t('admin.liveLogs.download') + ' ' + t('common.newTab')}" aria-label="${t('admin.liveLogs.download') + ' ' + t('common.newTab')}">${t('admin.liveLogs.download')}</a>
    <label>${t('admin.liveLogs.level')} <select id="levelF" aria-label="${t('admin.liveLogs.levelFilterAria')}"><option value="">${t('admin.liveLogs.levelAll')}</option><option value="error">error</option><option value="warn">warn</option><option value="info">info</option><option value="debug">debug</option></select></label>
    <label>${t('admin.liveLogs.source')} <input type="search" id="srcF" placeholder="${t('admin.liveLogs.filterPlaceholder')}" autocomplete="off"></label>
    <label>${t('admin.liveLogs.message')} <input type="search" id="msgF" placeholder="${t('admin.liveLogs.filterPlaceholder')}" autocomplete="off"></label>
    <button id="pauseBtn" type="button">${t('admin.liveLogs.pause')}</button>
    <button id="clearBtn" type="button">${t('admin.liveLogs.clear')}</button>
    <span class="meta" id="meta">${t('admin.liveLogs.connecting')}</span>
  </div>
  <div id="logs"></div>
  <script type="application/json" id="live-logs-i18n">${liveLogsI18n}</script>
  <script${cspNonceAttr()}>
    const LL = JSON.parse(document.getElementById('live-logs-i18n').textContent || '{}');
    /* {{key}}-подстановка без regex: inline-скрипт живёт в template literal сервера, где '\w' съедается. */
    const llFmt = (tpl, vars) => Object.keys(vars).reduce((acc, key) => acc.split('{{' + key + '}}').join(String(vars[key])), String(tpl || ''));
    const logsEl = document.getElementById('logs');
    const metaEl = document.getElementById('meta');
    const pauseBtn = document.getElementById('pauseBtn');
    const clearBtn = document.getElementById('clearBtn');
    const levelF = document.getElementById('levelF');
    const srcF = document.getElementById('srcF');
    const msgF = document.getElementById('msgF');
    let autoscroll = true;
    const maxBuffer = 5000;
    const maxDomLines = 5000;
    let buffer = [];
    let streamState = LL.connecting || 'connecting';
    function matches(entry) {
      const lv = levelF.value;
      const ns = (srcF.value || '').trim().toLowerCase();
      const ms = (msgF.value || '').trim().toLowerCase();
      if (lv && String(entry.level || '') !== lv) return false;
      if (ns && !String(entry.source || '').toLowerCase().includes(ns)) return false;
      if (ms && !String(entry.message || '').toLowerCase().includes(ms)) return false;
      return true;
    }
    function trimDom() {
      while (logsEl.childElementCount > maxDomLines) logsEl.removeChild(logsEl.firstChild);
    }
    function appendDomLine(entry) {
      const lvl = String(entry.level || 'info');
      const row = document.createElement('div');
      row.className = 'line ' + lvl;
      const head = document.createElement('div');
      head.className = 'line-head';
      const t = document.createElement('span');
      t.className = 't';
      t.textContent = '[' + (entry.createdAt || '') + ']';
      if (entry.createdAtIso) {
        const iso = document.createElement('span');
        iso.className = 'iso';
        iso.textContent = entry.createdAtIso;
        t.appendChild(iso);
      }
      head.appendChild(t);
      const bLvl = document.createElement('span');
      bLvl.className = 'badge lvl-' + lvl;
      bLvl.textContent = lvl.toUpperCase();
      head.appendChild(bLvl);
      const bSrc = document.createElement('span');
      bSrc.className = 'badge';
      bSrc.textContent = String(entry.source || 'app');
      head.appendChild(bSrc);
      if (entry.pid != null) {
        const bPid = document.createElement('span');
        bPid.className = 'badge';
        bPid.textContent = 'pid ' + entry.pid;
        head.appendChild(bPid);
      }
      if (entry.hostname) {
        const bH = document.createElement('span');
        bH.className = 'badge';
        bH.textContent = entry.hostname;
        head.appendChild(bH);
      }
      if (entry.uptimeSec != null) {
        const bU = document.createElement('span');
        bU.className = 'badge';
        bU.textContent = 'uptime ' + entry.uptimeSec + 's';
        head.appendChild(bU);
      }
      if (entry.meta && entry.meta.category) {
        const bC = document.createElement('span');
        bC.className = 'badge cat';
        bC.textContent = String(entry.meta.category);
        head.appendChild(bC);
      }
      row.appendChild(head);
      const msg = document.createElement('div');
      msg.className = 'msg';
      msg.textContent = String(entry.message || '');
      row.appendChild(msg);
      if (entry.meta && Object.keys(entry.meta).length) {
        let json = '';
        try { json = JSON.stringify(entry.meta, null, 2); } catch (e) { json = String(e); }
        if (json && json !== '{}') {
          const det = document.createElement('details');
          det.className = 'ctx';
          const sum = document.createElement('summary');
          sum.textContent = LL.context || 'Context';
          det.appendChild(sum);
          const pre = document.createElement('pre');
          pre.textContent = json;
          det.appendChild(pre);
          row.appendChild(det);
        }
      }
      logsEl.appendChild(row);
      trimDom();
      if (autoscroll) window.scrollTo({ top: document.body.scrollHeight, behavior: 'auto' });
    }
    function renderMeta() {
      let matched = 0;
      for (let i = 0; i < buffer.length; i++) {
        if (matches(buffer[i])) matched++;
      }
      const total = buffer.length;
      const hasF = !!(levelF.value || srcF.value.trim() || msgF.value.trim());
      const cnt = hasF ? llFmt(LL.filtered, { matched, total }) : llFmt(LL.lines, { n: matched });
      metaEl.textContent = streamState + ' · ' + cnt;
    }
    function renderAll() {
      logsEl.innerHTML = '';
      for (let i = 0; i < buffer.length; i++) {
        if (matches(buffer[i])) appendDomLine(buffer[i]);
      }
      renderMeta();
    }
    function pushEntry(entry) {
      buffer.push(entry);
      while (buffer.length > maxBuffer) buffer.shift();
      if (matches(entry)) appendDomLine(entry);
      renderMeta();
    }
    function hydrate(list) {
      buffer = (list || []).slice(-maxBuffer);
      renderAll();
    }
    pauseBtn.addEventListener('click', () => {
      autoscroll = !autoscroll;
      pauseBtn.textContent = autoscroll ? LL.pause : LL.resume;
    });
    clearBtn.addEventListener('click', () => { buffer = []; logsEl.innerHTML = ''; renderMeta(); });
    [levelF, srcF, msgF].forEach((el) => el.addEventListener('input', renderAll));
    [levelF, srcF, msgF].forEach((el) => el.addEventListener('change', renderAll));
    fetch('/api/admin/runtime-logs?limit=800', { credentials: 'same-origin' })
      .then(r => r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)))
      .then(data => { streamState = LL.snapshot || 'snapshot'; hydrate(data.logs); })
      .catch(err => { metaEl.textContent = llFmt(LL.snapshotFailed, { error: err.message }); });
    const es = new EventSource('/api/admin/runtime-logs/stream?limit=800');
    es.onopen = () => { streamState = LL.live || 'live'; renderMeta(); };
    es.onmessage = (e) => {
      try {
        const payload = JSON.parse(e.data || '{}');
        if (payload.type === 'snapshot') hydrate(payload.logs || []);
        else if (payload.type === 'log' && payload.entry) pushEntry(payload.entry);
      } catch (err) {}
    };
    es.onerror = () => { streamState = LL.reconnecting || 'reconnecting'; renderMeta(); };
  </script>
</body>
</html>`;
    res.type('text/html; charset=utf-8').send(html);
  });
}
