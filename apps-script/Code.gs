/**
 * ============================================================
 *  STAFF TRANSPORT QR ATTENDANCE – Google Apps Script backend
 * ============================================================
 *  Google Sheet = database.  This script = API + reports.
 *
 *  Sheets created by "Setup sheets":
 *    Employees, Buses, Attendance, Settings, Daily_Summary, Dashboard
 *
 *  API (deploy as Web App, "Anyone" access):
 *    POST JSON (Content-Type text/plain) with { action, ... }
 *      login   {busId, pin}
 *      roster  {busId, pin}            -> active employees (offline check)
 *      sync    {busId, pin, scans:[]}  -> records a batch of scans
 *      stats   {busId, pin}            -> today's counts for that bus
 *      cards   {adminKey}              -> data for printing QR cards
 *    GET -> health check
 * ============================================================
 */

const SH = {
  EMP: 'Employees',
  BUS: 'Buses',
  LOG: 'Attendance',
  SET: 'Settings',
  DAY: 'Daily_Summary',
  DASH: 'Dashboard',
};

const HEADERS = {
  Employees: ['EmployeeID', 'FullName', 'Department', 'Phone', 'AssignedBus', 'PickupPoint', 'QRToken', 'Status', 'Notes'],
  Buses: ['BusID', 'BusNumber', 'RouteName', 'DriverName', 'DriverPhone', 'Capacity', 'DevicePIN', 'Active'],
  Attendance: ['ScanID', 'Timestamp', 'Date', 'Time', 'Trip', 'EmployeeID', 'EmployeeName', 'Department',
    'BusID', 'AssignedBus', 'Status', 'Method', 'Latitude', 'Longitude', 'SyncedAt', 'RawCode'],
  Settings: ['Key', 'Value', 'Description'],
  Daily_Summary: ['Date', 'BusID', 'BusNumber', 'Trip', 'Boarded', 'Capacity', 'Occupancy', 'FromOtherBus', 'Rejected'],
};

const BOARDED = 'BOARDED';
const BOARDED_OTHER = 'BOARDED_OTHER_BUS';
const QR_PREFIX = 'TRP';

/* ------------------------------------------------------------
 *  MENU
 * ---------------------------------------------------------- */
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('🚌 Transport')
    .addItem('1) Setup sheets (run once)', 'setupSheets')
    .addItem('2) Generate missing QR tokens', 'generateTokens')
    .addSeparator()
    .addItem('Build daily summary (today)', 'buildDailySummaryToday')
    .addItem('Build monthly report…', 'promptMonthlyReport')
    .addItem('Email today\'s report now', 'emailDailyReport')
    .addSeparator()
    .addItem('Install daily automatic report', 'installTriggers')
    .addItem('Re-issue QR for selected employee rows', 'reissueSelectedTokens')
    .addToUi();
}

/* ------------------------------------------------------------
 *  SETUP
 * ---------------------------------------------------------- */
