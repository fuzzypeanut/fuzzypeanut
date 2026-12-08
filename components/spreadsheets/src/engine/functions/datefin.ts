// Date/time and financial functions.
import { dateToSerial, nowSerial, parseDateTime, serialToParts } from '../format';
import {
  def, err, isError, toNumber, toScalar, toText, flatten, numResult, collectNumbers,
  type FnCtx, type Scalar, type Value,
} from './registry';

const D = 'Date';
const F = 'Financial';
const NUM = (m = 'Invalid numeric argument.') => err('#NUM!', m);

function nums(a: Scalar[], defaults: (number | undefined)[]): number[] | Scalar {
  const out: number[] = [];
  for (let i = 0; i < defaults.length; i++) {
    const v = a[i];
    if (v === undefined || (v === null && defaults[i] !== undefined)) {
      out.push(defaults[i] ?? 0);
      continue;
    }
    const n = toNumber(v);
    if (isError(n)) return n;
    out.push(n);
  }
  return out;
}

/** Scalar function with numeric args; `defaults[i] === undefined` means required. */
function nfn(cat: string, name: string, syntax: string, desc: string, min: number, defaults: (number | undefined)[], fn: (...a: number[]) => Scalar, extra: { hint?: 'date' | 'datetime' | 'time' | 'currency' | 'percent'; volatile?: boolean } = {}) {
  def(cat, name, syntax, desc, min, defaults.length, 'scalar', (args) => {
    const ns = nums(args as Scalar[], defaults);
    if (!Array.isArray(ns)) return ns;
    const r = fn(...ns);
    return typeof r === 'number' ? numResult(r) : r;
  }, extra);
}

const day = (s: number) => Math.floor(s);
const parts = (s: number) => serialToParts(s);

// ---------------------------------------------------------------- dates

