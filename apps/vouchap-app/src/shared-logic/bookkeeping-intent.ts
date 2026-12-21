/**
 * Lightweight bookkeeping intent planner.
 * Model understands side + action; amounts and history stay in the database.
 */

import * as FileSystem from 'expo-file-system/legacy';
import { GoogleGenerativeAI } from './gemini-server-sdk';
import { getLocalDateString } from './date-utils';
import { resolveModelsToTryOrder } from './ai-model-helper';
import { getRecognitionApiKeyPlaceholder } from './ai-provider';
import {
  looksLikeSeriesIntent,
  parseFrequency,
  parseSeriesDatesFromText,
  type RecurringSeriesDraft,
} from './recurring-voucher-series';
import { detectReuseIntent, isExistingPaymentPatchUtterance, shouldTryHistoryGrounding } from './expense-history-reuse';

export type BookkeepingSide = 'expense' | 'income' | 'unknown';
export type BookkeepingIntentKind = 'single' | 'reuse' | 'series' | 'backfill_missing' | 'adjust' | 'patch_existing';
export type BookkeepingTimeWindowType =
  | 'none'
  | 'this_month'
  | 'last_month'
  | 'last_year'
  | 'this_year'
  | 'range'
  | 'from_month_for_year';

export type BookkeepingIntentPlan = {
  side: BookkeepingSide;
  intent: BookkeepingIntentKind;
  topic: string;
  frequency: 'weekly' | 'biweekly' | 'monthly' | 'quarterly' | null;
  timeWindow: {
    type: BookkeepingTimeWindowType;
    startDate?: string | null;
    endDate?: string | null;
  };
  amountPolicy: 'stated' | 'reuse_history' | 'adjust_history' | 'unknown';
  paymentPolicy: 'stated' | 'reuse_history' | 'unknown';
  statedAmount?: number | null;
  needsHistory: boolean;
  clarification?: string | null;
  source: 'heuristic' | 'model';
};

const INCOME_RE =
  /收到|收入|工资|薪水|客户付|客户款|回款|入账|invoice|received|salary|paycheck|got paid|customer paid|sales of/i;
const EXPENSE_RE =
  /花了|付了|买了|支出|房租|车险|咖啡|加油|超市|缴费|spent|paid|bought|coffee|rent|insurance/i;
const BACKFILL_RE = /记漏|漏记|补上|补全|补记|没记|未记|missing|forgot to log|backfill|catch up/i;
const ADJUST_RE = /涨成|涨到|涨了|降了|变成|改为|改成|increase|decrease|raise|lower/i;
const SERIES_HINT_RE =
  /每个月|每月|每周|一年|新一年|记漏|补上|recurring|every month|monthly|for a year/i;

function currentYearRange(today: Date, yearOffset: number): { startDate: string; endDate: string } {
  const year = today.getFullYear() + yearOffset;
  return { startDate: `${year}-01-01`, endDate: `${year}-12-31` };
}

export function parseStatedBackfillAmount(text: string): number | null {
  const raw = text || '';
  const monthly = raw.match(/每(?:个)?月\s*[\$￥]?\s*(\d+(?:\.\d{1,2})?)/);
  if (monthly) return Number(monthly[1]);
  const withCurrency = raw.match(/(\d+(?:\.\d{1,2})?)\s*(?:刀|元|块|加元|CAD|USD)/i);
  if (withCurrency) return Number(withCurrency[1]);
  return null;
}

export function detectBookkeepingSideHeuristic(text: string): BookkeepingSide {
  const raw = text || '';
  const income = INCOME_RE.test(raw);
  const expense = EXPENSE_RE.test(raw);
  if (income && !expense) return 'income';
  if (expense && !income) return 'expense';
  return 'unknown';
}