function setupSheets() {
  const ss = SpreadsheetApp.getActive();

  Object.keys(HEADERS).forEach(name => {
    let sh = ss.getSheetByName(name);
    if (!sh) sh = ss.insertSheet(name);
    const h = HEADERS[name];
    sh.getRange(1, 1, 1, h.length).setValues([h])
      .setFontWeight('bold').setBackground('#1f3b57').setFontColor('#ffffff');
    sh.setFrozenRows(1);
  });

  // Plain-text columns so IDs / PINs / phone numbers / dates are not auto-converted
  const emp = ss.getSheetByName(SH.EMP);
  const bus = ss.getSheetByName(SH.BUS);
  const log = ss.getSheetByName(SH.LOG);
  emp.getRange('A:A').setNumberFormat('@');
  emp.getRange('D:D').setNumberFormat('@');
  emp.getRange('G:G').setNumberFormat('@');
  bus.getRange('A:A').setNumberFormat('@');
  bus.getRange('E:E').setNumberFormat('@');
  bus.getRange('G:G').setNumberFormat('@');
  log.getRange('C:D').setNumberFormat('@');
  log.getRange('B:B').setNumberFormat('yyyy-mm-dd hh:mm:ss');
  log.getRange('O:O').setNumberFormat('yyyy-mm-dd hh:mm:ss');
  ss.getSheetByName(SH.DAY).getRange('A:A').setNumberFormat('@');
  ss.getSheetByName(SH.DAY).getRange('G:G').setNumberFormat('0%');

  // Settings defaults (only add keys that are missing)
  const set = ss.getSheetByName(SH.SET);
  const existing = set.getLastRow() > 1
    ? set.getRange(2, 1, set.getLastRow() - 1, 1).getValues().map(r => String(r[0]))
    : [];
  const defaults = [
    ['CompanyName', 'My Company (Pvt) Ltd', 'Shown on the scanner app and QR cards'],
    ['TimeZone', 'Asia/Colombo', 'Time zone for dates and trips'],
    ['TripCutoffHour', 12, 'Scans before this hour = Morning trip, from this hour = Evening trip'],
    ['ReportEmails', '', 'Comma-separated emails that receive the daily report'],
    ['ReportHour', 21, 'Hour of day (0-23) the automatic daily report is sent'],
    ['AllowManualEntry', 'TRUE', 'TRUE lets conductors type an Employee ID when a card is damaged'],
    ['AdminKey', randomToken_(10), 'Password for the QR card printing page – keep secret'],
  ];
  const toAdd = defaults.filter(d => existing.indexOf(d[0]) === -1);
  if (toAdd.length) set.getRange(set.getLastRow() + 1, 1, toAdd.length, 3).setValues(toAdd);
  set.setColumnWidth(1, 160); set.setColumnWidth(2, 220); set.setColumnWidth(3, 420);

  // Sample buses
  if (bus.getLastRow() < 2) {
    bus.getRange(2, 1, 3, 8).setValues([
      ['BUS01', 'NA-1234', 'Route A – Colombo → Factory', 'Driver Name', '0771234567', 54, '1111', 'TRUE'],
      ['BUS02', 'NB-5678', 'Route B – Gampaha → Factory', 'Driver Name', '0771234568', 54, '2222', 'TRUE'],
      ['BUS03', 'NC-9012', 'Route C – Kandy Rd → Factory', 'Driver Name', '0771234569', 42, '3333', 'TRUE'],
    ]);
  }

  // Sample employees
  if (emp.getLastRow() < 2) {
    emp.getRange(2, 1, 3, 9).setValues([
      ['E0001', 'Sample Employee One', 'Production', '0711111111', 'BUS01', 'Kadawatha', '', 'ACTIVE', ''],
      ['E0002', 'Sample Employee Two', 'Stores', '0712222222', 'BUS02', 'Gampaha town', '', 'ACTIVE', ''],
      ['E0003', 'Sample Employee Three', 'Admin', '0713333333', 'BUS01', 'Kiribathgoda', '', 'ACTIVE', ''],
    ]);
  }

  // Validation
  const statusRule = SpreadsheetApp.newDataValidation().requireValueInList(['ACTIVE', 'INACTIVE'], true).build();
  emp.getRange('H2:H').setDataValidation(statusRule);
  const busRule = SpreadsheetApp.newDataValidation()
    .requireValueInRange(bus.getRange('A2:A'), true).setAllowInvalid(false).build();
  emp.getRange('E2:E').setDataValidation(busRule);
  bus.getRange('H2:H').setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(['TRUE', 'FALSE'], true).build());

  // Conditional colours on Attendance status
  const statusCol = log.getRange('K2:K');
  log.setConditionalFormatRules([
    SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo(BOARDED).setBackground('#d9f2d9').setRanges([statusCol]).build(),
    SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo(BOARDED_OTHER).setBackground('#fff2cc').setRanges([statusCol]).build(),
    SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo('INVALID_QR').setBackground('#f4cccc').setRanges([statusCol]).build(),
    SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo('INACTIVE').setBackground('#f4cccc').setRanges([statusCol]).build(),
  ]);

  buildDashboard_();

  const tz = getSettings_().TimeZone || 'Asia/Colombo';
  ss.setSpreadsheetTimeZone(tz);

  const defaultSheet = ss.getSheetByName('Sheet1');
  if (defaultSheet && defaultSheet.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(defaultSheet);

  generateTokens(true);
  toast_('Setup complete. Replace the sample buses/employees with your real data.');
}