nfn(D, 'DATE', 'DATE(year, month, day)', 'Converts a year, month and day into a date.', 3, [undefined, undefined, undefined], (y, m, d) => {
  y = Math.trunc(y);
  if (y >= 0 && y < 1900) y += 1900;
  if (y < 0 || y > 9999) return NUM('Year out of range.');
  const s = Math.round((Date.UTC(y, Math.trunc(m) - 1, Math.trunc(d)) - Date.UTC(1899, 11, 30)) / 86400000);
  return s < 0 ? NUM('Date is before 1899-12-30.') : s;
}, { hint: 'date' });
nfn(D, 'TIME', 'TIME(hour, minute, second)', 'Converts hours, minutes and seconds into a time.', 3, [undefined, undefined, undefined], (h, m, s) => {
  const t = (Math.trunc(h) * 3600 + Math.trunc(m) * 60 + Math.trunc(s)) / 86400;
  if (t < 0) return NUM();
  return t - Math.floor(t);
}, { hint: 'time' });
def(D, 'TODAY', 'TODAY()', 'Current date.', 0, 0, 'raw', (_a, ctx) => Math.floor(nowSerial(ctx.host.now())), { volatile: true, hint: 'date' });
def(D, 'NOW', 'NOW()', 'Current date and time.', 0, 0, 'raw', (_a, ctx) => nowSerial(ctx.host.now()), { volatile: true, hint: 'datetime' });
nfn(D, 'YEAR', 'YEAR(date)', 'Year of a date.', 1, [undefined], (s) => (s < 0 ? NUM() : parts(s).y));
nfn(D, 'MONTH', 'MONTH(date)', 'Month of a date (1-12).', 1, [undefined], (s) => (s < 0 ? NUM() : parts(s).m));
nfn(D, 'DAY', 'DAY(date)', 'Day of the month.', 1, [undefined], (s) => (s < 0 ? NUM() : parts(s).d));
nfn(D, 'HOUR', 'HOUR(time)', 'Hour component (0-23).', 1, [undefined], (s) => (s < 0 ? NUM() : parts(s).hh));
nfn(D, 'MINUTE', 'MINUTE(time)', 'Minute component.', 1, [undefined], (s) => (s < 0 ? NUM() : parts(s).mi));
nfn(D, 'SECOND', 'SECOND(time)', 'Second component.', 1, [undefined], (s) => (s < 0 ? NUM() : parts(s).ss));
nfn(D, 'WEEKDAY', 'WEEKDAY(date, [type])', 'Day of the week as a number.', 1, [undefined, 1], (s, t) => {
  const dow = parts(s).dow; // 0 = Sunday
  if (t === 1) return dow + 1;
  if (t === 2) return ((dow + 6) % 7) + 1;
  if (t === 3) return (dow + 6) % 7;
  return NUM('Invalid WEEKDAY type.');
});
nfn(D, 'WEEKNUM', 'WEEKNUM(date, [type])', 'Week number of the year.', 1, [undefined, 1], (s, t) => {
  const p = parts(s);
  const jan1 = dateToSerial(p.y, 1, 1);
  const startDow = t === 2 ? 1 : 0; // week starts Sunday (1) or Monday (2)
  if (t !== 1 && t !== 2) return NUM('Invalid WEEKNUM type.');
  const jan1Dow = (parts(jan1).dow - startDow + 7) % 7;
  return Math.floor((day(s) - jan1 + jan1Dow) / 7) + 1;
});
function addMonths(s: number, months: number, eom: boolean): number {
  const p = parts(s);
  const total = p.y * 12 + (p.m - 1) + Math.trunc(months);
  const y = Math.floor(total / 12);
  const m = (total % 12) + 1;
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return dateToSerial(y, m, eom ? last : Math.min(p.d, last));
}
nfn(D, 'EDATE', 'EDATE(start_date, months)', 'Date a number of months away.', 2, [undefined, undefined], (s, m) => (s < 0 ? NUM() : addMonths(s, m, false)), { hint: 'date' });
nfn(D, 'EOMONTH', 'EOMONTH(start_date, months)', 'Last day of the month a number of months away.', 2, [undefined, undefined], (s, m) => (s < 0 ? NUM() : addMonths(s, m, true)), { hint: 'date' });
nfn(D, 'DAYS', 'DAYS(end_date, start_date)', 'Days between two dates.', 2, [undefined, undefined], (e, s) => day(e) - day(s));
def(D, 'DATEDIF', 'DATEDIF(start_date, end_date, unit)', 'Difference between dates in Y, M, D, MD, YM or YD.', 3, 3, 'scalar', (a) => {
  const s = toNumber(a[0] as Scalar), e = toNumber(a[1] as Scalar), u = toText(a[2] as Scalar);
  if (isError(s)) return s;
  if (isError(e)) return e;
  if (isError(u)) return u;
  if (s > e) return NUM('Start date is after end date.');
  const ps = parts(s), pe = parts(e);
  let months = (pe.y - ps.y) * 12 + (pe.m - ps.m);
  if (pe.d < ps.d) months--;
  switch (u.toUpperCase()) {
    case 'Y': return Math.floor(months / 12);
    case 'M': return months;
    case 'D': return day(e) - day(s);
    case 'MD': {
      let d = pe.d - ps.d;
      if (d < 0) d += new Date(Date.UTC(pe.y, pe.m - 1, 0)).getUTCDate();
      return d;
    }
    case 'YM': return months % 12;
    case 'YD': {
      let y = pe.y;
      let start = dateToSerial(y, ps.m, ps.d);
      if (start > day(e)) start = dateToSerial(--y, ps.m, ps.d);
      return day(e) - start;
    }
  }
  return NUM('Unknown DATEDIF unit.');
});
def(D, 'DATEVALUE', 'DATEVALUE(date_string)', 'Converts a date string to a serial number.', 1, 1, 'scalar', (a) => {
  const t = toText(a[0] as Scalar);
  if (isError(t)) return t;
  const d = parseDateTime(t);
  return d ? Math.floor(d.serial) : err('#VALUE!', `DATEVALUE could not parse "${t}".`);
});
def(D, 'TIMEVALUE', 'TIMEVALUE(time_string)', 'Converts a time string to a fraction of a day.', 1, 1, 'scalar', (a) => {
  const t = toText(a[0] as Scalar);
  if (isError(t)) return t;
  const d = parseDateTime(t);
  return d ? d.serial - Math.floor(d.serial) : err('#VALUE!', `TIMEVALUE could not parse "${t}".`);
});

