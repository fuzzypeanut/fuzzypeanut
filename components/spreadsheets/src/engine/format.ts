// Number formats, date serials and typed-input parsing.
//
// Dates are serial numbers: days since 1899-12-30 (the same epoch as Excel for
// dates from 1900-03-01 onwards). Times are fractions of a day.
import { FormulaError, type Scalar } from './types';

const DAY_MS = 86_400_000;
const EPOCH = Date.UTC(1899, 11, 30);

export function dateToSerial(y: number, m: number, d: number): number {
  return Math.round((Date.UTC(y, m - 1, d) - EPOCH) / DAY_MS);
}

export interface DateParts {
  y: number;
  m: number;
  d: number;
  hh: number;
  mi: number;
  ss: number;
  ms: number;
  dow: number;
}

export function serialToParts(serial: number): DateParts {
  let days = Math.floor(serial);
  let secs = Math.round((serial - days) * 86400 * 1000) / 1000;
  if (secs >= 86400) {
    days += 1;
    secs -= 86400;
  }
  const dt = new Date(EPOCH + days * DAY_MS);
  const whole = Math.floor(secs);
  return {
    y: dt.getUTCFullYear(),
    m: dt.getUTCMonth() + 1,
    d: dt.getUTCDate(),
    hh: Math.floor(whole / 3600),
    mi: Math.floor((whole % 3600) / 60),
    ss: whole % 60,
    ms: Math.round((secs - whole) * 1000),
    dow: dt.getUTCDay(),
  };
}

export function nowSerial(now = new Date()): number {
  const d = dateToSerial(now.getFullYear(), now.getMonth() + 1, now.getDate());
  return d + (now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds()) / 86400;
}

export const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Convert a number to text the way the General format does (max 15 significant digits). */
export function numberToText(n: number): string {
  if (Number.isInteger(n) && Math.abs(n) < 1e15) return String(n);
  const s = Number(n.toPrecision(15));
  const abs = Math.abs(s);
  if (abs !== 0 && (abs >= 1e15 || abs < 1e-9)) {
    return s.toExponential().replace(/\.?0+e/, 'E').replace('E+', 'E+').toUpperCase();
  }
  return String(s);
}

/** General format for display in a cell with a limited width (approximate digits). */
export function formatGeneral(n: number): string {
  if (!Number.isFinite(n)) return '#NUM!';
  const abs = Math.abs(n);
  if (abs !== 0 && (abs >= 1e11 || abs < 1e-9)) {
    return n.toExponential(5).replace(/\.?0+e/, 'e').replace('e', 'E').replace(/E(\d)/, 'E+$1');
  }
  if (Number.isInteger(n)) return String(n);
  return String(Number(n.toPrecision(10)));
}

// ---------------------------------------------------------------- format engine

interface Section {
  tokens: string;
  color?: string;
  cond?: { op: string; v: number };
}

interface Compiled {
  sections: Section[];
}

const cache = new Map<string, Compiled>();

function splitSections(fmt: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < fmt.length; i++) {
    const ch = fmt[i];
    if (ch === '"') q = !q;
    if (ch === '\\' && !q) {
      cur += ch + (fmt[i + 1] ?? '');
      i++;
      continue;
    }
    if (ch === ';' && !q) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

const COLORS: Record<string, string> = {
  red: '#d93025', blue: '#1a73e8', green: '#188038', black: '#000000', white: '#ffffff',
  yellow: '#f9ab00', magenta: '#a142f4', cyan: '#12b5cb',
};

function compile(fmt: string): Compiled {
  let c = cache.get(fmt);
  if (c) return c;
  const sections = splitSections(fmt).map((raw) => {
    const sec: Section = { tokens: raw };
    sec.tokens = raw.replace(/\[([^\]]*)\]/g, (m, inner: string) => {
      const low = inner.toLowerCase();
      if (COLORS[low]) {
        sec.color = COLORS[low];
        return '';
      }
      const cm = /^(<=|>=|<>|<|>|=)(-?[\d.]+)$/.exec(inner);
      if (cm) {
        sec.cond = { op: cm[1], v: Number(cm[2]) };
        return '';
      }
      if (inner.startsWith('$')) {
        // [$€-407] currency/locale token → literal symbol
        const sym = inner.slice(1).split('-')[0];
        return sym ? `"${sym}"` : '';
      }
      return m; // elapsed time [h] [m] [s] kept
    });
    return sec;
  });
  c = { sections };
  cache.set(fmt, c);
  return c;
}