function buildDashboard_() {
  const ss = SpreadsheetApp.getActive();
  let d = ss.getSheetByName(SH.DASH);
  if (!d) d = ss.insertSheet(SH.DASH, 0);
  d.clear();
  d.getRange('A1').setValue('Live transport dashboard – today').setFontSize(16).setFontWeight('bold');
  d.getRange('A2').setFormula('=TEXT(TODAY(),"yyyy-mm-dd")').setNumberFormat('@');
  d.getRange('B2').setValue('← date shown (Attendance!C is text yyyy-mm-dd)');

  d.getRange('A4').setValue('Boarded per bus & trip').setFontWeight('bold');
  d.getRange('A5').setFormula(
    '=IFERROR(QUERY(Attendance!A:P,"select I, E, count(F) where C = \'"&A2&"\' and K starts with \'BOARDED\' group by I, E label I \'Bus\', E \'Trip\', count(F) \'Boarded\'",1),"No scans yet today")');

  d.getRange('E4').setValue('Totals today').setFontWeight('bold');
  d.getRange('E5').setValue('Morning boarded');
  d.getRange('F5').setFormula('=COUNTIFS(Attendance!C:C,A2,Attendance!E:E,"Morning",Attendance!K:K,"BOARDED*")');
  d.getRange('E6').setValue('Evening boarded');
  d.getRange('F6').setFormula('=COUNTIFS(Attendance!C:C,A2,Attendance!E:E,"Evening",Attendance!K:K,"BOARDED*")');
  d.getRange('E7').setValue('Active employees');
  d.getRange('F7').setFormula('=COUNTIF(Employees!H:H,"ACTIVE")');
  d.getRange('E8').setValue('Rejected scans');
  d.getRange('F8').setFormula('=COUNTIFS(Attendance!C:C,A2,Attendance!K:K,"INVALID_QR")+COUNTIFS(Attendance!C:C,A2,Attendance!K:K,"INACTIVE")');

  d.getRange('A14').setValue('Last 15 scans').setFontWeight('bold');
  d.getRange('A15').setFormula(
    '=IFERROR(QUERY(Attendance!A:P,"select B, I, E, F, G, K where A is not null order by B desc limit 15 label B \'Time\', I \'Bus\', E \'Trip\', F \'ID\', G \'Name\', K \'Status\'",1),"")');
  d.getRange('A16:A30').setNumberFormat('yyyy-mm-dd hh:mm:ss');
  d.setColumnWidth(1, 170); d.setColumnWidth(5, 170);
}

/* ------------------------------------------------------------
 *  QR TOKENS
 * ---------------------------------------------------------- */
function generateTokens(silent) {
  const sh = SpreadsheetApp.getActive().getSheetByName(SH.EMP);
  const n = sh.getLastRow() - 1;
  if (n < 1) return 0;
  const rng = sh.getRange(2, 1, n, HEADERS.Employees.length);
  const vals = rng.getValues();
  let count = 0;
  vals.forEach(r => {
    if (String(r[0]).trim() && !String(r[6]).trim()) { r[6] = randomToken_(8); count++; }
    if (String(r[0]).trim() && !String(r[7]).trim()) r[7] = 'ACTIVE';
  });
  sh.getRange(2, 7, n, 2).setValues(vals.map(r => [r[6], r[7]]));
  if (silent !== true) toast_(count + ' new QR token(s) generated.');
  return count;
}

/** Lost card: select the employee rows, run this, print a new card. Old card stops working. */
function reissueSelectedTokens() {
  const sh = SpreadsheetApp.getActiveSheet();
  if (sh.getName() !== SH.EMP) return toast_('Select rows in the Employees sheet first.');
  const r = sh.getActiveRange();
  const start = Math.max(2, r.getRow());
  const end = r.getRow() + r.getNumRows() - 1;
  if (end < 2) return toast_('Select employee rows (not the header).');
  for (let i = start; i <= end; i++) sh.getRange(i, 7).setValue(randomToken_(8));
  toast_('New QR tokens issued for ' + (end - start + 1) + ' employee(s). Print their new cards.');
}