function holidaysSet(v: Value | undefined, ctx: FnCtx): Set<number> | Scalar {
  const out = new Set<number>();
  if (v === undefined) return out;
  for (const x of flatten([v], ctx)) {
    if (isError(x)) return x;
    if (typeof x === 'number') out.add(Math.floor(x));
  }
  return out;
}
const isWeekend = (s: number) => {
  const d = parts(s).dow;
  return d === 0 || d === 6;
};
def(D, 'NETWORKDAYS', 'NETWORKDAYS(start_date, end_date, [holidays])', 'Working days between two dates.', 2, 3, 'raw', (args, ctx) => {
  const s = toNumber(toScalar(args[0], ctx)), e = toNumber(toScalar(args[1], ctx));
  if (isError(s)) return s;
  if (isError(e)) return e;
  const hol = holidaysSet(args[2], ctx);
  if (!(hol instanceof Set)) return hol;
  let a = day(s), b = day(e), sign = 1;
  if (a > b) [a, b, sign] = [b, a, -1];
  if (b - a > 200_000) return NUM();
  let c = 0;
  for (let d = a; d <= b; d++) if (!isWeekend(d) && !hol.has(d)) c++;
  return c * sign;
});
def(D, 'WORKDAY', 'WORKDAY(start_date, num_days, [holidays])', 'Date a number of working days away.', 2, 3, 'raw', (args, ctx) => {
  const s = toNumber(toScalar(args[0], ctx)), n = toNumber(toScalar(args[1], ctx));
  if (isError(s)) return s;
  if (isError(n)) return n;
  const hol = holidaysSet(args[2], ctx);
  if (!(hol instanceof Set)) return hol;
  let d = day(s);
  let left = Math.trunc(n);
  const step = left < 0 ? -1 : 1;
  if (Math.abs(left) > 100_000) return NUM();
  while (left !== 0) {
    d += step;
    if (!isWeekend(d) && !hol.has(d)) left -= step;
  }
  return d;
}, { hint: 'date' });

nfn(D, 'YEARFRAC', 'YEARFRAC(start_date, end_date, [day_count_convention])', 'Fraction of a year between two dates.', 2, [undefined, undefined, 0], (s, e, basis) => {
  if (s > e) [s, e] = [e, s];
  const a = parts(s), b = parts(e);
  const b360 = (d1: number, m1: number, y1: number, d2: number, m2: number, y2: number) => ((y2 - y1) * 360 + (m2 - m1) * 30 + (d2 - d1)) / 360;
  switch (Math.trunc(basis)) {
    case 0: {
      let d1 = a.d, d2 = b.d;
      const lastFeb = (p: typeof a) => p.m === 2 && p.d === new Date(Date.UTC(p.y, 2, 0)).getUTCDate();
      if (lastFeb(a) && lastFeb(b)) d2 = 30;
      if (lastFeb(a)) d1 = 30;
      if (d2 === 31 && d1 >= 30) d2 = 30;
      if (d1 === 31) d1 = 30;
      return b360(d1, a.m, a.y, d2, b.m, b.y);
    }
    case 1: {
      const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
      if (a.y === b.y) return (day(e) - day(s)) / (isLeap(a.y) ? 366 : 365);
      const oneYearLater = addMonths(s, 12, false);
      if (day(e) <= oneYearLater) {
        const leapInside = (isLeap(a.y) && (a.m < 3)) || (isLeap(b.y) && (b.m > 2 || (b.m === 2 && b.d === 29)));
        return (day(e) - day(s)) / (leapInside ? 366 : 365);
      }
      let total = 0;
      for (let y = a.y; y <= b.y; y++) total += isLeap(y) ? 366 : 365;
      return (day(e) - day(s)) / (total / (b.y - a.y + 1));
    }
    case 2: return (day(e) - day(s)) / 360;
    case 3: return (day(e) - day(s)) / 365;
    case 4: return b360(Math.min(a.d, 30), a.m, a.y, Math.min(b.d, 30), b.m, b.y);
  }
  return NUM('Invalid day count convention.');
});

