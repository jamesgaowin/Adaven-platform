/**
 * Expand a bounded recurring voucher series into concrete YYYY-MM-DD dates.
 * Count-based: past tense anchors today as the last entry; future tense as the first.
 * Range-based: closed interval, including future dates.
 */

import { getLocalDateString } from './date-utils';

export type RecurringFrequency = 'weekly' | 'biweekly' | 'monthly' | 'quarterly';
export type RecurringAnchor = 'first' | 'last';

export const RECURRING_SERIES_MIN_COUNT = 2;
export const RECURRING_SERIES_MAX_COUNT = 60;

export type RecurringCountSpec = {
  frequency: RecurringFrequency;
  count: number;
  anchor: RecurringAnchor;
  /** Defaults to today when omitted. */
  anchorDate?: string;
  dayOfMonth?: number | null;
  /** 0 = Sunday … 6 = Saturday */
  weekday?: number | null;
};

export type RecurringRangeSpec = {
  frequency: RecurringFrequency;
  startDate: string;
  endDate: string;
  dayOfMonth?: number | null;
  weekday?: number | null;
};

export type RecurringExpandResult =
  | { ok: true; dates: string[] }
  | { ok: false; reason: 'too_few' | 'too_many' | 'invalid'; count?: number };

function parseYmd(ymd: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((ymd || '').trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(y, mo - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
  return dt;
}

function ymd(date: Date): string {
  return getLocalDateString(date);
}

function daysInMonth(year: number, monthIndex: number): number {
  return new Date(year, monthIndex + 1, 0).getDate();
}

function clampDay(year: number, monthIndex: number, day: number): number {
  return Math.min(Math.max(1, day), daysInMonth(year, monthIndex));
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

function addMonthsClamped(date: Date, months: number, dayOfMonth?: number | null): Date {
  const targetDay = dayOfMonth && dayOfMonth >= 1 ? dayOfMonth : date.getDate();
  const raw = new Date(date.getFullYear(), date.getMonth() + months, 1);
  const day = clampDay(raw.getFullYear(), raw.getMonth(), targetDay);
  return new Date(raw.getFullYear(), raw.getMonth(), day);
}

function compareYmd(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function weekdayOnOrBefore(date: Date, weekday: number): Date {
  const delta = (date.getDay() - weekday + 7) % 7;
  return addDays(date, -delta);
}

function weekdayOnOrAfter(date: Date, weekday: number): Date {
  const delta = (weekday - date.getDay() + 7) % 7;
  return addDays(date, delta);
}

function monthlyDueOnOrBefore(today: Date, dayOfMonth: number): Date {
  const thisMonth = new Date(
    today.getFullYear(),
    today.getMonth(),
    clampDay(today.getFullYear(), today.getMonth(), dayOfMonth),
  );
  if (compareYmd(ymd(thisMonth), ymd(today)) <= 0) return thisMonth;
  return addMonthsClamped(thisMonth, -1, dayOfMonth);
}

function monthlyDueOnOrAfter(today: Date, dayOfMonth: number): Date {
  const thisMonth = new Date(
    today.getFullYear(),
    today.getMonth(),
    clampDay(today.getFullYear(), today.getMonth(), dayOfMonth),
  );
  if (compareYmd(ymd(thisMonth), ymd(today)) >= 0) return thisMonth;
  return addMonthsClamped(thisMonth, 1, dayOfMonth);
}

function stepDate(
  date: Date,
  frequency: RecurringFrequency,
  direction: 1 | -1,
  dayOfMonth?: number | null,
): Date {
  if (frequency === 'weekly') return addDays(date, 7 * direction);
  if (frequency === 'biweekly') return addDays(date, 14 * direction);
  if (frequency === 'monthly') return addMonthsClamped(date, 1 * direction, dayOfMonth);
  return addMonthsClamped(date, 3 * direction, dayOfMonth);
}

function resolveCountAnchorDate(spec: RecurringCountSpec, today: Date): Date {
  const explicit = spec.anchorDate ? parseYmd(spec.anchorDate) : null;
  const base = explicit ?? today;
  if (spec.frequency === 'weekly' || spec.frequency === 'biweekly') {
    if (spec.weekday != null && spec.weekday >= 0 && spec.weekday <= 6) {
      return spec.anchor === 'last'
        ? weekdayOnOrBefore(base, spec.weekday)
        : weekdayOnOrAfter(base, spec.weekday);
    }
    return base;
  }
  if (spec.dayOfMonth != null && spec.dayOfMonth >= 1 && spec.dayOfMonth <= 31) {
    return spec.anchor === 'last'
      ? monthlyDueOnOrBefore(base, spec.dayOfMonth)
      : monthlyDueOnOrAfter(base, spec.dayOfMonth);
  }
  return base;
}

function firstRangeDate(spec: RecurringRangeSpec, start: Date): Date {
  if (spec.frequency === 'weekly' || spec.frequency === 'biweekly') {
    if (spec.weekday != null && spec.weekday >= 0 && spec.weekday <= 6) {
      return weekdayOnOrAfter(start, spec.weekday);
    }
    return start;
  }
  if (spec.dayOfMonth != null && spec.dayOfMonth >= 1 && spec.dayOfMonth <= 31) {
    return monthlyDueOnOrAfter(start, spec.dayOfMonth);
  }
  return start;
}

function finalizeDates(dates: string[]): RecurringExpandResult {
  const unique = Array.from(new Set(dates)).sort(compareYmd);
  if (unique.length < RECURRING_SERIES_MIN_COUNT) {
    return { ok: false, reason: 'too_few', count: unique.length };
  }
  if (unique.length > RECURRING_SERIES_MAX_COUNT) {
    return { ok: false, reason: 'too_many', count: unique.length };
  }
  return { ok: true, dates: unique };
}

export function expandRecurringCount(spec: RecurringCountSpec, today: Date = new Date()): RecurringExpandResult {
  const count = Math.floor(Number(spec.count));
  if (!Number.isFinite(count) || count < 1) return { ok: false, reason: 'invalid' };
  if (count > RECURRING_SERIES_MAX_COUNT) return { ok: false, reason: 'too_many', count };
  const anchor = resolveCountAnchorDate(spec, today);
  const direction: 1 | -1 = spec.anchor === 'last' ? -1 : 1;
  const dates: string[] = [];
  let cursor = anchor;
  for (let i = 0; i < count; i++) {
    dates.push(ymd(cursor));
    cursor = stepDate(cursor, spec.frequency, direction, spec.dayOfMonth);
  }
  return finalizeDates(dates);
}

export function expandRecurringRange(spec: RecurringRangeSpec): RecurringExpandResult {
  const start = parseYmd(spec.startDate);
  const end = parseYmd(spec.endDate);
  if (!start || !end) return { ok: false, reason: 'invalid' };
  if (compareYmd(spec.startDate, spec.endDate) > 0) return { ok: false, reason: 'invalid' };

  const dates: string[] = [];
  let cursor = firstRangeDate(spec, start);
  let guard = 0;
  while (compareYmd(ymd(cursor), spec.endDate) <= 0 && guard < RECURRING_SERIES_MAX_COUNT + 5) {
    if (compareYmd(ymd(cursor), spec.startDate) >= 0) dates.push(ymd(cursor));
    cursor = stepDate(cursor, spec.frequency, 1, spec.dayOfMonth);
    guard += 1;
  }
  if (guard >= RECURRING_SERIES_MAX_COUNT + 5) {
    return { ok: false, reason: 'too_many', count: dates.length };
  }
  return finalizeDates(dates);
}