/* ------------------------------------------------------------
 *  WEB API
 * ---------------------------------------------------------- */
function doGet() {
  return json_({ ok: true, app: 'transport-qr-attendance', time: new Date().toISOString() });
}

function doPost(e) {
  let req;
  try {
    req = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ ok: false, error: 'BAD_JSON' });
  }

  try {
    if (req.action === 'cards') return json_(cardsData_(req.adminKey));

    const bus = authBus_(req.busId, req.pin);
    if (!bus) return json_({ ok: false, error: 'AUTH' });
    const cfg = getSettings_();

    switch (req.action) {
      case 'login':
        return json_({
          ok: true,
          bus: { id: bus.id, number: bus.number, route: bus.route, capacity: bus.capacity },
          settings: {
            company: cfg.CompanyName || '',
            cutoff: Number(cfg.TripCutoffHour || 12),
            allowManual: String(cfg.AllowManualEntry).toUpperCase() !== 'FALSE',
          },
        });
      case 'roster':
        return json_({ ok: true, employees: rosterForDevice_() });
      case 'sync': {
        const scans = Array.isArray(req.scans) ? req.scans.slice(0, 100) : [];
        return json_({ ok: true, results: recordScans_(bus, scans) });
      }
      case 'stats':
        return json_({ ok: true, stats: busStatsToday_(bus.id) });
      default:
        return json_({ ok: false, error: 'UNKNOWN_ACTION' });
    }
  } catch (err) {
    console.error(err);
    return json_({ ok: false, error: 'SERVER', detail: String(err && err.message || err) });
  }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function authBus_(busId, pin) {
  if (!busId || pin === undefined || pin === null) return null;
  const buses = getBuses_();
  const b = buses[String(busId).trim().toUpperCase()];
  if (!b || !b.active) return null;
  return String(b.pin).trim() === String(pin).trim() ? b : null;
}

/* ------------------------------------------------------------
 *  CORE: RECORD SCANS
 * ---------------------------------------------------------- */
function recordScans_(bus, scans) {
  const lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try {
    const ss = SpreadsheetApp.getActive();
    const cfg = getSettings_();
    const tz = cfg.TimeZone || 'Asia/Colombo';
    const cutoff = Number(cfg.TripCutoffHour || 12);
    const allowManual = String(cfg.AllowManualEntry).toUpperCase() !== 'FALSE';
    const emps = getEmployees_();
    const log = ss.getSheetByName(SH.LOG);
    const recent = recentLogIndex_(log, 5000);
    const now = new Date();
    const rows = [];
    const results = [];

    scans.forEach(s => {
      const clientId = String(s.clientId || Utilities.getUuid());
      if (recent.ids.has(clientId)) {
        results.push({ clientId, ok: true, status: 'ALREADY_SYNCED' });
        return;
      }

      // Use the phone's scan time (important for offline scans), but sanity-check it
      let ts = s.ts ? new Date(s.ts) : now;
      if (isNaN(ts.getTime()) || ts.getTime() > now.getTime() + 10 * 60000 ||
          ts.getTime() < now.getTime() - 7 * 86400000) ts = now;

      const dateKey = Utilities.formatDate(ts, tz, 'yyyy-MM-dd');
      const timeStr = Utilities.formatDate(ts, tz, 'HH:mm:ss');
      const hour = Number(Utilities.formatDate(ts, tz, 'H'));
      const trip = hour < cutoff ? 'Morning' : 'Evening';

      const p = parseCode_(s.code);
      const emp = p.empId ? emps[p.empId.toUpperCase()] : null;
      let status, message = '';

      if (!emp) {
        status = 'INVALID_QR'; message = 'Unknown card / employee ID';
      } else if (p.method === 'QR' && emp.token && p.token !== emp.token) {
        status = 'INVALID_QR'; message = 'Old or fake card – QR token does not match';
      } else if (p.method === 'MANUAL' && !allowManual) {
        status = 'INVALID_QR'; message = 'Manual entry is disabled';
      } else if (emp.status !== 'ACTIVE') {
        status = 'INACTIVE'; message = 'Employee is marked INACTIVE';
      } else if (recent.boarded.has(emp.id + '|' + dateKey + '|' + trip)) {
        results.push({ clientId, ok: true, status: 'DUPLICATE', name: emp.name, trip,
          message: 'Already scanned for the ' + trip + ' trip' });
        return;
      } else {
        status = (emp.bus && emp.bus.toUpperCase() !== bus.id) ? BOARDED_OTHER : BOARDED;
        if (status === BOARDED_OTHER) message = 'Assigned to ' + emp.bus;
        recent.boarded.add(emp.id + '|' + dateKey + '|' + trip);
      }

      recent.ids.add(clientId);
      const method = (p.method || 'UNKNOWN') + (s.offline ? ' (offline)' : '');
      rows.push([
        clientId, ts, dateKey, timeStr, trip,
        emp ? emp.id : (p.empId || ''), emp ? emp.name : '', emp ? emp.dept : '',
        bus.id, emp ? emp.bus : '', status, method,
        s.lat || '', s.lng || '', now, String(s.code || '').slice(0, 200),
      ]);
      results.push({
        clientId, ok: status === BOARDED || status === BOARDED_OTHER, status, trip,
        name: emp ? emp.name : '', dept: emp ? emp.dept : '', message,
      });
    });

    if (rows.length) {
      log.getRange(log.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows);
    }
    return results;
  } finally {
    lock.releaseLock();
  }
}