// ---------------------------------------------------------------- financial

function fv(r: number, n: number, pmt: number, pv: number, type: number): number {
  if (r === 0) return -(pv + pmt * n);
  const f = Math.pow(1 + r, n);
  return -(pv * f + (pmt * (1 + r * type) * (f - 1)) / r);
}
function pmt(r: number, n: number, pv: number, fvv: number, type: number): number {
  if (r === 0) return -(pv + fvv) / n;
  const f = Math.pow(1 + r, n);
  return -(r * (fvv + pv * f)) / ((1 + r * type) * (f - 1));
}
function ipmt(r: number, per: number, n: number, pv: number, fvv: number, type: number): number {
  const p = pmt(r, n, pv, fvv, type);
  let interest: number;
  if (per === 1) interest = type === 1 ? 0 : -pv;
  else interest = type === 1 ? fv(r, per - 2, p, pv, 1) - p : fv(r, per - 1, p, pv, 0);
  return interest * r;
}

nfn(F, 'PMT', 'PMT(rate, number_of_periods, present_value, [future_value], [end_or_beginning])', 'Periodic payment for an annuity.', 3,
  [undefined, undefined, undefined, 0, 0], (r, n, pv, f, t) => (n === 0 ? NUM('Number of periods cannot be 0.') : pmt(r, n, pv, f, t ? 1 : 0)), { hint: 'currency' });
nfn(F, 'FV', 'FV(rate, number_of_periods, payment_amount, [present_value], [end_or_beginning])', 'Future value of an investment.', 3,
  [undefined, undefined, undefined, 0, 0], (r, n, p, pv, t) => fv(r, n, p, pv, t ? 1 : 0), { hint: 'currency' });
nfn(F, 'PV', 'PV(rate, number_of_periods, payment_amount, [future_value], [end_or_beginning])', 'Present value of an investment.', 3,
  [undefined, undefined, undefined, 0, 0], (r, n, p, f, t) => {
    if (r === 0) return -(f + p * n);
    const g = Math.pow(1 + r, n);
    return -(f + (p * (1 + r * (t ? 1 : 0)) * (g - 1)) / r) / g;
  }, { hint: 'currency' });
nfn(F, 'NPER', 'NPER(rate, payment_amount, present_value, [future_value], [end_or_beginning])', 'Number of payment periods.', 3,
  [undefined, undefined, undefined, 0, 0], (r, p, pv, f, t) => {
    if (r === 0) return p === 0 ? NUM() : -(pv + f) / p;
    const tt = t ? 1 : 0;
    const num = p * (1 + r * tt) - f * r;
    const den = p * (1 + r * tt) + pv * r;
    if (num / den <= 0) return NUM();
    return Math.log(num / den) / Math.log(1 + r);
  });
nfn(F, 'IPMT', 'IPMT(rate, period, number_of_periods, present_value, [future_value], [end_or_beginning])', 'Interest portion of a payment.', 4,
  [undefined, undefined, undefined, undefined, 0, 0], (r, per, n, pv, f, t) => (per < 1 || per > n ? NUM('Period out of range.') : ipmt(r, per, n, pv, f, t ? 1 : 0)), { hint: 'currency' });
