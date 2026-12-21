/**
 * Detect, complete, and clarify bounded recurring voucher series
 * (frequency + count, or frequency + date range).
 */

import { getLocalDateString } from './date-utils';
import {
  expandRecurringCount,
  expandRecurringRange,
  type RecurringAnchor,
  type RecurringExpandResult,
  type RecurringFrequency,
} from './recurring-voucher-expand';

export type SeriesTense = 'past' | 'future' | 'unknown';
export type SeriesLanguage = 'zh' | 'en';
export type SeriesMissingField = 'frequency' | 'count_or_range' | 'tense';

export type RecurringSeriesDraft = {
  frequency?: RecurringFrequency | null;
  count?: number | null;
  startDate?: string | null;
  endDate?: string | null;
  dayOfMonth?: number | null;
  weekday?: number | null;
  tense?: SeriesTense | null;
  inputLanguage?: SeriesLanguage | null;
};

export type RecurringSeriesCompleteness =
  | { status: 'complete_range'; frequency: RecurringFrequency; startDate: string; endDate: string; dayOfMonth?: number | null; weekday?: number | null }
  | { status: 'complete_count'; frequency: RecurringFrequency; count: number; anchor: RecurringAnchor; startDate?: string | null; dayOfMonth?: number | null; weekday?: number | null }
  | { status: 'incomplete'; missing: SeriesMissingField[] }
  | { status: 'not_series' };

const FREQUENCY_RE =
  /每周|每星期|双周|每两周|每2周|隔周|每月|每个月|按月|每季|每个季度|按季|weekly|bi-?weekly|every\s+two\s+weeks|every\s+month|monthly|quarterly|every\s+quarter/i;

const COUNT_RE =
  /共\s*\d+\s*笔|一共\s*\d+\s*笔|\d+\s*笔|\d+\s*次|连续\s*\d+|for\s+\d+\s+(?:times|payments|months|weeks)|(?:times|payments)\b/i;

const RANGE_RE =
  /从.+[至到]|[至到].+月|\d{4}\s*年\s*\d{1,2}\s*月\s*[至到-]|\d{4}-\d{1,2}.+[至到-].+\d{4}|from\s+.+\s+to\s+|through\s+|until\s+|全年|过去\s*\d+|接下来\s*\d+|last\s+\d+\s+months|next\s+\d+\s+months/i;

const SERIES_INTENT_RE =
  /每周|每星期|双周|每两周|每月|每个月|按月|每季|每个季度|共\s*\d+\s*笔|一共\s*\d+|连续\s*\d+\s*(?:个)?月|weekly|bi-?weekly|every\s+month|monthly|quarterly|every\s+quarter|\d+\s+payments/i;

const PAST_RE =
  /交了|付了|已交|已付|已扣|扣了|扣过|支付了|paid|already\s+paid|have\s+paid|has\s+paid|deducted/i;

const FUTURE_RE =
  /要交|将交|将付|需要交|待交|会交|将扣|要扣|will\s+pay|need\s+to\s+pay|going\s+to\s+pay|to\s+be\s+paid|shall\s+pay/i;

const JUST_ONE_RE =
  /只记一笔|只记一次|就一笔|仅一笔|just\s+one|only\s+one|single\s+(?:entry|payment|expense|income)/i;

const FIRST_ANCHOR_RE = /第一笔|首笔|开始|first(?:\s+one|\s+payment)?|starting/i;
const LAST_ANCHOR_RE = /最后一笔|末笔|最后|last(?:\s+one|\s+payment)?/i;

export function detectInputLanguage(text: string): SeriesLanguage {
  const raw = text || '';
  const zh = (raw.match(/[\u4e00-\u9fff]/g) || []).length;
  const en = (raw.match(/[A-Za-z]/g) || []).length;
  if (zh === 0 && en === 0) return 'en';
  return zh >= en ? 'zh' : 'en';
}

export function looksLikeSeriesIntent(text: string): boolean {
  return SERIES_INTENT_RE.test(text || '');
}

export function isJustOneReply(text: string): boolean {
  return JUST_ONE_RE.test((text || '').trim());
}