/** QR format: TRP|<EmployeeID>|<QRToken>   Manual entry: <EmployeeID> */
function parseCode_(code) {
  const c = String(code || '').trim();
  let m = c.match(/^TRP\|([A-Za-z0-9_-]{1,20})\|([A-Za-z0-9]{4,20})$/);
  if (m) return { method: 'QR', empId: m[1], token: m[2] };
  m = c.match(/^([A-Za-z0-9_-]{2,20})$/);
  if (m) return { method: 'MANUAL', empId: m[1], token: '' };
  return { method: 'UNKNOWN', empId: '', token: '' };
}

function recentLogIndex_(log, maxRows) {
  const ids = new Set();
  const boarded = new Set();
  const last = log.getLastRow();
  if (last < 2) return { ids, boarded };
  const start = Math.max(2, last - maxRows + 1);
  const vals = log.getRange(start, 1, last - start + 1, 11).getValues();
  vals.forEach(r => {
    ids.add(String(r[0]));
    const st = String(r[10]);
    if (st === BOARDED || st === BOARDED_OTHER) {
      boarded.add(String(r[5]) + '|' + dateKey_(r[2]) + '|' + String(r[4]));
    }
  });
  return { ids, boarded };
}

/* ------------------------------------------------------------
 *  DATA HELPERS
 * ---------------------------------------------------------- */
function getSettings_() {
  const sh = SpreadsheetApp.getActive().getSheetByName(SH.SET);
  const out = {};
  if (!sh || sh.getLastRow() < 2) return out;
  sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues().forEach(r => {
    if (r[0]) out[String(r[0]).trim()] = r[1];
  });
  return out;
}

function getEmployees_() {
  const sh = SpreadsheetApp.getActive().getSheetByName(SH.EMP);
  const map = {};
  if (sh.getLastRow() < 2) return map;
  sh.getRange(2, 1, sh.getLastRow() - 1, HEADERS.Employees.length).getValues().forEach(r => {
    const id = String(r[0]).trim();
    if (!id) return;
    map[id.toUpperCase()] = {
      id, name: String(r[1]).trim(), dept: String(r[2]).trim(), phone: String(r[3]).trim(),
      bus: String(r[4]).trim(), pickup: String(r[5]).trim(), token: String(r[6]).trim(),
      status: (String(r[7]).trim() || 'ACTIVE').toUpperCase(),
    };
  });
  return map;
}

function getBuses_() {
  const sh = SpreadsheetApp.getActive().getSheetByName(SH.BUS);
  const map = {};
  if (sh.getLastRow() < 2) return map;
  sh.getRange(2, 1, sh.getLastRow() - 1, HEADERS.Buses.length).getValues().forEach(r => {
    const id = String(r[0]).trim();
    if (!id) return;
    map[id.toUpperCase()] = {
      id: id.toUpperCase(), number: String(r[1]), route: String(r[2]), driver: String(r[3]),
      capacity: Number(r[5]) || 0, pin: String(r[6]), active: String(r[7]).toUpperCase() !== 'FALSE',
    };
  });
  return map;
}

