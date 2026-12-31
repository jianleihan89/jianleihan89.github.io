// US stock session clock, in New York time, with a rule-based NYSE holiday calendar.
//
// Sessions on a trading day (ET):
//   overnight 20:00 (previous evening) – 04:00   thin trading on overnight venues
//   pre       04:00 – 09:30
//   regular   09:30 – 16:00   (13:00 on early-close days)
//   post      16:00 – 20:00   (13:00 – 17:00 on early-close days)
// Everything else (Fri 20:00 – Sun 20:00, holidays) is "closed": no stock trading.
//
// Unscheduled closures (e.g. a national day of mourning) are not predictable and not covered.

const TZ = 'America/New_York';
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const fmt = new Intl.DateTimeFormat('en-US', {
  timeZone: TZ, hourCycle: 'h23', weekday: 'short',
  year: 'numeric', month: 'numeric', day: 'numeric',
  hour: 'numeric', minute: 'numeric', second: 'numeric',
});

/** Wall-clock parts of an instant in New York. */
export function etParts(ms) {
  const p = {};
  for (const { type, value } of fmt.formatToParts(new Date(ms))) p[type] = value;
  return { y: +p.year, m: +p.month, d: +p.day, hh: +p.hour, mm: +p.minute, ss: +p.second, dow: DOW.indexOf(p.weekday) };
}

/** Epoch ms of a New York wall-clock time (handles daylight saving). */
export function etToEpoch(y, m, d, hh = 0, mm = 0) {
  const wall = Date.UTC(y, m - 1, d, hh, mm);
  let guess = wall + 5 * 3600e3;
  for (let i = 0; i < 2; i++) {
    const p = etParts(guess);
    guess += wall - Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss);
  }
  return guess;
}

// ---- holiday calendar -------------------------------------------------------------------------

const key = (y, m, d) => y * 10000 + m * 100 + d;
const utcDay = (y, m, d) => new Date(Date.UTC(y, m - 1, d));
const nthWeekday = (y, m, n, dow) => 1 + ((dow - utcDay(y, m, 1).getUTCDay() + 7) % 7) + (n - 1) * 7;
function lastWeekday(y, m, dow) {
  const last = new Date(Date.UTC(y, m, 0));
  return last.getUTCDate() - ((last.getUTCDay() - dow + 7) % 7);
}
function easter(y) { // anonymous Gregorian algorithm
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, n = Math.floor((a + 11 * h + 22 * l) / 451);
  return [Math.floor((h + l - 7 * n + 114) / 31), ((h + l - 7 * n + 114) % 31) + 1];
}

const calendars = new Map();
/** { holidays: Map<dateKey, name>, early: Set<dateKey> } for one year. */
function calendar(y) {
  if (calendars.has(y)) return calendars.get(y);
  const holidays = new Map();
  const early = new Set();
  const add = (m, d, name) => holidays.set(key(y, m, d), name);
  // Fixed-date holidays move to Friday when on Saturday and Monday when on Sunday.
  // Exception: New Year's Day on a Saturday is not observed (the Friday is a normal session).
  const fixed = (m, d, name, satToFri = true) => {
    const t = utcDay(y, m, d);
    const dow = t.getUTCDay();
    if (dow === 6 && !satToFri) return;
    if (dow === 6) t.setUTCDate(t.getUTCDate() - 1);
    if (dow === 0) t.setUTCDate(t.getUTCDate() + 1);
    add(t.getUTCMonth() + 1, t.getUTCDate(), name);
  };
  fixed(1, 1, "New Year's Day", false);
  add(1, nthWeekday(y, 1, 3, 1), 'Martin Luther King Jr. Day');
  add(2, nthWeekday(y, 2, 3, 1), "Presidents' Day");
  const [em, ed] = easter(y);
  const gf = utcDay(y, em, ed - 2);
  add(gf.getUTCMonth() + 1, gf.getUTCDate(), 'Good Friday');
  add(5, lastWeekday(y, 5, 1), 'Memorial Day');
  fixed(6, 19, 'Juneteenth');
  fixed(7, 4, 'Independence Day');
  add(9, nthWeekday(y, 9, 1, 1), 'Labor Day');
  const thanksgiving = nthWeekday(y, 11, 4, 4);
  add(11, thanksgiving, 'Thanksgiving');
  fixed(12, 25, 'Christmas Day');

  // 13:00 closes: day after Thanksgiving, and July 3 / Dec 24 when they fall Mon–Thu.
  early.add(key(y, 11, thanksgiving + 1));
  for (const [m, d] of [[7, 3], [12, 24]]) {
    const dow = utcDay(y, m, d).getUTCDay();
    if (dow >= 1 && dow <= 4) early.add(key(y, m, d));
  }
  const cal = { holidays, early };
  calendars.set(y, cal);
  return cal;
}