nfn(F, 'PPMT', 'PPMT(rate, period, number_of_periods, present_value, [future_value], [end_or_beginning])', 'Principal portion of a payment.', 4,
  [undefined, undefined, undefined, undefined, 0, 0], (r, per, n, pv, f, t) => (per < 1 || per > n ? NUM('Period out of range.') : pmt(r, n, pv, f, t ? 1 : 0) - ipmt(r, per, n, pv, f, t ? 1 : 0)), { hint: 'currency' });
nfn(F, 'RATE', 'RATE(number_of_periods, payment_per_period, present_value, [future_value], [end_or_beginning], [rate_guess])', 'Interest rate per period.', 3,
  [undefined, undefined, undefined, 0, 0, 0.1], (n, p, pv, f, t, guess) => {
    const tt = t ? 1 : 0;
    const g = (r: number) => (r === 0 ? pv + p * n + f : pv * Math.pow(1 + r, n) + (p * (1 + r * tt) * (Math.pow(1 + r, n) - 1)) / r + f);
    let r = guess;
    for (let i = 0; i < 100; i++) {
      const y = g(r);
      const h = Math.max(1e-7, Math.abs(r) * 1e-7);
      const d = (g(r + h) - g(r - h)) / (2 * h);
      if (d === 0 || !Number.isFinite(d)) break;
      const nr = r - y / d;
      if (!Number.isFinite(nr)) break;
      if (Math.abs(nr - r) < 1e-12) return nr;
      r = nr;
    }
    return Math.abs(g(r)) < 1e-7 ? r : NUM('RATE did not converge.');
  }, { hint: 'percent' });

def(F, 'NPV', 'NPV(discount, cashflow1, [cashflow2, ...])', 'Net present value of periodic cash flows.', 2, Infinity, 'raw', (args, ctx) => {
  const r = toNumber(toScalar(args[0], ctx));
  if (isError(r)) return r;
  const ns = collectNumbers(args.slice(1), ctx);
  if (isError(ns)) return ns;
  let s = 0;
  ns.forEach((v, i) => (s += v / Math.pow(1 + r, i + 1)));
  return numResult(s);
}, { hint: 'currency' });

function solve(f: (r: number) => number, guess: number): number | null {
  let r = guess;
  for (let i = 0; i < 200; i++) {
    const y = f(r);
    if (Math.abs(y) < 1e-10) return r;
    const h = 1e-7;
    const d = (f(r + h) - f(r - h)) / (2 * h);
    if (d === 0 || !Number.isFinite(d)) return null;
    let nr = r - y / d;
    if (nr <= -1) nr = (r - 1) / 2;
    if (Math.abs(nr - r) < 1e-12) return nr;
    r = nr;
  }
  return Math.abs(f(r)) < 1e-6 ? r : null;
}

def(F, 'IRR', 'IRR(cashflow_amounts, [rate_guess])', 'Internal rate of return.', 1, 2, 'raw', (args, ctx) => {
  const ns = collectNumbers([args[0]], ctx);
  if (isError(ns)) return ns;
  const guess = args[1] !== undefined ? toNumber(toScalar(args[1], ctx)) : 0.1;
  if (isError(guess)) return guess;
  if (!ns.some((v) => v > 0) || !ns.some((v) => v < 0)) return NUM('IRR needs positive and negative cash flows.');
  const r = solve((x) => ns.reduce((s, v, i) => s + v / Math.pow(1 + x, i), 0), guess);
  return r === null ? NUM('IRR did not converge.') : r;
}, { hint: 'percent' });