function rosterForDevice_() {
  const emps = getEmployees_();
  return Object.keys(emps).map(k => emps[k])
    .filter(e => e.status === 'ACTIVE')
    .map(e => ({ id: e.id, name: e.name, dept: e.dept, bus: e.bus, token: e.token }));
}

function busStatsToday_(busId) {
  const cfg = getSettings_();
  const today = Utilities.formatDate(new Date(), cfg.TimeZone || 'Asia/Colombo', 'yyyy-MM-dd');
  const log = SpreadsheetApp.getActive().getSheetByName(SH.LOG);
  const out = { date: today, Morning: 0, Evening: 0 };
  const last = log.getLastRow();
  if (last < 2) return out;
  const start = Math.max(2, last - 3000);
  log.getRange(start, 1, last - start + 1, 11).getValues().forEach(r => {
    if (dateKey_(r[2]) === today && String(r[8]) === busId &&
        (r[10] === BOARDED || r[10] === BOARDED_OTHER)) out[r[4]] = (out[r[4]] || 0) + 1;
  });
  return out;
}

function cardsData_(adminKey) {
  const cfg = getSettings_();
  if (!adminKey || String(adminKey) !== String(cfg.AdminKey)) return { ok: false, error: 'AUTH' };
  generateTokens(true);
  const emps = getEmployees_();
  const buses = getBuses_();
  return {
    ok: true,
    company: cfg.CompanyName || '',
    employees: Object.keys(emps).map(k => emps[k]).filter(e => e.status === 'ACTIVE').map(e => ({
      id: e.id, name: e.name, dept: e.dept, bus: e.bus,
      busNumber: buses[e.bus.toUpperCase()] ? buses[e.bus.toUpperCase()].number : '',
      pickup: e.pickup, qr: QR_PREFIX + '|' + e.id + '|' + e.token,
    })),
  };
}

function dateKey_(v) {
  if (v instanceof Date) {
    return Utilities.formatDate(v, getSettings_().TimeZone || 'Asia/Colombo', 'yyyy-MM-dd');
  }
  return String(v).trim();
}

function randomToken_(len) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  let s = '';
  for (let i = 0; i < len; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
  return s;
}

function toast_(msg) {
  try { SpreadsheetApp.getActive().toast(msg, 'Transport', 6); } catch (e) { console.log(msg); }
}

/* ------------------------------------------------------------
 *  REPORTS
 * ---------------------------------------------------------- */
function buildDailySummaryToday() {
  const r = buildDailySummary_();
  toast_('Daily summary built for ' + r.date + ' (' + r.rows.length + ' rows).');
}