function isDateSection(tokens: string): boolean {
  const stripped = tokens.replace(/"[^"]*"/g, '').replace(/\\./g, '');
  return /[ymdhs]/i.test(stripped.replace(/\[(?!h|m|s)[^\]]*\]/gi, '')) && !/[0#?]/.test(stripped.replace(/\.0+/, ''));
}

export interface Formatted {
  text: string;
  color?: string;
}

function cmp(op: string, a: number, b: number): boolean {
  switch (op) {
    case '<': return a < b;
    case '<=': return a <= b;
    case '>': return a > b;
    case '>=': return a >= b;
    case '=': return a === b;
    case '<>': return a !== b;
  }
  return false;
}

/** Format a scalar for display with a number-format string. */
export function formatValue(v: Scalar, fmt?: string): Formatted {
  if (v === null) return { text: '' };
  if (v instanceof FormulaError) return { text: v.code };
  if (typeof v === 'boolean') return { text: v ? 'TRUE' : 'FALSE' };
  if (typeof v === 'string') {
    if (!fmt || fmt === 'General' || fmt === '@') return { text: v };
    const c = compile(fmt);
    const sec = c.sections[3] ?? (c.sections.find((s) => s.tokens.includes('@')) as Section | undefined);
    if (!sec) return { text: v };
    return { text: renderLiteral(sec.tokens, v), color: sec.color };
  }
  if (!fmt || fmt === 'General') return { text: formatGeneral(v) };
  if (fmt === '@') return { text: numberToText(v) };
  const c = compile(fmt);
  let sec: Section;
  let n = v;
  const s = c.sections;
  if (s.some((x) => x.cond)) {
    sec = s.find((x) => x.cond && cmp(x.cond.op, v, x.cond.v)) ?? s.find((x) => !x.cond) ?? s[0];
    if (sec !== s[0] && v < 0) n = Math.abs(v);
  } else if (v > 0 || s.length === 1) {
    sec = s[0];
  } else if (v < 0) {
    sec = s[1] ?? s[0];
    if (s[1]) n = -v;
  } else {
    sec = s[2] ?? s[0];
  }
  if (sec.tokens.trim().toLowerCase() === 'general') return { text: formatGeneral(n), color: sec.color };
  const text = isDateSection(sec.tokens) ? formatDate(n, sec.tokens) : formatNumber(n, sec.tokens);
  return { text, color: sec.color };
}

function renderLiteral(tokens: string, text: string): string {
  let out = '';
  for (let i = 0; i < tokens.length; i++) {
    const ch = tokens[i];
    if (ch === '"') {
      const j = tokens.indexOf('"', i + 1);
      out += tokens.slice(i + 1, j < 0 ? undefined : j);
      i = j < 0 ? tokens.length : j;
    } else if (ch === '\\') out += tokens[++i] ?? '';
    else if (ch === '@') out += text;
    else if (ch === '_') {
      out += ' ';
      i++;
    } else if (ch === '*') i++;
    else out += ch;
  }
  return out;
}

