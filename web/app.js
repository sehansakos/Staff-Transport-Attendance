/* ==========================================================
 *  Staff Transport QR Scanner – runs on the conductor's phone
 *  - Camera QR scanning (html5-qrcode) + hardware scanner input
 *  - Works offline: scans are queued and synced automatically
 * ========================================================== */
(function () {
  'use strict';

  const CFG = window.APP_CONFIG || {};
  const KEYS = { session: 'tqa_session', queue: 'tqa_queue', roster: 'tqa_roster', history: 'tqa_history' };
  const $ = (id) => document.getElementById(id);

  const load = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch (e) { return d; } };
  const save = (k, v) => localStorage.setItem(k, JSON.stringify(v));

  let session = load(KEYS.session, null);   // {busId, pin, busNumber, route, company, cutoff, allowManual}
  let queue = load(KEYS.queue, []);          // scans waiting to be sent
  let roster = load(KEYS.roster, { byId: {}, updated: 0 });
  let history = load(KEYS.history, []);      // local scan results (last 3 days)
  let scanner = null;
  let lastCode = '', lastCodeAt = 0;
  let syncing = false;
  let lastPos = null;
  let audioCtx = null;
  let wakeLock = null;

  /* ---------------- helpers ---------------- */
  function pad(n) { return String(n).padStart(2, '0'); }
  function todayKey(d) { d = d || new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function timeStr(d) { return pad(d.getHours()) + ':' + pad(d.getMinutes()); }
  function tripOf(d) { return (d || new Date()).getHours() < (session && session.cutoff != null ? session.cutoff : 12) ? 'Morning' : 'Evening'; }
  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }
  function escapeHtml(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

  function parseCode(code) {
    const c = String(code || '').trim();
    let m = c.match(/^TRP\|([A-Za-z0-9_-]{1,20})\|([A-Za-z0-9]{4,20})$/);
    if (m) return { method: 'QR', empId: m[1], token: m[2] };
    m = c.match(/^([A-Za-z0-9_-]{2,20})$/);
    if (m) return { method: 'MANUAL', empId: m[1], token: '' };
    return { method: 'UNKNOWN', empId: '', token: '' };
  }

  async function api(action, payload, timeoutMs) {
    if (!CFG.API_URL || CFG.API_URL.indexOf('PASTE_') !== -1) throw new Error('API_URL is not set in config.js');
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs || 15000);
    try {
      // No custom headers -> "simple" request (text/plain), so no CORS preflight to Apps Script
      const res = await fetch(CFG.API_URL, {
        method: 'POST',
        body: JSON.stringify(Object.assign({ action: action }, payload || {})),
        signal: ctrl.signal,
        redirect: 'follow',
      });
      return await res.json();
    } finally {
      clearTimeout(t);
    }
  }
  const auth = () => ({ busId: session.busId, pin: session.pin });
  const isNetworkError = (e) => e && (e.name === 'AbortError' || e instanceof TypeError);

  /* ---------------- feedback ---------------- */
  function beep(kind) {
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      const tones = kind === 'ok' ? [[1046, 0.12]] : kind === 'warn' ? [[660, 0.1], [660, 0.1]] : [[220, 0.45]];
      let t = audioCtx.currentTime;
      tones.forEach(([f, d]) => {
        const o = audioCtx.createOscillator(), g = audioCtx.createGain();
        o.frequency.value = f; o.type = 'square'; g.gain.value = 0.15;
        o.connect(g); g.connect(audioCtx.destination);
        o.start(t); o.stop(t + d); t += d + 0.08;
      });
    } catch (e) { /* no audio */ }
    if (navigator.vibrate) navigator.vibrate(kind === 'ok' ? 80 : kind === 'warn' ? [60, 60, 60] : 400);
  }

  function unlockAudio() {
    try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); audioCtx.resume(); } catch (e) { /* ignore */ }
  }

  let resultTimer = null;
  function showResult(kind, title, sub) {
    const box = $('result');
    box.className = 'result ' + kind;
    $('resTitle').textContent = title;
    $('resSub').textContent = sub || '';
    if (kind !== 'idle') beep(kind);
    clearTimeout(resultTimer);
    resultTimer = setTimeout(() => {
      box.className = 'result idle';
      $('resTitle').textContent = 'Ready';
      $('resSub').textContent = 'Scan the next card';
    }, 3500);
  }

  /* ---------------- rendering ---------------- */
  function render() {
    const today = todayKey(), trip = tripOf();
    const count = history.filter(h => h.date === today && h.trip === trip && h.ok).length;
    $('tripName').textContent = trip + ' trip – ' + today;
    $('tripCount').textContent = count;
    $('queueCount').textContent = queue.length;
    renderNet();

    const items = history.slice(-12).reverse();
    $('recentList').innerHTML = items.map(h => {
      const cls = h.pending && h.ok ? 'pending' : (h.ok ? (h.status === 'BOARDED_OTHER_BUS' ? 'warn' : 'ok') : 'bad');
      const label = h.pending ? 'saved' : (h.status || '');
      return '<li class="' + cls + '"><span>' + escapeHtml(h.time) + ' · <b>' + escapeHtml(h.name || h.empId) +
        '</b> <span class="muted">' + escapeHtml(h.empId) + '</span></span><span class="st">' + escapeHtml(label) + '</span></li>';
    }).join('') || '<li class="muted">No scans yet</li>';

    const n = Object.keys(roster.byId || {}).length;
    $('rosterInfo').textContent = n ? (n + ' employees cached · updated ' + new Date(roster.updated).toLocaleString()) : 'Employee list not downloaded yet';
  }

  function renderNet() {
    const on = navigator.onLine;
    $('netBadge').textContent = on ? 'Online' : 'Offline';
    $('netBadge').classList.toggle('off', !on);
    $('syncState').textContent = syncing ? 'Sending…' : (queue.length ? (on ? 'Will retry' : 'Saved on phone') : 'All synced ✓');
  }

  /* ---------------- login ---------------- */
  async function onLogin(e) {
    e.preventDefault();
    unlockAudio(); // browsers only allow sound after a tap
    const busId = $('busId').value.trim().toUpperCase();
    const pin = $('pin').value.trim();
    $('loginMsg').textContent = 'Checking…';
    $('loginBtn').disabled = true;
    try {
      const r = await api('login', { busId: busId, pin: pin });
      if (!r.ok) throw new Error(r.error === 'AUTH' ? 'Wrong Bus ID or PIN, or bus is inactive.' : ('Error: ' + r.error));
      session = {
        busId: r.bus.id, pin: pin, busNumber: r.bus.number, route: r.bus.route,
        company: r.settings.company, cutoff: r.settings.cutoff, allowManual: r.settings.allowManual,
      };
      save(KEYS.session, session);
      $('loginMsg').textContent = 'Downloading employee list…';
      await refreshRoster();
      $('loginMsg').textContent = '';
      showScanner();
    } catch (err) {
      $('loginMsg').textContent = isNetworkError(err) ? 'No internet. The first login needs internet.' : err.message;
    } finally {
      $('loginBtn').disabled = false;
    }
  }

  async function refreshRoster() {
    try {
      const r = await api('roster', auth(), 30000);
      if (r.ok) {
        const byId = {};
        r.employees.forEach(e => { byId[String(e.id).toUpperCase()] = e; });
        roster = { byId: byId, updated: Date.now() };
        save(KEYS.roster, roster);
      } else if (r.error === 'AUTH') {
        forceLogout('PIN changed – please log in again.');
      }
    } catch (e) { /* offline – keep cached list */ }
    if (session) render();
  }

  function showScanner() {
    $('loginView').classList.add('hidden');
    $('scanView').classList.remove('hidden');
    $('busTitle').textContent = session.busId + (session.busNumber ? ' · ' + session.busNumber : '');
    $('routeTitle').textContent = session.route || session.company || '';
    $('codeInput').placeholder = session.allowManual ? 'Employee ID or hardware-scanner input' : 'Hardware-scanner input';
    pruneHistory();
    render();
    requestWakeLock();
    startLocation();
    sync();
  }

  function forceLogout(msg) {
    stopCamera();
    session = null;
    localStorage.removeItem(KEYS.session);
    $('scanView').classList.add('hidden');
    $('menu').classList.add('hidden');
    $('loginView').classList.remove('hidden');
    $('loginMsg').textContent = msg || '';
  }

  /* ---------------- scanning ---------------- */
  function handleCode(raw, source) {
    const code = String(raw || '').trim();
    if (!code || !session) return;
    const nowMs = Date.now();
    if (code === lastCode && nowMs - lastCodeAt < 4000) return; // same card held in front of camera
    lastCode = code; lastCodeAt = nowMs;

    const p = parseCode(code);
    const d = new Date();
    const date = todayKey(d), trip = tripOf(d);
    const haveRoster = Object.keys(roster.byId || {}).length > 0;
    const emp = p.empId ? roster.byId[p.empId.toUpperCase()] : null;

    if (p.method === 'UNKNOWN' || (p.method === 'MANUAL' && source === 'camera')) {
      return showResult('bad', 'Not a transport card', 'This QR code does not belong to this system');
    }
    if (p.method === 'MANUAL' && !session.allowManual) {
      return showResult('bad', 'Manual entry disabled', 'Scan the QR card');
    }

    // Local checks (instant, also when offline). The server re-checks everything.
    let kind = 'ok', title, sub, ok = true, status = 'BOARDED';
    if (haveRoster && !emp) {
      kind = 'bad'; ok = false; status = 'INVALID_QR'; title = 'Unknown card'; sub = p.empId + ' is not in the active employee list';
    } else if (emp && p.method === 'QR' && emp.token && emp.token !== p.token) {
      kind = 'bad'; ok = false; status = 'INVALID_QR'; title = 'Card not valid'; sub = 'Old or copied card for ' + emp.name;
    } else {
      const empId = emp ? emp.id : p.empId;
      const dup = history.some(h => h.ok && h.empId.toUpperCase() === empId.toUpperCase() && h.date === date && h.trip === trip);
      if (dup) {
        return showResult('warn', 'Already scanned', (emp ? emp.name : empId) + ' · ' + trip + ' trip');
      }
      title = emp ? emp.name : p.empId;
      sub = emp ? (emp.dept || '') : 'Will be checked when online';
      if (emp && emp.bus && emp.bus.toUpperCase() !== session.busId) {
        kind = 'warn'; status = 'BOARDED_OTHER_BUS'; sub = (emp.dept ? emp.dept + ' · ' : '') + 'Assigned to ' + emp.bus;
      }
      if (p.method === 'MANUAL') sub += ' (manual)';
    }

    const scan = {
      clientId: uuid(), code: code, ts: d.toISOString(), offline: !navigator.onLine,
      lat: lastPos ? lastPos.lat : '', lng: lastPos ? lastPos.lng : '',
    };
    queue.push(scan);
    save(KEYS.queue, queue);

    history.push({
      clientId: scan.clientId, empId: emp ? emp.id : p.empId, name: emp ? emp.name : '',
      date: date, trip: trip, time: timeStr(d), ok: ok, status: status, pending: true,
    });
    save(KEYS.history, history);

    showResult(kind, title, sub);
    render();
    sync();
  }

  async function startCamera() {
    if (scanner) return;
    unlockAudio();
    scanner = new Html5Qrcode('reader', { verbose: false });
    try {
      await scanner.start(
        { facingMode: 'environment' },
        {
          fps: 10,
          qrbox: (w, h) => { const s = Math.floor(Math.min(w, h) * 0.7); return { width: s, height: s }; },
        },
        (text) => handleCode(text, 'camera'),
        () => { /* no code in this frame */ }
      );
      $('camBtn').textContent = 'Stop camera';
    } catch (err) {
      scanner = null;
      showResult('bad', 'Camera not available', 'Allow camera permission, then try again');
    }
  }

  async function stopCamera() {
    if (!scanner) return;
    try { await scanner.stop(); scanner.clear(); } catch (e) { /* ignore */ }
    scanner = null;
    $('camBtn').textContent = 'Start camera';
  }

  /* ---------------- sync ---------------- */
  async function sync() {
    if (!session) return;
    if (syncing || !queue.length || !navigator.onLine) { renderNet(); return; }
    syncing = true; renderNet();
    try {
      while (queue.length) {
        const batch = queue.slice(0, 50);
        const r = await api('sync', Object.assign(auth(), { scans: batch }), 45000);
        if (!r.ok) {
          if (r.error === 'AUTH') forceLogout('PIN changed – please log in again. Unsent scans are kept.');
          break;
        }
        const done = {};
        r.results.forEach(x => { done[x.clientId] = x; });
        queue = queue.filter(s => !done[s.clientId]);
        save(KEYS.queue, queue);

        history.forEach(h => {
          const x = done[h.clientId];
          if (!x) return;
          h.pending = false;
          if (x.status === 'ALREADY_SYNCED') return;
          h.status = x.status;
          h.ok = x.ok;
          if (x.name) h.name = x.name;
          // Server rejected something that looked fine locally (e.g. employee made inactive)
          if (!x.ok && x.status !== 'DUPLICATE' && Date.now() - lastCodeAt < 15000) {
            showResult('bad', x.status.replace(/_/g, ' '), (x.name || h.empId) + (x.message ? ' – ' + x.message : ''));
          }
        });
        save(KEYS.history, history);
      }
    } catch (e) {
      /* offline or timeout – try again later */
    } finally {
      syncing = false;
      render();
    }
  }

  function pruneHistory() {
    const cutoff = Date.now() - 3 * 86400000;
    history = history.filter(h => new Date(h.date + 'T00:00:00').getTime() >= cutoff || h.pending);
    save(KEYS.history, history);
  }

  /* ---------------- extras ---------------- */
  async function requestWakeLock() {
    try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch (e) { /* ignore */ }
  }

  function startLocation() {
    if (!CFG.CAPTURE_LOCATION || !navigator.geolocation) return;
    navigator.geolocation.watchPosition(
      (p) => { lastPos = { lat: p.coords.latitude.toFixed(6), lng: p.coords.longitude.toFixed(6) }; },
      () => { /* denied – scans still work */ },
      { enableHighAccuracy: false, maximumAge: 60000, timeout: 20000 }
    );
  }

  /* ---------------- events ---------------- */
  $('loginForm').addEventListener('submit', onLogin);
  $('camBtn').addEventListener('click', () => (scanner ? stopCamera() : startCamera()));
  $('manualForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = $('codeInput').value;
    $('codeInput').value = '';
    lastCode = ''; // allow re-entering the same ID on purpose
    handleCode(v, v.indexOf('|') !== -1 ? 'keyboard' : 'manual');
  });
  $('menuBtn').addEventListener('click', () => { render(); $('menu').classList.remove('hidden'); });
  $('closeMenuBtn').addEventListener('click', () => $('menu').classList.add('hidden'));
  $('syncNowBtn').addEventListener('click', () => { $('menu').classList.add('hidden'); sync(); });
  $('rosterBtn').addEventListener('click', async () => { $('rosterInfo').textContent = 'Downloading…'; await refreshRoster(); });
  $('logoutBtn').addEventListener('click', () => {
    if (queue.length && !confirm(queue.length + ' scans are not synced yet. They stay on this phone. Log out anyway?')) return;
    if (!confirm('Log out of ' + session.busId + '?')) return;
    forceLogout('');
  });
  window.addEventListener('online', () => { renderNet(); sync(); refreshRoster(); });
  window.addEventListener('offline', renderNet);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && session) { requestWakeLock(); sync(); render(); }
  });

  setInterval(() => { if (session) { sync(); render(); } }, CFG.SYNC_INTERVAL_MS || 15000);
  setInterval(() => { if (session) refreshRoster(); }, 6 * 3600000);

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
  }

  if (session) showScanner();
})();