function pairedFlows(vals: Value, dates: Value, ctx: FnCtx): { v: number[]; d: number[] } | Scalar {
  const a = flatten([vals], ctx);
  const b = flatten([dates], ctx);
  if (a.length !== b.length) return NUM('Values and dates differ in length.');
  const v: number[] = [], d: number[] = [];
  for (let i = 0; i < a.length; i++) {
    const x = toNumber(a[i]), y = toNumber(b[i]);
    if (isError(x)) return x;
    if (isError(y)) return y;
    if (y < 0) return NUM('Dates must be nonnegative serial numbers.');
    const day = Math.floor(y);
    if (i > 0 && day < d[0]) return NUM('A cash flow date precedes the first date.');
    v.push(x);
    d.push(day);
  }
  return { v, d };
}
def(F, 'XNPV', 'XNPV(discount, cashflow_amounts, cashflow_dates)', 'Net present value of irregular cash flows.', 3, 3, 'raw', (args, ctx) => {
  const r = toNumber(toScalar(args[0], ctx));
  if (isError(r)) return r;
  const p = pairedFlows(args[1], args[2], ctx);
  if (!p || typeof p !== 'object' || !('v' in p)) return p as Scalar;
  return numResult(p.v.reduce((s, v, i) => s + v / Math.pow(1 + r, (p.d[i] - p.d[0]) / 365), 0));
}, { hint: 'currency' });
def(F, 'XIRR', 'XIRR(cashflow_amounts, cashflow_dates, [rate_guess])', 'Internal rate of return of irregular cash flows.', 2, 3, 'raw', (args, ctx) => {
  const p = pairedFlows(args[0], args[1], ctx);
  if (!p || typeof p !== 'object' || !('v' in p)) return p as Scalar;
  const guess = args[2] !== undefined ? toNumber(toScalar(args[2], ctx)) : 0.1;
  if (isError(guess)) return guess;
  if (!p.v.some((v) => v > 0) || !p.v.some((v) => v < 0)) return NUM('XIRR needs positive and negative cash flows.');
  const r = solve((x) => p.v.reduce((s, v, i) => s + v / Math.pow(1 + x, (p.d[i] - p.d[0]) / 365), 0), guess);
  return r === null ? NUM('XIRR did not converge.') : r;
}, { hint: 'percent' });

nfn(F, 'SLN', 'SLN(cost, salvage, life)', 'Straight-line depreciation for one period.', 3, [undefined, undefined, undefined], (c, s, l) => (l === 0 ? err('#DIV/0!', 'Life cannot be 0.') : (c - s) / l), { hint: 'currency' });
nfn(F, 'SYD', 'SYD(cost, salvage, life, period)', "Sum-of-years' digits depreciation.", 4, [undefined, undefined, undefined, undefined], (c, s, l, p) => {
  if (l <= 0 || p <= 0 || p > l) return NUM();
  return ((c - s) * (l - p + 1) * 2) / (l * (l + 1));
}, { hint: 'currency' });
nfn(F, 'DDB', 'DDB(cost, salvage, life, period, [factor])', 'Double-declining balance depreciation.', 4, [undefined, undefined, undefined, undefined, 2], (c, s, l, p, f) => {
  if (c < 0 || s < 0 || l <= 0 || p <= 0 || p > l || f <= 0) return NUM();
  let book = c;
  let dep = 0;
  for (let i = 1; i <= Math.ceil(p); i++) {
    dep = Math.min(book * (f / l), Math.max(0, book - s));
    book -= dep;
  }
  return dep;
}, { hint: 'currency' });
nfn(F, 'EFFECT', 'EFFECT(nominal_rate, periods_per_year)', 'Effective annual interest rate.', 2, [undefined, undefined], (n, p) => {
  const pp = Math.trunc(p);
  if (n <= 0 || pp < 1) return NUM();
  return Math.pow(1 + n / pp, pp) - 1;
}, { hint: 'percent' });
nfn(F, 'NOMINAL', 'NOMINAL(effective_rate, periods_per_year)', 'Nominal annual interest rate.', 2, [undefined, undefined], (e, p) => {
  const pp = Math.trunc(p);
  if (e <= 0 || pp < 1) return NUM();
  return pp * (Math.pow(1 + e, 1 / pp) - 1);
}, { hint: 'percent' });