function buildDailySummary_(dateKey) {
  const ss = SpreadsheetApp.getActive();
  const cfg = getSettings_();
  const tz = cfg.TimeZone || 'Asia/Colombo';
  dateKey = dateKey || Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
  const buses = getBuses_();
  const emps = getEmployees_();
  const log = ss.getSheetByName(SH.LOG);

  const groups = {};      // bus|trip -> counts
  const boardedEmp = {};  // empId -> {Morning:bool, Evening:bool}
  const flagged = [];

  Object.keys(buses).forEach(b => ['Morning', 'Evening'].forEach(t => {
    groups[b + '|' + t] = { bus: b, trip: t, boarded: 0, other: 0, rejected: 0 };
  }));

  if (log.getLastRow() > 1) {
    log.getRange(2, 1, log.getLastRow() - 1, HEADERS.Attendance.length).getValues().forEach(r => {
      if (dateKey_(r[2]) !== dateKey) return;
      const key = String(r[8]) + '|' + String(r[4]);
      if (!groups[key]) groups[key] = { bus: String(r[8]), trip: String(r[4]), boarded: 0, other: 0, rejected: 0 };
      const st = String(r[10]);
      if (st === BOARDED || st === BOARDED_OTHER) {
        groups[key].boarded++;
        if (st === BOARDED_OTHER) groups[key].other++;
        const id = String(r[5]);
        boardedEmp[id] = boardedEmp[id] || {};
        boardedEmp[id][String(r[4])] = true;
      } else {
        groups[key].rejected++;
      }
      if (st !== BOARDED) {
        flagged.push({ time: String(r[3]), bus: String(r[8]), trip: String(r[4]), id: String(r[5]),
          name: String(r[6]), status: st, method: String(r[11]) });
      }
    });
  }

  const rows = Object.keys(groups).sort().map(k => {
    const g = groups[k];
    const b = buses[g.bus.toUpperCase()] || {};
    const cap = b.capacity || 0;
    return [dateKey, g.bus, b.number || '', g.trip, g.boarded, cap, cap ? g.boarded / cap : '', g.other, g.rejected];
  });

  // Replace this date's rows in Daily_Summary
  const day = ss.getSheetByName(SH.DAY);
  let keep = [];
  if (day.getLastRow() > 1) {
    keep = day.getRange(2, 1, day.getLastRow() - 1, HEADERS.Daily_Summary.length).getValues()
      .filter(r => dateKey_(r[0]) !== dateKey && String(r[0]).trim() !== '');
  }
  const all = keep.concat(rows).sort((a, b) => (dateKey_(a[0]) + a[1] + a[3]) < (dateKey_(b[0]) + b[1] + b[3]) ? -1 : 1);
  if (day.getLastRow() > 1) day.getRange(2, 1, day.getLastRow() - 1, HEADERS.Daily_Summary.length).clearContent();
  if (all.length) day.getRange(2, 1, all.length, HEADERS.Daily_Summary.length).setValues(all);

  const notBoarded = Object.keys(emps).map(k => emps[k])
    .filter(e => e.status === 'ACTIVE' && !(boardedEmp[e.id] && boardedEmp[e.id].Morning));

  return { date: dateKey, rows, flagged, notBoarded };
}

function emailDailyReport() {
  const cfg = getSettings_();
  const r = buildDailySummary_();
  const to = String(cfg.ReportEmails || '').trim();
  if (!to) return toast_('Add emails to Settings → ReportEmails first.');

  const cell = 'style="border:1px solid #ccc;padding:6px 10px"';
  const head = 'style="border:1px solid #ccc;padding:6px 10px;background:#1f3b57;color:#fff"';
  let morning = 0, evening = 0;
  r.rows.forEach(x => { if (x[3] === 'Morning') morning += x[4]; else evening += x[4]; });

  let html = '<h2 style="font-family:Arial">' + (cfg.CompanyName || '') + ' – Transport report ' + r.date + '</h2>';
  html += '<p style="font-family:Arial">Morning boarded: <b>' + morning + '</b> &nbsp; | &nbsp; Evening boarded: <b>' +
    evening + '</b> &nbsp; | &nbsp; Not boarded (morning): <b>' + r.notBoarded.length + '</b></p>';
  html += '<table style="border-collapse:collapse;font-family:Arial;font-size:13px"><tr>' +
    ['Bus', 'Number', 'Trip', 'Boarded', 'Capacity', 'Occupancy', 'From other bus', 'Rejected']
      .map(h => '<th ' + head + '>' + h + '</th>').join('') + '</tr>';
  r.rows.forEach(x => {
    html += '<tr>' + [x[1], x[2], x[3], x[4], x[5], x[6] === '' ? '-' : Math.round(x[6] * 100) + '%', x[7], x[8]]
      .map(v => '<td ' + cell + '>' + v + '</td>').join('') + '</tr>';
  });
  html += '</table>';

  if (r.flagged.length) {
    html += '<h3 style="font-family:Arial">Flagged scans</h3><table style="border-collapse:collapse;font-family:Arial;font-size:13px"><tr>' +
      ['Time', 'Bus', 'Trip', 'ID', 'Name', 'Status', 'Method'].map(h => '<th ' + head + '>' + h + '</th>').join('') + '</tr>';
    r.flagged.slice(0, 200).forEach(f => {
      html += '<tr>' + [f.time, f.bus, f.trip, f.id, f.name, f.status, f.method]
        .map(v => '<td ' + cell + '>' + v + '</td>').join('') + '</tr>';
    });
    html += '</table>';
  }

  html += '<p style="font-family:Arial"><a href="' + SpreadsheetApp.getActive().getUrl() + '">Open the Google Sheet</a></p>';

  MailApp.sendEmail({ to, subject: 'Transport report ' + r.date + ' – M:' + morning + ' E:' + evening, htmlBody: html });
  toast_('Report emailed to ' + to);
}

