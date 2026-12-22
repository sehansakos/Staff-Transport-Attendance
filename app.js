/* ==========================================================
 *  Staff Transport QR Scanner – runs on the conductor's phone
 *  - Camera QR scanning (html5-qrcode) + hardware scanner input
 *  - Works offline: scans are queued and synced automatically
 * ========================================================== */
(function () {
  'use strict';

  const CFG = window.APP_CONFIG || {};
  const KEYS = { session: 'tqa_session', queue: 'tqa_queue', roster: 'tqa_roster', history: 'tqa_history',
    payq: 'tqa_payq', paylog: 'tqa_paylog' };
  const $ = (id) => document.getElementById(id);

  const load = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch (e) { return d; } };
  const save = (k, v) => localStorage.setItem(k, JSON.stringify(v));

  let session = load(KEYS.session, null);   // {busId, pin, busNumber, route, company, cutoff, allowManual}
  let queue = load(KEYS.queue, []);          // scans waiting to be sent
  let roster = load(KEYS.roster, { byId: {}, updated: 0 });
  let history = load(KEYS.history, []);      // local scan results (last 3 days)
  let payq = load(KEYS.payq, []);            // cash payments waiting to be sent
  let paylog = load(KEYS.paylog, []);        // cash collected on this phone (last 3 days)
  let collectEmp = null;                     // employee shown in the collect form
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

  function money(v) {
    return (session && session.currency ? session.currency : 'Rs.') + ' ' +
      Number(v || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });
  }

  /* ---------------- payments (local view; the server is the final word) ---------------- */
  function payStatusOf(emp) {
    if (!emp || !emp.plan) return null;
    if (emp.plan === 'FREE') return 'FREE';
    if ((emp.balance || 0) <= 0) return 'PAID';
    if (emp.plan === 'DAILY') return emp.balance - (emp.rodeDate === todayKey() ? (emp.fee || 0) : 0) <= 0 ? 'DUE' : 'OVERDUE';
    return emp.payStatus === 'OVERDUE' ? 'OVERDUE' : 'DUE';
  }

  // Daily payers are billed once per day travelled
  function billRideLocally(emp, date) {
    if (!emp || emp.plan !== 'DAILY' || emp.rodeDate === date) return false;
    emp.balance = (emp.balance || 0) + (emp.fee || 0);
    emp.rodeDate = date;
    return true;
  }

  function applyServerPay(empId, pay) {
    if (!pay || !empId) return;
    const emp = roster.byId[String(empId).toUpperCase()];
    if (!emp) return;
    const pending = payq.filter(p => String(p.empId).toUpperCase() === String(empId).toUpperCase())
      .reduce((s, p) => s + Number(p.amount || 0), 0);
    emp.plan = pay.plan; emp.fee = pay.fee;
    emp.balance = pay.balance - pending;
    emp.payStatus = pay.status;
    if (pay.rodeToday) emp.rodeDate = todayKey();
  }

  function payBadge(emp) {
    const st = payStatusOf(emp);
    if (!st || st === 'FREE') return null;
    if (st === 'PAID') return { cls: 'paid', text: emp.balance < 0 ? '✓ Paid · credit ' + money(-emp.balance) : '✓ Paid' };
    if (st === 'DUE') return { cls: 'due', text: 'Due ' + money(emp.balance) + (emp.plan === 'DAILY' ? ' (daily)' : ' (monthly)') };
    return { cls: 'overdue', text: 'OVERDUE ' + money(emp.balance) };
  }

  /* ---------------- seats ---------------- */
  function seatPlan() { return (session && session.seatPlan) || null; }
  function bookingsFor() { return []; }   // (v4 trip bookings replaced by monthly seats)

  /* ---------------- stops & daily travel confirmations ---------------- */
  function storeDayInfo(r) {
    if (r.stops) save('tqa_stops', r.stops);
    if (r.travelToday) save('tqa_travel_today', r.travelToday);
    if (r.warnUnconfirmed !== undefined && session) { session.warnUnconfirmed = r.warnUnconfirmed; save(KEYS.session, session); }
  }
  function stopLabel(name) {
    if (!name) return '';
    const s = (load('tqa_stops', []) || []).find(x => x.name.toUpperCase() === String(name).toUpperCase());
    return s ? s.no + '. ' + s.name : name;
  }
  // true / false / null (= did not answer)
  function confirmedFor(empId, date, trip) {
    const t = load('tqa_travel_today', null);
    if (!t || t.date !== date) return null;
    const x = (t.list || []).find(r => String(r[0]).toUpperCase() === String(empId).toUpperCase());
    if (!x) return null;
    return trip === 'Morning' ? !!x[1] : !!x[2];
  }
  function legText(emp, trip) {
    if (!emp || (!emp.getOn && !emp.getOff)) return '';
    const a = trip === 'Morning' ? emp.getOn : emp.getOff, b = trip === 'Morning' ? emp.getOff : emp.getOn;
    return '🚏 ' + (stopLabel(a) || '?') + '  →  ' + (stopLabel(b) || '?');
  }
  function showInfo(emp, trip, date) {
    const el = $('resInfo');
    if (!emp) { el.className = 'res-info hidden'; return; }
    const leg = legText(emp, trip);
    const c = confirmedFor(emp.id, date, trip);
    const warn = session.warnUnconfirmed !== false && c !== true
      ? '<span class="warnc">⚠ ' + (c === false ? 'Said NOT coming on the ' : 'Did not confirm the ') + trip.toLowerCase() + ' trip</span>' : '';
    if (!leg && !warn) { el.className = 'res-info hidden'; return; }
    el.innerHTML = escapeHtml(leg) + warn;
    el.className = 'res-info';
    return c;
  }

  function renderPickList() {
    const date = todayKey(), trip = tripOf();
    const stops = load('tqa_stops', []) || [];
    const t = load('tqa_travel_today', null);
    const scanned = {};
    history.forEach(h => { if (h.ok && h.date === date && h.trip === trip) scanned[String(h.empId).toUpperCase()] = h.seat || true; });
    const st = load('tqa_seats_today', null);
    if (st && st.date === date) ((st.trips || {})[trip] || []).forEach(r => { scanned[String(r[1]).toUpperCase()] = r[0] || true; });
    const groups = {}, order = (trip === 'Morning' ? stops : stops.slice().reverse()).map(s => s.name);
    let coming = 0;
    Object.keys(roster.byId || {}).forEach(k => {
      const e = roster.byId[k];
      if (String(e.bus).toUpperCase() !== session.busId) return;
      if (confirmedFor(e.id, date, trip) !== true) return;
      coming++;
      const at = trip === 'Morning' ? e.getOn : e.getOff;
      const key = (stops.find(s => s.name.toUpperCase() === String(at || '').toUpperCase()) || {}).name || at || '(no stop set)';
      (groups[key] = groups[key] || []).push(e);
    });
    const names = Object.keys(groups).sort((a, b) => { const i = order.indexOf(a), j = order.indexOf(b); return (i < 0 ? 999 : i) - (j < 0 ? 999 : j); });
    const onBoard = Object.keys(scanned).length;
    $('pickTitle').textContent = 'Pickup list · ' + trip;
    $('pickInfo').textContent = (t && t.date === date ? coming + ' confirmed · ' : 'Confirmations not downloaded yet · ') + onBoard + ' on board. ✓ = scanned.';
    $('pickList').innerHTML = names.map(nm => {
      const s = stops.find(x => x.name === nm);
      const ppl = groups[nm].sort((a, b) => a.name.localeCompare(b.name));
      const done = ppl.filter(p => scanned[p.id.toUpperCase()]).length;
      return '<li><div class="stp"><span>' + (s ? '<span class="n">' + s.no + '</span>' : '') + escapeHtml(nm) +
        (s && (trip === 'Morning' ? s.mt : s.et) ? ' <span class="muted small">' + escapeHtml(trip === 'Morning' ? s.mt : s.et) + '</span>' : '') +
        '</span><span>' + done + '/' + ppl.length + '</span></div><div class="ppl">' +
        ppl.map(p => '<span class="' + (scanned[p.id.toUpperCase()] ? 'on' : '') + '">' + (scanned[p.id.toUpperCase()] ? '✓ ' : '') + escapeHtml(p.name) +
          (p.seat ? ' #' + p.seat : '') + '</span>').join('') + '</div></li>';
    }).join('') || '<li class="muted">Nobody confirmed this trip yet.</li>';
  }
  function takenSeats(date, trip) {
    const t = {};
    // seats the server already knows about (scanned by another phone, or before a re-login)
    const st = load('tqa_seats_today', null);
    if (st && st.date === date) (st.trips[trip] || []).forEach(([seat, empId, name]) => { if (seat) t[seat] = { empId, name, ok: true }; });
    history.forEach(h => { if (h.ok && h.date === date && h.trip === trip && h.seat) t[h.seat] = h; });
    return t;
  }
  // Same rule as the server: own fixed seat, else the next free pool seat (from the back)
  function pickSeat(emp, empId, date, trip) {
    const p = seatPlan();
    if (!p) return 0;
    const id = emp ? emp.id : empId;
    if (emp && emp.seat && String(emp.bus).toUpperCase() === session.busId && p.fixed[emp.seat] === emp.id) return emp.seat;
    const taken = takenSeats(date, trip);
    const own = Object.keys(taken).find(k => String(taken[k].empId).toUpperCase() === String(id).toUpperCase());
    if (own) return Number(own);
    // seat booked in the employee portal?
    const bks = bookingsFor(date, trip);
    const mine = bks.find(b => String(b.empId || b[1]).toUpperCase() === String(id).toUpperCase());
    if (mine && !taken[mine[0]]) return mine[0];
    const bookedByOthers = {};
    bks.forEach(b => { bookedByOthers[b[0]] = 1; });
    return (p.pool || []).find(x => !taken[x] && !bookedByOthers[x]) || 0;
  }
  function showSeat(seat) {
    const el = $('resSeat');
    if (seat === null || seat === undefined || !seatPlan()) { el.className = 'res-seat hidden'; return; }
    el.className = 'res-seat' + (seat ? '' : ' stand');
    $('resSeatNo').textContent = seat ? seat : 'No free seat';
  }

  function renderSeatMap() {
    const p = seatPlan();
    if (!p) { $('seatGrid').innerHTML = ''; $('seatInfo').textContent = 'Seat plan not downloaded yet – refresh the employee list.'; return; }
    const date = todayKey(), trip = tripOf();
    const taken = takenSeats(date, trip);
    const booked = {};
    bookingsFor(date, trip).forEach(b => { booked[b[0]] = b; });
    let html = '', onBoard = 0, reserved = 0, bookedN = 0;
    for (let i = 1; i <= p.capacity; i++) {
      const tk = taken[i];
      const holderId = p.fixed[i];
      const holder = holderId ? roster.byId[String(holderId).toUpperCase()] : null;
      let cls = 'free', label = 'free';
      const bk = booked[i];
      if (tk) { cls = 'taken'; label = tk.name || tk.empId; onBoard++; }
      else if (holderId) { cls = 'reserved'; label = holder ? holder.name : holderId; reserved++; }
      else if (bk) { cls = 'booked'; label = '📌 ' + (bk[2] || bk[1]); bookedN++; }
      html += '<div class="seat ' + cls + '"><b>' + i + '</b><span class="nm">' + escapeHtml(label) + '</span></div>';
      if (i % 4 === 2) html += '<div class="aisle"></div>';
    }
    $('seatGrid').innerHTML = html;
    $('seatTitle').textContent = 'Seat map · ' + session.busId + ' · ' + trip;
    const standing = history.filter(h => h.ok && h.date === date && h.trip === trip && !h.seat).length;
    $('seatInfo').textContent = onBoard + ' seated · ' + reserved + ' fixed seats still empty · ' + bookedN + ' booked, not on yet · ' +
      Math.max(0, p.capacity - onBoard - reserved - bookedN) + ' free' + (standing ? ' · ' + standing + ' standing' : '');
  }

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
  function showResult(kind, title, sub, badge) {
    const box = $('result');
    box.className = 'result ' + kind;
    $('resTitle').textContent = title;
    $('resSub').textContent = sub || '';
    showSeat(null);
    $('resInfo').className = 'res-info hidden';
    const rp = $('resPay');
    if (badge) { rp.textContent = badge.text; rp.className = 'res-pay ' + badge.cls; }
    else rp.className = 'res-pay hidden';
    if (kind !== 'idle') beep(kind);
    clearTimeout(resultTimer);
    resultTimer = setTimeout(() => {
      box.className = 'result idle';
      $('resTitle').textContent = 'Ready';
      $('resSub').textContent = 'Scan the next card';
      $('resPay').className = 'res-pay hidden';
      $('resSeat').className = 'res-seat hidden';
      $('resInfo').className = 'res-info hidden';
    }, collectEmp ? 7000 : 5000);
  }

  function showCollect(emp) {
    if (!session.allowCollect || !emp || !(emp.balance > 0)) { hideCollect(); return; }
    collectEmp = emp;
    $('collectName').textContent = emp.name + ' (' + emp.id + ')';
    $('collectCur').textContent = session.currency || 'Rs.';
    $('collectAmount').value = emp.balance;
    const quick = [emp.fee, emp.balance].filter((v, i, a) => v > 0 && a.indexOf(v) === i);
    $('collectQuick').innerHTML = quick.map(v => '<button type="button" data-v="' + v + '">' + escapeHtml(money(v)) +
      (v === emp.fee && emp.plan === 'DAILY' ? ' · today' : v === emp.balance ? ' · full balance' : '') + '</button>').join('');
    $('collectForm').classList.remove('hidden');
  }

  function hideCollect() {
    collectEmp = null;
    $('collectForm').classList.add('hidden');
  }

  function onCollect(e) {
    e.preventDefault();
    if (!collectEmp) return;
    const amt = Math.round(parseFloat($('collectAmount').value) * 100) / 100;
    if (!(amt > 0)) { $('collectAmount').focus(); return; }
    const emp = collectEmp;
    const d = new Date();
    const p = { clientId: uuid(), empId: emp.id, amount: amt, ts: d.toISOString(), method: 'Cash' };
    payq.push(p);
    save(KEYS.payq, payq);
    paylog.push({ clientId: p.clientId, empId: emp.id, name: emp.name, amount: amt, date: todayKey(d), time: timeStr(d),
      t: d.getTime(), pending: true, ok: true });
    save(KEYS.paylog, paylog);
    emp.balance = Math.round(((emp.balance || 0) - amt) * 100) / 100;
    if (emp.balance <= 0) emp.payStatus = 'PAID';
    save(KEYS.roster, roster);
    hideCollect();
    showResult('ok', 'Payment saved', emp.name + ' paid ' + money(amt), payBadge(emp));
    render();
    sync();
  }

  /* ---------------- rendering ---------------- */
  function render() {
    const today = todayKey(), trip = tripOf();
    const count = history.filter(h => h.date === today && h.trip === trip && h.ok).length;
    $('tripName').textContent = trip + ' trip – ' + today;
    $('tripCount').textContent = count;
    $('queueCount').textContent = queue.length + payq.length;
    const todays = paylog.filter(p => p.date === today && p.ok);
    $('cashToday').textContent = money(todays.reduce((s, p) => s + p.amount, 0));
    $('cashCount').textContent = todays.length + (todays.length === 1 ? ' payment' : ' payments');
    $('cashBox').classList.toggle('hidden', !session.allowCollect);
    renderNet();

    const pays = paylog.slice(-12).map(p => '<li class="' + (p.ok ? (p.pending ? 'pending' : 'ok') : 'bad') + '" data-t="' + (p.t || 0) + '"><span>' +
      escapeHtml(p.time) + ' · 💵 <b>' + escapeHtml(p.name || p.empId) + '</b></span><span class="st amt">' +
      escapeHtml((p.ok ? '' : 'FAILED ') + money(p.amount)) + '</span></li>');
    const items = history.slice(-12).reverse();
    const scanHtml = items.map(h => {
      const cls = h.pending && h.ok ? 'pending' : (h.ok ? (h.status === 'BOARDED_OTHER_BUS' ? 'warn' : 'ok') : 'bad');
      const label = h.pending ? 'saved' : (h.status || '');
      return '<li class="' + cls + '"><span>' + (h.ok && h.seat ? '<span class="seatno">' + h.seat + '</span>' : '') + escapeHtml(h.time) + ' · <b>' + escapeHtml(h.name || h.empId) +
        '</b> <span class="muted">' + escapeHtml(h.empId) + '</span></span><span class="st">' + escapeHtml(label.replace(/_/g, ' ')) + '</span></li>';
    });
    // merge scans and payments by time, newest first
    const merged = items.map((h, i) => ({ t: h.t || 0, html: scanHtml[i] }))
      .concat(paylog.slice(-12).map((p, i) => ({ t: p.t || 0, html: pays[i] })))
      .sort((a, b) => b.t - a.t).slice(0, 14);
    $('recentList').innerHTML = merged.map(x => x.html).join('') || '<li class="muted">No scans yet</li>';

    const n = Object.keys(roster.byId || {}).length;
    $('rosterInfo').textContent = n ? (n + ' employees cached · updated ' + new Date(roster.updated).toLocaleString()) : 'Employee list not downloaded yet';
  }

  function renderNet() {
    const on = navigator.onLine;
    $('netBadge').textContent = on ? 'Online' : 'Offline';
    $('netBadge').classList.toggle('off', !on);
    const waiting = queue.length + payq.length;
    $('syncState').textContent = syncing ? 'Sending…' : (waiting ? (on ? 'Will retry' : 'Saved on phone') : 'All synced ✓');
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
        allowCollect: r.settings.allowCollect !== false, blockOverdue: !!r.settings.blockOverdue,
        currency: r.settings.currency || 'Rs.', seatPlan: r.seatPlan || null,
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
        // scans/payments not yet sent are not in the server's numbers – re-apply them
        payq.forEach(p => { const e = byId[String(p.empId).toUpperCase()]; if (e) e.balance -= Number(p.amount || 0); });
        queue.forEach(q => {
          const pc = parseCode(q.code);
          const e = pc.empId ? byId[pc.empId.toUpperCase()] : null;
          if (e) billRideLocally(e, todayKey(new Date(q.ts)));
        });
        roster = { byId: byId, updated: Date.now() };
        if (r.seatPlan && session) { session.seatPlan = r.seatPlan; save(KEYS.session, session); }
        if (r.seatsToday) save('tqa_seats_today', r.seatsToday);
        storeDayInfo(r);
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
    hideCollect();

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
        const prev = history.filter(h => h.ok && h.empId.toUpperCase() === empId.toUpperCase() && h.date === date && h.trip === trip).pop();
        showResult('warn', 'Already scanned', (emp ? emp.name : empId) + ' · ' + trip + ' trip', payBadge(emp));
        if (prev) showSeat(prev.seat || 0);
        if (emp) showCollect(emp);
        return;
      }
      title = emp ? emp.name : p.empId;
      sub = emp ? (emp.dept || '') : 'Will be checked when online';
      if (emp && emp.bus && emp.bus.toUpperCase() !== session.busId) {
        kind = 'warn'; status = 'BOARDED_OTHER_BUS'; sub = (emp.dept ? emp.dept + ' · ' : '') + 'Assigned to ' + emp.bus;
      }
      if (p.method === 'MANUAL') sub += ' (manual)';
      // Payment check
      if (emp) {
        const billed = billRideLocally(emp, date);
        if (session.blockOverdue && payStatusOf(emp) === 'OVERDUE') {
          if (billed) { emp.balance -= (emp.fee || 0); emp.rodeDate = ''; }
          kind = 'bad'; ok = false; status = 'BLOCKED_UNPAID';
          title = 'Payment overdue'; sub = emp.name + ' – collect payment before boarding';
        } else if (kind === 'ok' && payStatusOf(emp) === 'OVERDUE') {
          kind = 'warn';
        }
        save(KEYS.roster, roster);
      }
    }

    const seat = ok ? pickSeat(emp, p.empId, date, trip) : 0;
    const scan = {
      clientId: uuid(), code: code, ts: d.toISOString(), offline: !navigator.onLine, seat: seat || '',
      lat: lastPos ? lastPos.lat : '', lng: lastPos ? lastPos.lng : '',
    };
    queue.push(scan);
    save(KEYS.queue, queue);

    history.push({
      clientId: scan.clientId, empId: emp ? emp.id : p.empId, name: emp ? emp.name : '',
      date: date, trip: trip, time: timeStr(d), t: d.getTime(), ok: ok, status: status, pending: true, seat: seat,
    });
    save(KEYS.history, history);

    if (ok && emp && session.warnUnconfirmed !== false && confirmedFor(emp.id, date, trip) !== true && kind === 'ok') kind = 'warn';
    showResult(kind, title, sub, emp && (ok || status === 'BLOCKED_UNPAID') ? payBadge(emp) : null);
    if (ok) { showSeat(seat); showInfo(emp, trip, date); }
    if (emp && (ok || status === 'BLOCKED_UNPAID')) showCollect(emp);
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
    if (syncing || !(queue.length || payq.length) || !navigator.onLine) { renderNet(); return; }
    syncing = true; renderNet();
    try {
      while (queue.length || payq.length) {
        const batch = queue.slice(0, 50);
        const pbatch = payq.slice(0, 50);
        const r = await api('sync', Object.assign(auth(), { scans: batch, payments: pbatch }), 45000);
        if (!r.ok) {
          if (r.error === 'AUTH') forceLogout('PIN changed – please log in again. Unsent scans are kept.');
          break;
        }
        // payments first (the server processed them first too)
        const pdone = {};
        (r.payResults || []).forEach(x => { pdone[x.clientId] = x; });
        const sentPays = payq.filter(p => pdone[p.clientId]);
        payq = payq.filter(p => !pdone[p.clientId]);
        save(KEYS.payq, payq);
        paylog.forEach(p => {
          const x = pdone[p.clientId];
          if (!x) return;
          p.pending = false;
          if (x.status === 'ALREADY_SYNCED') return;
          p.ok = x.ok;
          if (!x.ok) {
            const e = roster.byId[String(p.empId).toUpperCase()];
            if (e) e.balance += p.amount; // undo the local deduction
            showResult('bad', 'Payment not saved', (p.name || p.empId) + ' – ' + x.status.replace(/_/g, ' '));
          }
        });
        sentPays.forEach(p => { const x = pdone[p.clientId]; if (x && x.ok && x.pay) applyServerPay(p.empId, x.pay); });
        save(KEYS.paylog, paylog);

        const done = {};
        (r.results || []).forEach(x => { done[x.clientId] = x; });
        queue = queue.filter(s => !done[s.clientId]);
        save(KEYS.queue, queue);
        if (!batch.some(s => done[s.clientId]) && !sentPays.length) break; // nothing processed – avoid a loop

        history.forEach(h => {
          const x = done[h.clientId];
          if (!x) return;
          h.pending = false;
          if (x.status === 'ALREADY_SYNCED') return;
          h.status = x.status;
          h.ok = x.ok;
          if (x.name) h.name = x.name;
          if (x.pay) applyServerPay(h.empId, x.pay);
          if (x.ok && x.seat !== undefined && x.seat !== h.seat) {
            h.seat = x.seat;
            if (Date.now() - h.t < 20000) { $('resTitle').textContent = h.name || h.empId; showSeat(h.seat); }
          }
          // Server rejected something that looked fine locally (e.g. employee made inactive)
          if (!x.ok && x.status !== 'DUPLICATE' && Date.now() - lastCodeAt < 15000) {
            showResult('bad', x.status.replace(/_/g, ' '), (x.name || h.empId) + (x.message ? ' – ' + x.message : ''));
          }
        });
        save(KEYS.history, history);
        save(KEYS.roster, roster);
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
    paylog = paylog.filter(p => new Date(p.date + 'T00:00:00').getTime() >= cutoff || p.pending);
    save(KEYS.paylog, paylog);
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
  $('pickBtn').addEventListener('click', () => { $('menu').classList.add('hidden'); renderPickList(); $('pickSheet').classList.remove('hidden'); refreshSeats(); });
  $('closePickBtn').addEventListener('click', () => $('pickSheet').classList.add('hidden'));
  $('seatMapBtn').addEventListener('click', () => { $('menu').classList.add('hidden'); renderSeatMap(); $('seatSheet').classList.remove('hidden'); refreshSeats(); });
  $('closeSeatBtn').addEventListener('click', () => $('seatSheet').classList.add('hidden'));
  $('collectForm').addEventListener('submit', onCollect);
  $('collectSkip').addEventListener('click', hideCollect);
  $('collectQuick').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-v]');
    if (b) $('collectAmount').value = b.dataset.v;
  });
  $('menuBtn').addEventListener('click', () => { render(); $('menu').classList.remove('hidden'); });
  $('closeMenuBtn').addEventListener('click', () => $('menu').classList.add('hidden'));
  $('syncNowBtn').addEventListener('click', () => { $('menu').classList.add('hidden'); sync(); });
  $('rosterBtn').addEventListener('click', async () => { $('rosterInfo').textContent = 'Downloading…'; await refreshRoster(); });
  $('logoutBtn').addEventListener('click', () => {
    const waiting = queue.length + payq.length;
    if (waiting && !confirm(waiting + ' scans/payments are not synced yet. They stay on this phone. Log out anyway?')) return;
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
  // seats & bookings change during the day – light refresh every 2 minutes
  async function refreshSeats() {
    if (!session || !navigator.onLine) return;
    try {
      const r = await api('busSeats', auth(), 20000);
      if (!r.ok) return;
      if (r.seatPlan) { session.seatPlan = r.seatPlan; save(KEYS.session, session); }
      if (r.seatsToday) save('tqa_seats_today', r.seatsToday);
      storeDayInfo(r);
      if (!$('seatSheet').classList.contains('hidden')) renderSeatMap();
      if (!$('pickSheet').classList.contains('hidden')) renderPickList();
    } catch (e) { /* offline */ }
  }
  setInterval(refreshSeats, 120000);

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
  }

  if (session) showScanner();
})();