function dayInfo(y, m, d) {
  const dow = utcDay(y, m, d).getUTCDay();
  const cal = calendar(y);
  const weekend = dow === 0 || dow === 6;
  const holiday = cal.holidays.get(key(y, m, d)) || null;
  return { weekend, holiday, open: !weekend && !holiday, early: cal.early.has(key(y, m, d)) };
}

// ---- session ----------------------------------------------------------------------------------

const LABEL = {
  regular: 'Regular session',
  pre: 'Pre-market',
  post: 'After-hours',
  overnight: 'Overnight session',
  closed: 'Market closed',
};

function classify(ms) {
  const p = etParts(ms);
  const min = p.hh * 60 + p.mm;
  const today = dayInfo(p.y, p.m, p.d);
  const t = utcDay(p.y, p.m, p.d + 1);
  const tomorrow = dayInfo(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());

  if (min < 240) {
    if (today.open) return { code: 'overnight' };
    return { code: 'closed', reason: today.holiday ? `holiday: ${today.holiday}` : 'weekend' };
  }
  if (min >= 1200) {
    if (tomorrow.open) return { code: 'overnight' };
    return { code: 'closed', reason: tomorrow.holiday ? `holiday: ${tomorrow.holiday}` : 'weekend' };
  }
  if (!today.open) return { code: 'closed', reason: today.holiday ? `holiday: ${today.holiday}` : 'weekend' };
  if (min < 570) return { code: 'pre' };
  if (min < (today.early ? 780 : 960)) return { code: 'regular', early: today.early };
  if (min < (today.early ? 1020 : 1200)) return { code: 'post' };
  return { code: 'closed', reason: 'early close' };
}

const BOUNDARIES = [[4, 0], [9, 30], [13, 0], [16, 0], [17, 0], [20, 0]];

/**
 * Session at an instant:
 * { code, label, stockTrading, reason, early, et: 'Mon 01:19:05', next: { code, label, at } }
 */
export function marketSession(ms = Date.now()) {
  const now = classify(ms);
  const p = etParts(ms);
  let next = null;
  for (let off = 0; off <= 10 && !next; off++) {
    const day = utcDay(p.y, p.m, p.d + off);
    for (const [hh, mm] of BOUNDARIES) {
      const at = etToEpoch(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), hh, mm);
      if (at <= ms) continue;
      const then = classify(at);
      if (then.code !== now.code) { next = { code: then.code, label: LABEL[then.code], at }; break; }
    }
  }
  const pad = (n) => String(n).padStart(2, '0');
  return {
    code: now.code,
    label: LABEL[now.code],
    stockTrading: now.code !== 'closed',
    reason: now.reason || null,
    early: !!now.early,
    et: `${DOW[p.dow]} ${pad(p.hh)}:${pad(p.mm)}:${pad(p.ss)}`,
    next,
  };
}