function promptMonthlyReport() {
  const ui = SpreadsheetApp.getUi();
  const tz = getSettings_().TimeZone || 'Asia/Colombo';
  const def = Utilities.formatDate(new Date(), tz, 'yyyy-MM');
  const res = ui.prompt('Monthly report', 'Month (yyyy-MM), e.g. ' + def, ui.ButtonSet.OK_CANCEL);
  if (res.getSelectedButton() !== ui.Button.OK) return;
  const ym = res.getResponseText().trim() || def;
  if (!/^\d{4}-\d{2}$/.test(ym)) return ui.alert('Use the format yyyy-MM');
  buildMonthlyReport(ym);
}

/** One row per employee, one column per day: M = morning, E = evening, ME = both */
function buildMonthlyReport(ym) {
  const ss = SpreadsheetApp.getActive();
  const y = Number(ym.slice(0, 4)), m = Number(ym.slice(5, 7));
  const days = new Date(y, m, 0).getDate();
  const emps = getEmployees_();
  const log = ss.getSheetByName(SH.LOG);
  const marks = {}; // empId -> day -> {M,E}

  if (log.getLastRow() > 1) {
    log.getRange(2, 1, log.getLastRow() - 1, 11).getValues().forEach(r => {
      const dk = dateKey_(r[2]);
      if (dk.slice(0, 7) !== ym) return;
      if (r[10] !== BOARDED && r[10] !== BOARDED_OTHER) return;
      const id = String(r[5]);
      const d = Number(dk.slice(8, 10));
      marks[id] = marks[id] || {};
      marks[id][d] = marks[id][d] || {};
      marks[id][d][r[4] === 'Morning' ? 'M' : 'E'] = true;
    });
  }

  const header = ['EmployeeID', 'Name', 'Department', 'Bus'];
  for (let d = 1; d <= days; d++) header.push(String(d));
  header.push('Morning trips', 'Evening trips', 'Total trips');

  const rows = Object.keys(emps).map(k => emps[k])
    .sort((a, b) => (a.dept + a.name).localeCompare(b.dept + b.name))
    .map(e => {
      const row = [e.id, e.name, e.dept, e.bus];
      let mc = 0, ec = 0;
      for (let d = 1; d <= days; d++) {
        const x = (marks[e.id] || {})[d] || {};
        row.push((x.M ? 'M' : '') + (x.E ? 'E' : ''));
        if (x.M) mc++;
        if (x.E) ec++;
      }
      row.push(mc, ec, mc + ec);
      return row;
    });

  const name = 'Report_' + ym;
  let sh = ss.getSheetByName(name);
  if (sh) sh.clear(); else sh = ss.insertSheet(name);
  sh.getRange(1, 1, 1, header.length).setValues([header]).setFontWeight('bold')
    .setBackground('#1f3b57').setFontColor('#fff');
  if (rows.length) sh.getRange(2, 1, rows.length, header.length).setValues(rows);
  sh.setFrozenRows(1);
  sh.setFrozenColumns(2);
  sh.setColumnWidths(5, days, 34);
  toast_('Monthly report created: ' + name);
}

/* ------------------------------------------------------------
 *  TRIGGERS
 * ---------------------------------------------------------- */
function installTriggers() {
  ScriptApp.getProjectTriggers().forEach(t => {
    if (t.getHandlerFunction() === 'dailyJob') ScriptApp.deleteTrigger(t);
  });
  const hour = Number(getSettings_().ReportHour || 21);
  ScriptApp.newTrigger('dailyJob').timeBased().everyDays(1).atHour(hour).create();
  toast_('Daily report will run every day around ' + hour + ':00.');
}

function dailyJob() {
  const cfg = getSettings_();
  if (String(cfg.ReportEmails || '').trim()) emailDailyReport();
  else buildDailySummary_();
}