export function detectTenseFromText(text: string): SeriesTense {
  const raw = text || '';
  const past = PAST_RE.test(raw);
  const future = FUTURE_RE.test(raw);
  if (past && !future) return 'past';
  if (future && !past) return 'future';
  return 'unknown';
}

export function detectAnchorReply(text: string): RecurringAnchor | null {
  const raw = (text || '').trim();
  const first = FIRST_ANCHOR_RE.test(raw);
  const last = LAST_ANCHOR_RE.test(raw);
  if (first && !last) return 'first';
  if (last && !first) return 'last';
  if (/今天是第一|today\s+is\s+(?:the\s+)?first/i.test(raw)) return 'first';
  if (/今天是最后|today\s+is\s+(?:the\s+)?last/i.test(raw)) return 'last';
  return null;
}

export function parseFrequency(value: unknown, text?: string): RecurringFrequency | null {
  const raw = `${value ?? ''} ${text ?? ''}`.toLowerCase();
  if (/bi-?weekly|双周|每两周|每2周|隔周|every\s+two\s+weeks/.test(raw)) return 'biweekly';
  if (/quarterly|每季|每个季度|按季|every\s+quarter/.test(raw)) return 'quarterly';
  if (/weekly|每周|每星期/.test(raw)) return 'weekly';
  if (/monthly|每月|每个月|按月|every\s+month/.test(raw)) return 'monthly';
  return null;
}

function parseDurationMonths(text: string): number | null {
  const raw = text || '';
  const countedMonths = raw.match(/(\d+)\s*个月/) || raw.match(/for\s+(\d+)\s+months/i) || raw.match(/next\s+(\d+)\s+months/i);
  if (countedMonths) return Number(countedMonths[1]);
  const countedYears = raw.match(/(?<!\d)([1-9]|10)\s*年(?!\s*(?:\d|[0-9]*\s*月))/);
  if (countedYears) return Number(countedYears[1]) * 12;
  if (/新\s*一\s*年|一整年|一年|全年|for\s+(?:a|one|the\s+next)\s+year|next\s+year/i.test(raw)) return 12;
  return null;
}

function parseCount(value: unknown, text?: string): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value);
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  const raw = text || '';
  const m =
    raw.match(/共\s*(\d+)\s*笔/) ||
    raw.match(/一共\s*(\d+)\s*笔/) ||
    raw.match(/(\d+)\s*笔/) ||
    raw.match(/连续\s*(\d+)\s*(?:个)?月/) ||
    raw.match(/(\d+)\s*次/) ||
    raw.match(/for\s+(\d+)\s+(?:times|payments|months|weeks)/i) ||
    raw.match(/(\d+)\s+(?:times|payments)/i);
  if (m) return Number(m[1]);
  const duration = parseDurationMonths(raw);
  const frequency = parseFrequency(null, raw);
  if (duration && frequency === 'monthly') return duration;
  if (duration && frequency === 'quarterly') return Math.max(1, Math.round(duration / 3));
  if (duration && frequency === 'weekly') return Math.max(1, Math.round((duration * 52) / 12));
  if (duration && frequency === 'biweekly') return Math.max(1, Math.round((duration * 26) / 12));
  return null;
}

function parseDayOfMonth(value: unknown, text?: string): number | null {
  if (typeof value === 'number' && value >= 1 && value <= 31) return Math.floor(value);
  const raw = text || '';
  const m = raw.match(/每(?:个)?月\s*(\d{1,2})\s*[日号]/) || raw.match(/(\d{1,2})(?:st|nd|rd|th)\s+of\s+(?:each|every)\s+month/i);
  if (m) {
    const d = Number(m[1]);
    if (d >= 1 && d <= 31) return d;
  }
  return null;
}

function coerceDate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const t = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
  return null;
}

type MonthPoint = {
  year: number | null;
  month: number;
  day: number | null;
};

const EN_MONTHS: Record<string, number> = {
  january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3, april: 4, apr: 4,
  may: 5, june: 6, jun: 6, july: 7, jul: 7, august: 8, aug: 8, september: 9,
  sept: 9, sep: 9, october: 10, oct: 10, november: 11, nov: 11, december: 12, dec: 12,
};