export function isObviousSingleBookkeeping(text: string): boolean {
  const raw = (text || '').trim();
  if (!raw) return false;
  if (looksLikeSeriesIntent(raw) || SERIES_HINT_RE.test(raw) || BACKFILL_RE.test(raw)) return false;
  if (detectReuseIntent(raw).isReuse || shouldTryHistoryGrounding(raw) || ADJUST_RE.test(raw)) return false;
  return /\d/.test(raw);
}

export function heuristicBookkeepingPlan(
  text: string,
  lockedSide?: 'expense' | 'income' | null,
): BookkeepingIntentPlan | null {
  const raw = (text || '').trim();
  if (!raw) return null;
  const today = new Date();
  const side = lockedSide || detectBookkeepingSideHeuristic(raw);
  const dates = parseSeriesDatesFromText(raw, today);
  const frequency = parseFrequency(null, raw);

  if (isExistingPaymentPatchUtterance(raw)) {
    return {
      side: side === 'unknown' ? 'expense' : side,
      intent: 'patch_existing',
      topic: raw,
      frequency: frequency || null,
      timeWindow: { type: 'none' },
      amountPolicy: 'reuse_history',
      paymentPolicy: 'reuse_history',
      needsHistory: true,
      source: 'heuristic',
    };
  }

  if (BACKFILL_RE.test(raw)) {
    const lastYear = /去年|last\s+year/i.test(raw);
    const explicitRange = Boolean(dates.startDate && dates.endDate);
    const window = explicitRange
      ? { startDate: dates.startDate!, endDate: dates.endDate! }
      : lastYear
        ? currentYearRange(today, -1)
        : currentYearRange(today, 0);
    const statedAmount = parseStatedBackfillAmount(raw);
    return {
      side: side === 'unknown' ? 'expense' : side,
      intent: 'backfill_missing',
      topic: raw,
      frequency: frequency || 'monthly',
      timeWindow: { type: explicitRange ? 'range' : lastYear ? 'last_year' : 'this_year', ...window },
      amountPolicy: statedAmount ? 'stated' : 'reuse_history',
      paymentPolicy: 'reuse_history',
      needsHistory: true,
      source: 'heuristic',
    };
  }

  if ((looksLikeSeriesIntent(raw) || SERIES_HINT_RE.test(raw)) && (dates.startDate && dates.endDate)) {
    return {
      side,
      intent: detectReuseIntent(raw).isReuse || shouldTryHistoryGrounding(raw, { allowSeries: true }) ? 'reuse' : 'series',
      topic: raw,
      frequency: frequency || 'monthly',
      timeWindow: { type: 'range', startDate: dates.startDate, endDate: dates.endDate },
      amountPolicy: ADJUST_RE.test(raw) ? 'adjust_history' : detectReuseIntent(raw).isReuse ? 'reuse_history' : 'stated',
      paymentPolicy: /一样的支付|same payment|same method/i.test(raw) ? 'reuse_history' : 'unknown',
      needsHistory: detectReuseIntent(raw).isReuse || shouldTryHistoryGrounding(raw, { allowSeries: true }) || ADJUST_RE.test(raw),
      source: 'heuristic',
    };
  }

  if (isObviousSingleBookkeeping(raw) && side !== 'unknown') {
    return {
      side,
      intent: 'single',
      topic: raw,
      frequency: null,
      timeWindow: { type: 'none' },
      amountPolicy: 'stated',
      paymentPolicy: 'unknown',
      needsHistory: false,
      source: 'heuristic',
    };
  }

  if (lockedSide && isObviousSingleBookkeeping(raw)) {
    return {
      side: lockedSide,
      intent: 'single',
      topic: raw,
      frequency: null,
      timeWindow: { type: 'none' },
      amountPolicy: 'stated',
      paymentPolicy: 'unknown',
      needsHistory: false,
      source: 'heuristic',
    };
  }

  return null;
}