/** When the session an instant falls in began, or null when that is more than a week back. */
export function sessionStart(ms = Date.now()) {
  const code = classify(ms).code;
  const p = etParts(ms);
  for (let back = 0; back <= 7; back++) {
    const day = utcDay(p.y, p.m, p.d - back);
    for (let i = BOUNDARIES.length - 1; i >= 0; i--) { // the latest boundary first
      const at = etToEpoch(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), ...BOUNDARIES[i]);
      if (at <= ms && classify(at - 1).code !== code) return at; // the session changed here, and not since
    }
  }
  return null;
}

// Hong Kong trades 09:30-12:00 and 13:00-16:00 on weekdays. Its holidays follow the lunar calendar
// and are not worked out here, so on a Hong Kong holiday this still says open.
const hkFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Hong_Kong', hourCycle: 'h23', weekday: 'short', hour: 'numeric', minute: 'numeric' });
export function hkOpen(ms = Date.now()) {
  const p = {};
  for (const { type, value } of hkFmt.formatToParts(new Date(ms))) p[type] = value;
  const min = +p.hour * 60 + +p.minute;
  return p.weekday !== 'Sat' && p.weekday !== 'Sun' && ((min >= 570 && min < 720) || (min >= 780 && min < 960));
}

// Korea's regular session is 09:00-15:30 Korean time on weekdays (UTC+9 all year). Around it
// there is extended-hours trading: 08:00-08:50 before the open and 15:40-20:00 after the close
// (the Nextrade venue, and since September 2026 the Korea Exchange's own after-market).
// The closed days follow the government's holiday list, which holds lunar dates and is published
// a year ahead, so they are listed here, not worked out: the 2027 list plus the exchange's own
// closures (Labor Day, the last day of the year). Past the last listed year only weekends are
// known. A closure called at short notice (an election, a temporary holiday) and the late start
// on the college entrance exam day are not covered.
const KR_CLOSED = new Set([
  '2026-12-31',
  '2027-01-01', '2027-02-08', '2027-02-09', '2027-03-01', '2027-05-03', '2027-05-05', '2027-05-13', '2027-07-19',
  '2027-08-16', '2027-09-14', '2027-09-15', '2027-09-16', '2027-10-04', '2027-10-11', '2027-12-27', '2027-12-31',
]);
const KR_LATE_OPEN = { '2027-01-04': 600 }; // the year's first session starts at 10:00, with no trading before it
/** Korean stocks at an instant: 'regular', 'extended' (trading before the open or after the close) or 'closed'. */
export function krSession(ms = Date.now()) {
  const k = new Date(ms + 9 * 3600e3); // Korean wall-clock time, read with the UTC getters
  const day = k.toISOString().slice(0, 10), min = k.getUTCHours() * 60 + k.getUTCMinutes();
  if (k.getUTCDay() === 0 || k.getUTCDay() === 6 || KR_CLOSED.has(day)) return 'closed';
  const open = KR_LATE_OPEN[day] ?? 540;
  if (min >= open && min < 930) return 'regular';
  if ((open === 540 && min >= 480 && min < 530) || (min >= 940 && min < 1200)) return 'extended';
  return 'closed';
}

/**
 * The regular session that closed last before an instant: { day: '2026-12-21', at } with the
 * moment it closed (16:00 New York time, 13:00 on an early-close day).
 */
export function lastClose(ms = Date.now()) {
  const p = etParts(ms);
  const pad = (n) => String(n).padStart(2, '0');
  for (let back = 0; back <= 10; back++) {
    const t = utcDay(p.y, p.m, p.d - back);
    const y = t.getUTCFullYear(), m = t.getUTCMonth() + 1, d = t.getUTCDate();
    const info = dayInfo(y, m, d);
    if (!info.open) continue;
    const at = etToEpoch(y, m, d, info.early ? 13 : 16, 0);
    if (at <= ms) return { day: `${y}-${pad(m)}-${pad(d)}`, at };
  }
  return null;
}

/** Holidays and early closes for a year, for inspection/testing. */
export function yearCalendar(y) {
  const cal = calendar(y);
  return { holidays: [...cal.holidays].sort((a, b) => a[0] - b[0]), early: [...cal.early].sort() };
}