function expandYear(raw: number): number {
  if (raw >= 100) return raw;
  return raw <= 30 ? 2000 + raw : 1900 + raw;
}

function daysInMonth(year: number, month: number): number {
  return new Date(year, month, 0).getDate();
}

function toYmd(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function inferYearForMonth(month: number, today: Date): number {
  const currentMonth = today.getMonth() + 1;
  return month < currentMonth ? today.getFullYear() + 1 : today.getFullYear();
}

function resolvePoint(
  point: MonthPoint,
  today: Date,
  fallbackYear?: number | null,
  bound: 'start' | 'end' = 'start',
): { ymd: string; year: number; dayOfMonth: number | null } {
  const year = point.year ?? fallbackYear ?? inferYearForMonth(point.month, today);
  const day = point.day ?? (bound === 'end' ? daysInMonth(year, point.month) : 1);
  return {
    ymd: toYmd(year, point.month, Math.min(day, daysInMonth(year, point.month))),
    year,
    dayOfMonth: point.day,
  };
}

function relativeYear(word: string, today: Date): number | null {
  const y = today.getFullYear();
  if (word === '今年') return y;
  if (word === '明年') return y + 1;
  if (word === '后年') return y + 2;
  if (word === '去年') return y - 1;
  return null;
}

function parseChineseMonthPoint(raw: string, today: Date = new Date()): MonthPoint | null {
  const m = raw.match(/^(?:(今年|明年|后年|去年)|(\d{2}|\d{4})\s*年\s*)?(\d{1,2})\s*月份?(?:\s*(\d{1,2})\s*[日号])?$/);
  if (!m) return null;
  const month = Number(m[3]);
  if (month < 1 || month > 12) return null;
  const day = m[4] ? Number(m[4]) : null;
  if (day != null && (day < 1 || day > 31)) return null;
  const year = m[1] ? relativeYear(m[1], today) : m[2] ? expandYear(Number(m[2])) : null;
  return { year, month, day };
}

function parseEnglishMonthPoint(raw: string): MonthPoint | null {
  const t = raw.trim().toLowerCase();
  const monthMatch = t.match(/^(january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sept|sep|october|oct|november|nov|december|dec)\.?/);
  if (!monthMatch) return null;
  const month = EN_MONTHS[monthMatch[1]];
  const rest = t.slice(monthMatch[0].length).replace(/,/g, ' ').trim();
  let day: number | null = null;
  let year: number | null = null;
  const yearOnly = rest.match(/^(\d{4})$/);
  const dayYear = rest.match(/^(\d{1,2})(?:st|nd|rd|th)?(?:\s+(\d{2}|\d{4}))?$/);
  if (yearOnly) {
    year = Number(yearOnly[1]);
  } else if (dayYear) {
    day = Number(dayYear[1]);
    if (day < 1 || day > 31) return null;
    if (dayYear[2]) year = expandYear(Number(dayYear[2]));
  } else if (rest) {
    return null;
  }
  return { year, month, day };
}

function parseIsoMonthPoint(raw: string): MonthPoint | null {
  const full = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (full) {
    return { year: Number(full[1]), month: Number(full[2]), day: Number(full[3]) };
  }
  const ym = raw.match(/^(\d{4})-(\d{1,2})$/);
  if (ym) return { year: Number(ym[1]), month: Number(ym[2]), day: null };
  return null;
}

function parseMonthPoint(raw: string, today: Date = new Date()): MonthPoint | null {
  const t = (raw || '').trim();
  if (!t) return null;
  return parseIsoMonthPoint(t) || parseChineseMonthPoint(t, today) || parseEnglishMonthPoint(t);
}

function addMonthsToPoint(point: MonthPoint, months: number, today: Date): MonthPoint {
  const resolved = resolvePoint(point, today, null, 'start');
  const dt = new Date(resolved.year, point.month - 1 + months, 1);
  return { year: dt.getFullYear(), month: dt.getMonth() + 1, day: point.day };
}

function parseStartCue(text: string, today: Date): MonthPoint | null {
  const raw = text || '';
  if (/(?:这个月|本月|当月)\s*(?:起|开始)/.test(raw) || /\b(?:this|current)\s+month\b/i.test(raw)) {
    return { year: today.getFullYear(), month: today.getMonth() + 1, day: null };
  }
  const zh = raw.match(new RegExp(`(?:从\\s*)?(${ZH_MONTH_TOKEN_WITH_REL})\\s*(?:起|开始)`));
  if (zh) return parseMonthPoint(zh[1], today);
  const en = raw.match(new RegExp(`(?:starting|start(?:ing)?\\s+from|from)\\s+(${EN_MONTH_TOKEN})`, 'i'));
  if (en) return parseMonthPoint(en[1], today);
  return null;
}

const ZH_MONTH_TOKEN = String.raw`(?:(?:今年|明年|后年|去年)|(?:\d{2}|\d{4})\s*年\s*)?\d{1,2}\s*月份?(?:\s*\d{1,2}\s*[日号])?`;
const ZH_MONTH_TOKEN_WITH_REL = ZH_MONTH_TOKEN;
const EN_MONTH_TOKEN = String.raw`(?:january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sept|sep|october|oct|november|nov|december|dec)\.?(?:\s+\d{1,2}(?:st|nd|rd|th))?(?:\s*,?\s*(?:19|20)\d{2})?`;
const ISO_MONTH_TOKEN = String.raw`\d{4}-\d{1,2}(?:-\d{1,2})?`;
const MONTH_TOKEN = `(?:${ISO_MONTH_TOKEN}|${ZH_MONTH_TOKEN}|${EN_MONTH_TOKEN})`;

/** Parse explicit start/end months from Chinese or English series text. */
export function parseSeriesDatesFromText(
  text: string,
  today: Date = new Date(),
): { startDate: string | null; endDate: string | null; dayOfMonth: number | null } {
  const raw = text || '';
  const rangeRe = new RegExp(
    `(?:从\\s*)?(${MONTH_TOKEN})\\s*[至到~\\-]\\s*(${MONTH_TOKEN})|(?:from\\s+)(${MONTH_TOKEN})\\s+(?:to|through|until)\\s+(${MONTH_TOKEN})`,
    'ig',
  );
  let rangeMatch: RegExpExecArray | null;
  let lastRange: { start: MonthPoint; end: MonthPoint } | null = null;
  while ((rangeMatch = rangeRe.exec(raw))) {
    const start = parseMonthPoint(rangeMatch[1] || rangeMatch[3] || '', today);
    const end = parseMonthPoint(rangeMatch[2] || rangeMatch[4] || '', today);
    if (start && end) lastRange = { start, end };
  }
  if (lastRange) {
    const start = resolvePoint(lastRange.start, today, null, 'start');
    let endYear = lastRange.end.year ?? start.year;
    if (lastRange.end.year == null && lastRange.end.month < lastRange.start.month) endYear += 1;
    const end = resolvePoint({ ...lastRange.end, year: endYear }, today, endYear, 'end');
    return {
      startDate: start.ymd,
      endDate: end.ymd,
      dayOfMonth: lastRange.start.day ?? lastRange.end.day,
    };
  }

  const startCue = parseStartCue(raw, today);
  const durationMonths = parseDurationMonths(raw);
  if (startCue && durationMonths && durationMonths > 0) {
    const start = resolvePoint(startCue, today, null, 'start');
    const endPoint = addMonthsToPoint(startCue, durationMonths - 1, today);
    const end = resolvePoint(endPoint, today, endPoint.year, 'end');
    return { startDate: start.ymd, endDate: end.ymd, dayOfMonth: startCue.day };
  }

  const untilRe = new RegExp(
    `(?:直至|直到|截止(?:到|至)?|到)\\s*(${MONTH_TOKEN})|(?:until|through|till)\\s+(${MONTH_TOKEN})`,
    'ig',
  );
  let untilMatch: RegExpExecArray | null;
  let lastUntil: MonthPoint | null = null;
  while ((untilMatch = untilRe.exec(raw))) {
    const point = parseMonthPoint(untilMatch[1] || untilMatch[2] || '', today);
    if (point) lastUntil = point;
  }
  if (lastUntil) {
    const end = resolvePoint(lastUntil, today, null, 'end');
    const start = startCue ? resolvePoint(startCue, today, null, 'start').ymd : null;
    return { startDate: start, endDate: end.ymd, dayOfMonth: lastUntil.day ?? startCue?.day ?? null };
  }

  if (startCue) {
    const start = resolvePoint(startCue, today, null, 'start');
    return { startDate: start.ymd, endDate: null, dayOfMonth: startCue.day };
  }

  return { startDate: null, endDate: null, dayOfMonth: parseDayOfMonth(null, raw) };
}

export function parseExplicitAmountFromText(text: string): number | null {
  const raw = text || '';
  const labeled = raw.match(/(?:金额|数额|amount)\s*[:：]?\s*[\$￥]?\s*(\d+(?:\.\d{1,2})?)/i);
  if (labeled) return Number(labeled[1]);
  const withCurrency = raw.match(/[\$￥]\s*(\d+(?:\.\d{1,2})?)|(\d+(?:\.\d{1,2})?)\s*(?:元|块|加元|CAD|USD|AUD|EUR)/i);
  if (withCurrency) return Number(withCurrency[1] || withCurrency[2]);
  const bare = raw.match(/(?<!\d)(\d{3,6}(?:\.\d{1,2})?)(?!\s*[年月日号笔次份\-])/);
  if (bare && !/^(?:19|20)\d{2}$/.test(bare[1])) return Number(bare[1]);
  return null;
}

export function mergeSeriesDraft(base: RecurringSeriesDraft, extra: RecurringSeriesDraft, combinedText: string): RecurringSeriesDraft {
  const tenseFromText = detectTenseFromText(combinedText);
  const anchorReply = detectAnchorReply(combinedText);
  let tense: SeriesTense = extra.tense || base.tense || tenseFromText;
  if (anchorReply === 'first') tense = 'future';
  if (anchorReply === 'last') tense = 'past';
  if (tense === 'unknown' && tenseFromText !== 'unknown') tense = tenseFromText;
  const parsedDates = parseSeriesDatesFromText(combinedText);
  return {
    frequency: extra.frequency || base.frequency || parseFrequency(null, combinedText),
    count: extra.count ?? base.count ?? parseCount(null, combinedText),
    startDate: parsedDates.startDate || extra.startDate || base.startDate || null,
    endDate: parsedDates.endDate || extra.endDate || base.endDate || null,
    dayOfMonth: extra.dayOfMonth ?? base.dayOfMonth ?? parsedDates.dayOfMonth ?? parseDayOfMonth(null, combinedText),
    weekday: extra.weekday ?? base.weekday ?? null,
    tense,
    inputLanguage: extra.inputLanguage || base.inputLanguage || detectInputLanguage(combinedText),
  };
}

export function draftFromModelAndText(parsed: Record<string, unknown> | null, text: string): RecurringSeriesDraft {
  const p = parsed || {};
  const tenseRaw = String(p.tense ?? p.seriesTense ?? '').toLowerCase();
  let tense: SeriesTense = 'unknown';
  if (tenseRaw === 'past' || tenseRaw === 'future') tense = tenseRaw;
  const fromText = detectTenseFromText(text);
  if (tense === 'unknown') tense = fromText;
  const langRaw = String(p.inputLanguage ?? p.language ?? '').toLowerCase();
  const inputLanguage: SeriesLanguage = langRaw.startsWith('zh') || langRaw === 'chinese' ? 'zh' : langRaw.startsWith('en') ? 'en' : detectInputLanguage(text);
  const parsedDates = parseSeriesDatesFromText(text);
  return {
    frequency: parseFrequency(p.frequency ?? p.interval ?? p.period, text),
    count: parseCount(p.count ?? p.occurrenceCount ?? p.times, text),
    startDate: parsedDates.startDate || coerceDate(p.startDate ?? p.rangeStart),
    endDate: parsedDates.endDate || coerceDate(p.endDate ?? p.rangeEnd),
    dayOfMonth: parseDayOfMonth(p.dayOfMonth ?? p.day, text) ?? parsedDates.dayOfMonth,
    weekday: typeof p.weekday === 'number' ? p.weekday : null,
    tense,
    inputLanguage,
  };
}

export function assessSeriesCompleteness(draft: RecurringSeriesDraft, text: string): RecurringSeriesCompleteness {
  if (!looksLikeSeriesIntent(text) && !draft.frequency && !draft.count && !(draft.startDate && draft.endDate)) {
    return { status: 'not_series' };
  }
  const frequency = draft.frequency || parseFrequency(null, text);
  const count = draft.count ?? parseCount(null, text);
  const startDate = draft.startDate || null;
  const endDate = draft.endDate || null;
  const hasRange = Boolean(startDate && endDate);
  const hasCount = count != null && count >= 1;
  const missing: SeriesMissingField[] = [];
  if (!frequency) missing.push('frequency');
  if (!hasRange && !hasCount) missing.push('count_or_range');
  if (frequency && hasRange) {
    return {
      status: 'complete_range',
      frequency,
      startDate: startDate!,
      endDate: endDate!,
      dayOfMonth: draft.dayOfMonth,
      weekday: draft.weekday,
    };
  }
  if (frequency && hasCount) {
    const tense = draft.tense && draft.tense !== 'unknown' ? draft.tense : detectTenseFromText(text);
    if (startDate) {
      return {
        status: 'complete_count',
        frequency,
        count: count!,
        anchor: 'first',
        startDate,
        dayOfMonth: draft.dayOfMonth,
        weekday: draft.weekday,
      };
    }
    if (tense === 'unknown') missing.push('tense');
    else {
      return {
        status: 'complete_count',
        frequency,
        count: count!,
        anchor: tense === 'past' ? 'last' : 'first',
        startDate,
        dayOfMonth: draft.dayOfMonth,
        weekday: draft.weekday,
      };
    }
  }
  if (!looksLikeSeriesIntent(text) && missing.length > 0 && !frequency) {
    return { status: 'not_series' };
  }
  return { status: 'incomplete', missing: missing.length ? missing : ['count_or_range'] };
}

export function expandCompleteSeries(
  completeness: Extract<RecurringSeriesCompleteness, { status: 'complete_range' | 'complete_count' }>,
  today: Date = new Date(),
): RecurringExpandResult {
  if (completeness.status === 'complete_range') {
    return expandRecurringRange({
      frequency: completeness.frequency,
      startDate: completeness.startDate,
      endDate: completeness.endDate,
      dayOfMonth: completeness.dayOfMonth,
      weekday: completeness.weekday,
    });
  }
  return expandRecurringCount(
    {
      frequency: completeness.frequency,
      count: completeness.count,
      anchor: completeness.anchor,
      anchorDate: completeness.startDate || getLocalDateString(today),
      dayOfMonth: completeness.dayOfMonth,
      weekday: completeness.weekday,
    },
    today,
  );
}

export function buildClarificationQuestion(
  missing: SeriesMissingField[],
  language: SeriesLanguage,
): string {
  const zh = language === 'zh';
  const parts: string[] = [];
  if (missing.includes('frequency')) {
    parts.push(zh ? '间隔是每周、双周、每月还是每季？' : 'How often: weekly, every two weeks, monthly, or quarterly?');
  }
  if (missing.includes('count_or_range')) {
    parts.push(zh ? '一共几笔，或者起止时间是什么？' : 'How many payments, or what start and end dates?');
  }
  if (missing.includes('tense')) {
    parts.push(zh ? '今天是第一笔还是最后一笔？' : 'Is today the first payment or the last payment?');
  }
  const hint = zh ? '如果只记一笔，请回复「只记一笔」。' : 'Reply "just one" to log a single entry.';
  return `${parts.join(' ')}\n${hint}`.trim();
}

export function tooManySeriesMessage(language: SeriesLanguage, count?: number): string {
  if (language === 'zh') {
    return `一次最多记 60 笔周期账${count ? `（当前会展开 ${count} 笔）` : ''}。请缩小笔数或时间范围。`;
  }
  return `A recurring series can include at most 60 entries${count ? ` (this would create ${count})` : ''}. Narrow the count or date range.`;
}

export function combineOriginalAndReply(original: string, reply: string): string {
  return `${(original || '').trim()}\n${(reply || '').trim()}`.trim();
}

export function seriesIntentShouldSkipHistoryReuse(text: string): boolean {
  return looksLikeSeriesIntent(text);
}