function formatNumber(n: number, tokens: string): string {
  // Separate literal prefix/suffix from the numeric pattern.
  let prefix = '';
  let suffix = '';
  let pattern = '';
  let seenDigit = false;
  let pendingLiteral = '';
  for (let i = 0; i < tokens.length; i++) {
    const ch = tokens[i];
    let lit: string | null = null;
    if (ch === '"') {
      const j = tokens.indexOf('"', i + 1);
      lit = tokens.slice(i + 1, j < 0 ? undefined : j);
      i = j < 0 ? tokens.length : j;
    } else if (ch === '\\') lit = tokens[++i] ?? '';
    else if (ch === '_') {
      lit = ' ';
      i++;
    } else if (ch === '*') {
      i++;
      lit = '';
    } else if ('0#?.,'.includes(ch) || (seenDigit && /[eE]/.test(ch) && /[+-]/.test(tokens[i + 1] ?? ''))) {
      if (/[eE]/.test(ch)) {
        pattern += pendingLiteral + 'E' + tokens[i + 1];
        pendingLiteral = '';
        i++;
        continue;
      }
      if (seenDigit) pattern += pendingLiteral;
      else prefix += pendingLiteral;
      pendingLiteral = '';
      seenDigit = true;
      pattern += ch;
      continue;
    } else lit = ch;
    pendingLiteral += lit;
  }
  if (seenDigit) suffix = pendingLiteral;
  else prefix += pendingLiteral;

  const pctCount = (prefix + suffix).split('%').length - 1;
  let x = n * Math.pow(100, pctCount);

  // scientific
  const eIdx = pattern.search(/E[+-]/);
  let expPart = '';
  let mant = pattern;
  if (eIdx >= 0) {
    mant = pattern.slice(0, eIdx);
    const expDigits = pattern.slice(eIdx + 2).replace(/[^0#]/g, '').length || 1;
    const decs = (mant.split('.')[1] ?? '').replace(/[^0#?]/g, '').length;
    if (x === 0) {
      expPart = 'E+' + '0'.repeat(expDigits);
    } else {
      let e = Math.floor(Math.log10(Math.abs(x)));
      let m = x / Math.pow(10, e);
      if (Number(Math.abs(m).toFixed(decs)) >= 10) {
        e += 1;
        m = x / Math.pow(10, e);
      }
      x = m;
      expPart = 'E' + (e < 0 ? '-' : '+') + String(Math.abs(e)).padStart(expDigits, '0');
    }
  }

  // Trailing commas after the integer placeholders scale by 1000 each.
  const dot = mant.indexOf('.');
  let intPat = dot >= 0 ? mant.slice(0, dot) : mant;
  const decPat = dot >= 0 ? mant.slice(dot + 1) : '';
  const tc = /,+$/.exec(intPat)?.[0].length ?? 0;
  if (tc) {
    x /= Math.pow(1000, tc);
    intPat = intPat.slice(0, -tc);
  }
  const grouping = intPat.includes(',');
  const minInt = intPat.replace(/[^0]/g, '').length;
  const minDec = decPat.replace(/[^0]/g, '').length;
  const maxDec = decPat.replace(/[^0#?]/g, '').length;

  const neg = x < 0;
  const rounded = roundHalfAway(Math.abs(x), maxDec);
  let [ip, dp = ''] = rounded.toFixed(maxDec).split('.');
  while (dp.length > minDec && dp.endsWith('0')) dp = dp.slice(0, -1);
  if (ip === '0' && minInt === 0 && dp.length > 0) ip = '';
  ip = ip.padStart(minInt, '0');
  if (grouping) ip = ip.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  let s = dp.length ? ip + '.' + dp : ip;
  if (s === '') s = '0';
  const isZero = rounded === 0 && !expPart;
  return (neg && !isZero ? '-' : '') + prefix + s + expPart + suffix;
}

function decimalShift(value: number, places: number): number {
  if (value === 0 || !Number.isFinite(value)) return value;
  const [significand, exponent = '0'] = String(value).split('e');
  return Number(`${significand}e${Number(exponent) + places}`);
}

export function roundDecimal(x: number, digits: number, integer: (n: number) => number): number {
  if (!Number.isFinite(x) || x === 0) return x;
  const magnitude = Math.abs(x);
  const scaled = decimalShift(magnitude, digits);
  if (scaled === Infinity) return x; // requested digits are below the numeric precision
  if (scaled === 0 && integer(Number.MIN_VALUE) === 1) {
    return Math.sign(x) * decimalShift(1, -digits);
  }
  return Math.sign(x) * decimalShift(integer(scaled), -digits);
}

export function roundHalfAway(x: number, digits: number): number {
  return roundDecimal(x, digits, Math.round);
}

function formatDate(serial: number, tokens: string): string {
  const p = serialToParts(serial);
  const ampm = /AM\/PM|A\/P/i.test(tokens);
  let out = '';
  const lower = tokens;
  let i = 0;
  let lastWasHour = false;
  const toks: { k: string; t: string }[] = [];
  while (i < lower.length) {
    const ch = lower[i];
    if (ch === '"') {
      const j = lower.indexOf('"', i + 1);
      toks.push({ k: 'lit', t: lower.slice(i + 1, j < 0 ? undefined : j) });
      i = j < 0 ? lower.length : j + 1;
      continue;
    }
    if (ch === '\\') {
      toks.push({ k: 'lit', t: lower[i + 1] ?? '' });
      i += 2;
      continue;
    }
    if (/^AM\/PM/i.test(lower.slice(i))) {
      toks.push({ k: 'ampm', t: '' });
      i += 5;
      continue;
    }
    if (/^A\/P/i.test(lower.slice(i))) {
      toks.push({ k: 'ap', t: '' });
      i += 3;
      continue;
    }
    const el = /^\[(h+|m+|s+)\]/i.exec(lower.slice(i));
    if (el) {
      toks.push({ k: 'el' + el[1][0].toLowerCase(), t: el[1] });
      i += el[0].length;
      continue;
    }
    const run = /^(y+|m+|d+|h+|s+)/i.exec(lower.slice(i));
    if (run) {
      toks.push({ k: run[1][0].toLowerCase(), t: run[1] });
      i += run[1].length;
      continue;
    }
    if (ch === '.' && /^\.0+/.test(lower.slice(i))) {
      const z = /^\.0+/.exec(lower.slice(i))![0];
      toks.push({ k: 'frac', t: z });
      i += z.length;
      continue;
    }
    toks.push({ k: 'lit', t: ch === '_' ? ' ' : ch });
    i += ch === '_' || ch === '*' ? 2 : 1;
  }
  // Resolve m as minutes when after h or before s.
  for (let k = 0; k < toks.length; k++) {
    if (toks[k].k !== 'm' || toks[k].t.length > 2) continue;
    let prev = k - 1;
    while (prev >= 0 && toks[prev].k === 'lit') prev--;
    let nxt = k + 1;
    while (nxt < toks.length && toks[nxt].k === 'lit') nxt++;
    if ((prev >= 0 && (toks[prev].k === 'h' || toks[prev].k === 'elh')) || (nxt < toks.length && toks[nxt].k === 's'))
      toks[k].k = 'min';
  }
  const totalSecs = Math.round(serial * 86400);
  for (const t of toks) {
    const n = t.t.length;
    switch (t.k) {
      case 'lit': out += t.t; break;
      case 'y': out += n <= 2 ? String(p.y % 100).padStart(2, '0') : String(p.y); break;
      case 'm':
        out += n === 1 ? p.m : n === 2 ? String(p.m).padStart(2, '0') : n === 3 ? MONTHS[p.m - 1].slice(0, 3) : n === 5 ? MONTHS[p.m - 1][0] : MONTHS[p.m - 1];
        break;
      case 'd':
        out += n === 1 ? p.d : n === 2 ? String(p.d).padStart(2, '0') : n === 3 ? DAYS[p.dow].slice(0, 3) : DAYS[p.dow];
        break;
      case 'h': {
        let h = p.hh;
        if (ampm) h = h % 12 === 0 ? 12 : h % 12;
        out += n >= 2 ? String(h).padStart(2, '0') : h;
        lastWasHour = true;
        break;
      }
      case 'min': out += n >= 2 ? String(p.mi).padStart(2, '0') : p.mi; break;
      case 's': out += n >= 2 ? String(p.ss).padStart(2, '0') : p.ss; break;
      case 'frac': out += '.' + String(p.ms).padStart(3, '0').slice(0, t.t.length - 1); break;
      case 'ampm': out += p.hh < 12 ? 'AM' : 'PM'; break;
      case 'ap': out += p.hh < 12 ? 'A' : 'P'; break;
      case 'elh': out += (serial < 0 ? '-' : '') + String(Math.floor(Math.abs(totalSecs) / 3600)).padStart(n, '0'); break;
      case 'elm': out += String(Math.floor(Math.abs(totalSecs) / 60)).padStart(n, '0'); break;
      case 'els': out += String(Math.abs(totalSecs)).padStart(n, '0'); break;
    }
  }
  void lastWasHour;
  return out;
}

export function isDateFormat(fmt?: string): boolean {
  if (!fmt || fmt === 'General' || fmt === '@') return false;
  return isDateSection(compile(fmt).sections[0].tokens);
}

// ---------------------------------------------------------------- input parsing

export interface ParsedInput {
  value: Scalar;
  formula?: string;
  format?: string;
}

const MONTH_ABBR = MONTHS.map((m) => m.slice(0, 3).toLowerCase());

function monthIndex(s: string): number {
  const low = s.toLowerCase();
  const i = MONTH_ABBR.indexOf(low.slice(0, 3));
  if (i < 0) return -1;
  return low.length === 3 || MONTHS[i].toLowerCase().startsWith(low) ? i : -1;
}

function validDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false;
  return d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function fixYear(y: string): number {
  const n = Number(y);
  if (y.length <= 2) return n < 30 ? 2000 + n : 1900 + n;
  return n;
}

function parseTimePart(s: string): { frac: number; fmt: string } | null {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}(?:\.\d+)?))?\s*(am|pm|a|p)?$/i.exec(s.trim());
  if (!m) return null;
  let h = Number(m[1]);
  const mi = Number(m[2]);
  const sec = m[3] ? Number(m[3]) : 0;
  if (mi > 59 || sec >= 60) return null;
  if (m[4]) {
    if (h < 1 || h > 12) return null;
    const pm = m[4].toLowerCase().startsWith('p');
    h = (h % 12) + (pm ? 12 : 0);
  } else if (h > 23) return null;
  const fmt = (m[3] ? 'h:mm:ss' : 'h:mm') + (m[4] ? ' AM/PM' : '');
  return { frac: (h * 3600 + mi * 60 + sec) / 86400, fmt };
}

/** Parse a date and/or time string into a serial. */
export function parseDateTime(text: string): { serial: number; fmt: string } | null {
  const s = text.trim();
  let m: RegExpExecArray | null;
  const time = parseTimePart(s);
  if (time) return { serial: time.frac, fmt: time.fmt };
  let datePart = s;
  let timePart = '';
  const sp = /^(.+?)[ T](\d{1,2}:\d{2}.*)$/.exec(s);
  if (sp) {
    datePart = sp[1];
    timePart = sp[2];
  }
  let y = 0, mo = 0, d = 0;
  let fmt = '';
  if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(datePart))) {
    y = +m[1]; mo = +m[2]; d = +m[3]; fmt = 'yyyy-mm-dd';
  } else if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(datePart))) {
    mo = +m[1]; d = +m[2]; y = fixYear(m[3]); fmt = 'm/d/yyyy';
  } else if ((m = /^(\d{1,2})\/(\d{1,2})$/.exec(datePart))) {
    mo = +m[1]; d = +m[2]; y = new Date().getFullYear(); fmt = 'm/d/yyyy';
  } else if ((m = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(datePart))) {
    y = +m[1]; mo = +m[2]; d = +m[3]; fmt = 'yyyy/mm/dd';
  } else if ((m = /^(\d{1,2})[- ]([A-Za-z]{3,9})[- ,]+(\d{2}|\d{4})$/.exec(datePart))) {
    d = +m[1]; mo = monthIndex(m[2]) + 1; y = fixYear(m[3]); fmt = 'd mmm yyyy';
  } else if ((m = /^([A-Za-z]{3,9})\.? (\d{1,2}),? (\d{4})$/.exec(datePart))) {
    mo = monthIndex(m[1]) + 1; d = +m[2]; y = +m[3]; fmt = 'mmm d, yyyy';
  } else return null;
  if (!validDate(y, mo, d)) return null;
  let serial = dateToSerial(y, mo, d);
  if (timePart) {
    const t = parseTimePart(timePart);
    if (!t) return null;
    serial += t.frac;
    fmt += ' ' + t.fmt;
  }
  return { serial, fmt };
}

