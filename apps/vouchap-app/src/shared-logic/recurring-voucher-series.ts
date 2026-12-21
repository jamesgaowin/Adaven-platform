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
  | { status: 'complete_count'; frequency: RecurringFrequency; count: number; anchor: RecurringAnchor; dayOfMonth?: number | null; weekday?: number | null }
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

export function mergeSeriesDraft(base: RecurringSeriesDraft, extra: RecurringSeriesDraft, combinedText: string): RecurringSeriesDraft {
  const tenseFromText = detectTenseFromText(combinedText);
  const anchorReply = detectAnchorReply(combinedText);
  let tense: SeriesTense = extra.tense || base.tense || tenseFromText;
  if (anchorReply === 'first') tense = 'future';
  if (anchorReply === 'last') tense = 'past';
  if (tense === 'unknown' && tenseFromText !== 'unknown') tense = tenseFromText;
  return {
    frequency: extra.frequency || base.frequency || parseFrequency(null, combinedText),
    count: extra.count ?? base.count ?? parseCount(null, combinedText),
    startDate: extra.startDate || base.startDate || null,
    endDate: extra.endDate || base.endDate || null,
    dayOfMonth: extra.dayOfMonth ?? base.dayOfMonth ?? parseDayOfMonth(null, combinedText),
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
  return {
    frequency: parseFrequency(p.frequency ?? p.interval ?? p.period, text),
    count: parseCount(p.count ?? p.occurrenceCount ?? p.times, text),
    startDate: coerceDate(p.startDate ?? p.rangeStart),
    endDate: coerceDate(p.endDate ?? p.rangeEnd),
    dayOfMonth: parseDayOfMonth(p.dayOfMonth ?? p.day, text),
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
    if (tense === 'unknown') missing.push('tense');
    else {
      return {
        status: 'complete_count',
        frequency,
        count: count!,
        anchor: tense === 'past' ? 'last' : 'first',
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
      anchorDate: getLocalDateString(today),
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