function coercePlan(raw: Record<string, unknown>, fallbackText: string, lockedSide?: 'expense' | 'income' | null): BookkeepingIntentPlan {
  const sideRaw = String(raw.side || '').toLowerCase();
  let side: BookkeepingSide = lockedSide || (sideRaw === 'income' || sideRaw === 'expense' ? sideRaw : 'unknown');
  if (lockedSide) side = lockedSide;
  const intentRaw = String(raw.intent || '').toLowerCase();
  const intent: BookkeepingIntentKind =
    intentRaw === 'reuse' || intentRaw === 'series' || intentRaw === 'backfill_missing' || intentRaw === 'adjust' || intentRaw === 'patch_existing'
      ? intentRaw
      : 'single';
  const freqRaw = String(raw.frequency || '').toLowerCase();
  const frequency =
    freqRaw === 'weekly' || freqRaw === 'biweekly' || freqRaw === 'monthly' || freqRaw === 'quarterly' ? freqRaw : parseFrequency(null, fallbackText);
  const tw = (raw.timeWindow && typeof raw.timeWindow === 'object' ? raw.timeWindow : {}) as Record<string, unknown>;
  const typeRaw = String(tw.type || raw.timeWindowType || 'none');
  const timeType: BookkeepingTimeWindowType =
    typeRaw === 'this_month' || typeRaw === 'last_month' || typeRaw === 'last_year' || typeRaw === 'this_year' || typeRaw === 'range' || typeRaw === 'from_month_for_year'
      ? typeRaw
      : 'none';
  const dates = parseSeriesDatesFromText(fallbackText);
  return {
    side,
    intent,
    topic: String(raw.topic || fallbackText).trim() || fallbackText,
    frequency,
    timeWindow: {
      type: timeType,
      startDate: typeof tw.startDate === 'string' ? tw.startDate : dates.startDate,
      endDate: typeof tw.endDate === 'string' ? tw.endDate : dates.endDate,
    },
    amountPolicy:
      raw.amountPolicy === 'stated' || raw.amountPolicy === 'reuse_history' || raw.amountPolicy === 'adjust_history'
        ? raw.amountPolicy
        : 'unknown',
    paymentPolicy: raw.paymentPolicy === 'stated' || raw.paymentPolicy === 'reuse_history' ? raw.paymentPolicy : 'unknown',
    statedAmount: typeof raw.statedAmount === 'number' ? raw.statedAmount : parseStatedBackfillAmount(fallbackText),
    needsHistory: Boolean(raw.needsHistory) || intent === 'reuse' || intent === 'backfill_missing' || intent === 'adjust' || intent === 'patch_existing',
    clarification: typeof raw.clarification === 'string' ? raw.clarification : null,
    source: 'model',
  };
}

function validatePlan(plan: BookkeepingIntentPlan, text: string): BookkeepingIntentPlan {
  const next = resolvePlanTimeWindow(plan);
  if (next.statedAmount == null) next.statedAmount = parseStatedBackfillAmount(text);
  if (isExistingPaymentPatchUtterance(text)) {
    next.intent = 'patch_existing';
    if (next.side === 'unknown') next.side = 'expense';
    next.paymentPolicy = 'reuse_history';
    next.amountPolicy = next.amountPolicy === 'stated' ? 'stated' : 'reuse_history';
    next.needsHistory = true;
    const explicit = parseSeriesDatesFromText(text);
    if (explicit.startDate && explicit.endDate) {
      next.timeWindow = { type: 'range', startDate: explicit.startDate, endDate: explicit.endDate };
    }
  }
  if (next.intent === 'backfill_missing' || next.intent === 'reuse' || next.intent === 'adjust' || next.intent === 'patch_existing') {
    next.needsHistory = true;
  }
  if (next.amountPolicy === 'stated' && next.statedAmount == null) {
    next.amountPolicy = next.needsHistory ? 'reuse_history' : 'unknown';
  }
  return next;
}

function intentThinkingConfig() {
  if (process.env.EXPO_PUBLIC_INTENT_THINKING === '1') {
    return { includeThoughts: true, thinkingLevel: 'LOW' as const };
  }
  return undefined;
}