/** Parse number-like text: plain, grouped, percent, currency, scientific. */
export function parseNumber(text: string): { value: number; fmt?: string } | null {
  let s = text.trim();
  if (!s) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) {
    neg = true;
    s = s.slice(1, -1).trim();
  }
  if (s.startsWith('-')) {
    neg = !neg;
    s = s.slice(1).trim();
  } else if (s.startsWith('+')) s = s.slice(1).trim();
  let currency = '';
  const cm = /^([$€£¥])\s*/.exec(s);
  if (cm) {
    currency = cm[1];
    s = s.slice(cm[0].length);
    if (s.startsWith('-')) {
      neg = !neg;
      s = s.slice(1);
    }
  }
  let pct = false;
  if (s.endsWith('%')) {
    pct = true;
    s = s.slice(0, -1).trim();
  }
  const m = /^(\d{1,3}(?:,\d{3})+|\d+)?(\.\d*)?([eE][+-]?\d+)?$/.exec(s);
  if (!m || (!m[1] && !(m[2] && m[2].length > 1))) return null;
  const grouped = !!m[1] && m[1].includes(',');
  let value = Number((m[1] ?? '0').replace(/,/g, '') + (m[2] ?? '') + (m[3] ?? ''));
  if (Number.isNaN(value)) return null;
  if (neg) value = -value;
  const decs = m[2] ? m[2].length - 1 : 0;
  let fmt: string | undefined;
  if (pct) {
    value /= 100;
    fmt = decs ? '0.' + '0'.repeat(decs) + '%' : '0%';
  } else if (currency) {
    fmt = `${currency}#,##0${decs ? '.' + '0'.repeat(Math.max(decs, 2)) : ''}`;
    if (decs === 1) fmt = `${currency}#,##0.00`;
  } else if (m[3]) fmt = '0.00E+00';
  else if (grouped) fmt = decs ? '#,##0.' + '0'.repeat(decs) : '#,##0';
  return { value, fmt };
}