async function callPlannerModel(prompt: string): Promise<Record<string, unknown>> {
  const genAI = new GoogleGenerativeAI(getRecognitionApiKeyPlaceholder());
  const modelsToTry = await resolveModelsToTryOrder({ promptTextLength: prompt.length });
  let lastError: Error | null = null;
  const thinkingConfig = intentThinkingConfig();
  for (const modelName of modelsToTry) {
    try {
      const model = genAI.getGenerativeModel({
        model: modelName,
        ...(thinkingConfig ? { thinkingConfig } : {}),
      });
      const result = await model.generateContent(prompt);
      const textResponse = (await result.response).text();
      const jsonMatch = textResponse.match(/\{[\s\S]*\}/);
      if (!jsonMatch) throw new Error('No JSON in bookkeeping plan');
      return JSON.parse(jsonMatch[0]) as Record<string, unknown>;
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
    }
  }
  throw lastError || new Error('Bookkeeping planner failed');
}

export async function planBookkeepingIntent(
  text: string,
  opts?: { lockedSide?: 'expense' | 'income' | null; priorUtterance?: string | null },
): Promise<BookkeepingIntentPlan> {
  const raw = (text || '').trim();
  const today = getLocalDateString();
  const locked = opts?.lockedSide ? `The user is already in the ${opts.lockedSide} module. side MUST be "${opts.lockedSide}".` : 'Decide whether this is money out (expense) or money in (income).';
  const prior = opts?.priorUtterance ? `Previous utterance awaiting clarification:\n"""${opts.priorUtterance.replace(/"/g, '\\"')}"""\n` : '';
  const prompt = `Plan a bookkeeping utterance. Return ONLY JSON, no markdown.
Today is ${today}.
${locked}
${prior}
intent:
- single: one purchase/income
- reuse: copy a prior bill (same amount/payment)
- series: create a bounded recurring series
- backfill_missing: fill months that were missed, using history
- adjust: reuse history then change amount (涨成了 / increase to)
- patch_existing: records are ALREADY logged, and the user wants a missing field filled in place. Example: "之前记录的新一年的车辆保险，没有记录支付账户，仍然是一样的，需要补充上". This is NOT reuse, NOT series, and NOT backfill_missing. Do not create rows. Do not pick one month. paymentPolicy="reuse_history" when the account should stay the same as before.

Do NOT invent amounts. Do NOT list each occurrence.
"补上支付账户" on records that already exist is patch_existing. "记漏的月份补上" is backfill_missing.
If the user names an explicit month range, put those exact dates in timeWindow.
If the user states a monthly amount such as 每个月280, set amountPolicy="stated" and statedAmount=280.

JSON:
{
  "side": "expense"|"income"|"unknown",
  "intent": "single"|"reuse"|"series"|"backfill_missing"|"adjust"|"patch_existing",
  "topic": "short topic such as 车险 or 房租",
  "frequency": "weekly"|"biweekly"|"monthly"|"quarterly"|null,
  "timeWindow": {"type":"none"|"this_month"|"last_month"|"last_year"|"this_year"|"range"|"from_month_for_year","startDate":"YYYY-MM-DD"|null,"endDate":"YYYY-MM-DD"|null},
  "amountPolicy": "stated"|"reuse_history"|"adjust_history"|"unknown",
  "statedAmount": number|null,
  "paymentPolicy": "stated"|"reuse_history"|"unknown",
  "needsHistory": true|false,
  "clarification": string|null
}

User text:
"""${raw.replace(/"/g, '\\"')}"""`;

  try {
    const parsed = await callPlannerModel(prompt);
    return validatePlan(coercePlan(parsed, raw, opts?.lockedSide), raw);
  } catch {
    const heuristic = heuristicBookkeepingPlan(raw, opts?.lockedSide);
    return validatePlan(
      heuristic || {
        side: opts?.lockedSide || 'unknown',
        intent: 'single',
        topic: raw,
        frequency: parseFrequency(null, raw),
        timeWindow: { type: 'none' },
        amountPolicy: 'unknown',
        paymentPolicy: 'unknown',
        needsHistory: false,
        source: 'heuristic',
      },
      raw,
    );
  }
}

export function resolvePlanTimeWindow(plan: BookkeepingIntentPlan, today: Date = new Date()): BookkeepingIntentPlan {
  const next = { ...plan, timeWindow: { ...plan.timeWindow } };
  if (next.timeWindow.startDate && next.timeWindow.endDate) return next;
  if (next.timeWindow.type === 'last_year') {
    const year = today.getFullYear() - 1;
    next.timeWindow.startDate = `${year}-01-01`;
    next.timeWindow.endDate = `${year}-12-31`;
  } else if (next.timeWindow.type === 'this_year') {
    const year = today.getFullYear();
    next.timeWindow.startDate = `${year}-01-01`;
    next.timeWindow.endDate = `${year}-12-31`;
  }
  return next;
}

export function planToSeriesDraft(plan: BookkeepingIntentPlan, text: string): RecurringSeriesDraft {
  const resolved = resolvePlanTimeWindow(plan);
  return {
    frequency: resolved.frequency,
    startDate: resolved.timeWindow.startDate || null,
    endDate: resolved.timeWindow.endDate || null,
    count: null,
    tense: 'future',
    inputLanguage: /[\u4e00-\u9fff]/.test(text) ? 'zh' : 'en',
  };
}

export function unknownSideQuestion(languageHint: string): string {
  const zh = /[\u4e00-\u9fff]/.test(languageHint || '');
  return zh ? '这是一笔收入还是支出？' : 'Is this income or an expense?';
}

export function parseSideReply(text: string): BookkeepingSide {
  const raw = (text || '').trim();
  if (/收入|进账|income|invoice/i.test(raw) && !/支出|expense/i.test(raw)) return 'income';
  if (/支出|费用|expense|receipt/i.test(raw) && !/收入|income/i.test(raw)) return 'expense';
  return 'unknown';
}

export async function classifyBookkeepingImageSide(imageHint: string): Promise<BookkeepingSide> {
  return detectBookkeepingSideHeuristic(imageHint);
}

export async function classifyBookkeepingImageFromUri(imageUri: string, hint?: string): Promise<BookkeepingSide> {
  const hinted = detectBookkeepingSideHeuristic(hint || '');
  if (hinted !== 'unknown') return hinted;
  try {
    const base64 = await FileSystem.readAsStringAsync(imageUri, { encoding: FileSystem.EncodingType.Base64 });
    const prompt = `Classify this bookkeeping image. Return ONLY JSON: {"side":"expense"|"income"|"unknown"}.
expense = receipt, bill, purchase, payment out.
income = invoice, remittance, money received.
If unsure, side="unknown".`;
    const genAI = new GoogleGenerativeAI(getRecognitionApiKeyPlaceholder());
    const modelsToTry = await resolveModelsToTryOrder({ promptTextLength: prompt.length, inlineBase64Length: base64.length, mimeType: 'image/jpeg' });
    for (const modelName of modelsToTry) {
      try {
        const model = genAI.getGenerativeModel({ model: modelName });
        const result = await model.generateContent([
          prompt,
          { inlineData: { data: base64, mimeType: 'image/jpeg' } },
        ]);
        const textResponse = (await result.response).text();
        const jsonMatch = textResponse.match(/\{[\s\S]*\}/);
        if (!jsonMatch) continue;
        const parsed = JSON.parse(jsonMatch[0]) as { side?: string };
        if (parsed.side === 'income' || parsed.side === 'expense') return parsed.side;
      } catch {
        /* try next model */
      }
    }
  } catch {
    /* fall through */
  }
  return 'unknown';
}