/** Interpret what a user typed into a cell. */
export function parseInput(text: string): ParsedInput {
  if (text === '') return { value: null };
  if (text.startsWith("'")) return { value: text.slice(1) };
  if (text.startsWith('=') && text.length > 1) return { value: null, formula: text.slice(1) };
  const up = text.trim().toUpperCase();
  if (up === 'TRUE' || up === 'FALSE') return { value: up === 'TRUE' };
  const num = parseNumber(text);
  if (num) return { value: num.value, format: num.fmt };
  const dt = parseDateTime(text);
  if (dt) return { value: dt.serial, format: dt.fmt };
  return { value: text };
}

/** Coerce text to a number like arithmetic does (numbers, %, currency, dates). */
export function textToNumber(text: string): number | null {
  const n = parseNumber(text);
  if (n) return n.value;
  const d = parseDateTime(text);
  return d ? d.serial : null;
}

export const FORMAT_PRESETS: { id: string; label: string; fmt: string; sample: string }[] = [
  { id: 'general', label: 'Automatic', fmt: 'General', sample: '' },
  { id: 'text', label: 'Plain text', fmt: '@', sample: '' },
  { id: 'number', label: 'Number', fmt: '#,##0.00', sample: '1,000.12' },
  { id: 'percent', label: 'Percent', fmt: '0.00%', sample: '10.12%' },
  { id: 'scientific', label: 'Scientific', fmt: '0.00E+00', sample: '1.01E+03' },
  { id: 'accounting', label: 'Accounting', fmt: '$#,##0.00;($#,##0.00);"-"', sample: '$(1,000.12)' },
  { id: 'financial', label: 'Financial', fmt: '#,##0.00;(#,##0.00)', sample: '(1,000.12)' },
  { id: 'currency', label: 'Currency', fmt: '$#,##0.00', sample: '$1,000.12' },
  { id: 'currency0', label: 'Currency rounded', fmt: '$#,##0', sample: '$1,000' },
  { id: 'date', label: 'Date', fmt: 'm/d/yyyy', sample: '9/26/2008' },
  { id: 'time', label: 'Time', fmt: 'h:mm:ss AM/PM', sample: '3:59:00 PM' },
  { id: 'datetime', label: 'Date time', fmt: 'm/d/yyyy h:mm:ss', sample: '9/26/2008 15:59:00' },
  { id: 'duration', label: 'Duration', fmt: '[h]:mm:ss', sample: '24:01:00' },
];
