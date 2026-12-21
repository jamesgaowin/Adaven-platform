/**
 * Text/voice recognition for bounded recurring expense/income series.
 * Image, document, and reprocess paths keep the existing single-voucher APIs.
 */

import { GoogleGenerativeAI } from './gemini-server-sdk';
import { getCategories } from './categories';
import { getAttributions } from './attributions';
import {
  DEFAULT_EXPENSE_CATEGORIES,
  DEFAULT_EXPENSE_ATTRIBUTIONS,
  DEFAULT_INCOME_CATEGORIES,
  DEFAULT_INCOME_ATTRIBUTIONS,
} from './category-attribution-presets';
import { getAccountsForOptions } from './accounts';
import { getEntityOptions } from './entity-list';
import { getCurrenciesByUsage } from './database';
import { getLocalDateString } from './date-utils';
import { resolveModelsToTryOrder } from './ai-model-helper';
import { getRecognitionApiKeyPlaceholder } from './ai-provider';
import {
  recognizeReceiptFromText,
  recognizeVoucherFromText,
  transcribeAudioUtterance,
} from './gemini';
import type { GeminiReceiptResult, GeminiVoucherResult } from '@/types';
import {
  assessSeriesCompleteness,
  buildClarificationQuestion,
  combineOriginalAndReply,
  detectInputLanguage,
  draftFromModelAndText,
  expandCompleteSeries,
  looksLikeSeriesIntent,
  mergeSeriesDraft,
  tooManySeriesMessage,
  type RecurringSeriesDraft,
  type SeriesLanguage,
  type SeriesMissingField,
} from './recurring-voucher-series';

export type RecurringLogKind = 'receipt' | 'invoice';

export type RecurringLogRecognition =
  | { kind: 'single_expense'; result: GeminiReceiptResult }
  | { kind: 'single_income'; result: GeminiVoucherResult }
  | { kind: 'series_expense'; results: GeminiReceiptResult[]; dates: string[]; language: SeriesLanguage }
  | { kind: 'series_income'; results: GeminiVoucherResult[]; dates: string[]; language: SeriesLanguage }
  | {
      kind: 'incomplete';
      missing: SeriesMissingField[];
      question: string;
      language: SeriesLanguage;
      draft: RecurringSeriesDraft;
      combinedText: string;
    }
  | { kind: 'too_many'; message: string; language: SeriesLanguage; count?: number };

function geminiDevLog(...args: unknown[]) {
  if (typeof __DEV__ !== 'undefined' && __DEV__) console.log(...args);
}

async function loadLists(kind: RecurringLogKind) {
  const scope = kind === 'receipt' ? 'expense' : 'income';
  let categoryNames: string[] = [];
  try {
    categoryNames = (await getCategories(scope)).map((c) => c.name);
  } catch {
    categoryNames = kind === 'receipt' ? [...DEFAULT_EXPENSE_CATEGORIES] : [...DEFAULT_INCOME_CATEGORIES];
  }
  if (categoryNames.length === 0) {
    categoryNames = kind === 'receipt' ? [...DEFAULT_EXPENSE_CATEGORIES] : [...DEFAULT_INCOME_CATEGORIES];
  }
  let attributionNames: string[] = [];
  try {
    attributionNames = (await getAttributions(scope)).map((a) => a.name);
  } catch {
    attributionNames = kind === 'receipt' ? [...DEFAULT_EXPENSE_ATTRIBUTIONS] : [...DEFAULT_INCOME_ATTRIBUTIONS];
  }
  let paymentAccountNames: string[] = [];
  try {
    paymentAccountNames = (await getAccountsForOptions()).map((a) => a.name);
  } catch {
    /* optional */
  }
  let currencies: string[] = [];
  try {
    currencies = await getCurrenciesByUsage();
  } catch {
    /* optional */
  }
  let entityNames: string[] = [];
  try {
    entityNames = (await getEntityOptions()).map((e) => e.name);
  } catch {
    /* optional */
  }
  return {
    categoryNames,
    attributionNames,
    paymentAccountNames,
    currencies,
    entityNames,
    defaultCurrency: currencies[0] || 'USD',
    defaultAttribution: kind === 'receipt' ? 'Personal' : attributionNames[0] || 'Employer',
  };
}

function buildSeriesPrompt(opts: {
  kind: RecurringLogKind;
  text: string;
  today: string;
  lists: Awaited<ReturnType<typeof loadLists>>;
}): string {
  const { kind, text, today, lists } = opts;
  const partyKey = kind === 'receipt' ? 'supplierName' : 'customerName';
  const partyLabel = kind === 'receipt' ? 'Payee / merchant' : 'Payer / customer';
  return `Extract a bookkeeping utterance. Return ONLY valid JSON, no markdown.

Today is ${today}.
This may be ONE expense/income, OR a bounded recurring series.

A series is complete only when you can determine:
- frequency: weekly | biweekly | monthly | quarterly
AND either:
- count (number of payments), OR
- startDate AND endDate (YYYY-MM-DD)

Tense for count-only series (no explicit range):
- past / already paid (交了, 付了, paid): tense="past" (today is the LAST entry)
- future / will pay (要交, 将付, will pay): tense="future" (today is the FIRST entry)
- otherwise tense="unknown"

Do NOT invent dates for each occurrence. Do NOT list N copies. Leave unknown fields null.

If the user is logging a normal single purchase/income, set mode="single" and fill the voucher fields, including date.

JSON shape:
{
  "mode": "single" | "series",
  "frequency": "weekly"|"biweekly"|"monthly"|"quarterly"|null,
  "count": number|null,
  "startDate": "YYYY-MM-DD"|null,
  "endDate": "YYYY-MM-DD"|null,
  "dayOfMonth": number|null,
  "weekday": number|null,
  "tense": "past"|"future"|"unknown",
  "inputLanguage": "zh"|"en",
  "${partyKey}": "string",
  "date": "YYYY-MM-DD"|null,
  "totalAmount": number,
  "currency": "CAD",
  "tax": number,
  "paymentAccountName": string|null,
  "paymentCardLastFour": string|null,
  "items": [{"name":"","categoryName":"","attributionName":"","price":0}],
  "confidence": 0-1
}

${partyLabel} lists: [${lists.entityNames.join(', ') || 'None'}]
Categories: [${lists.categoryNames.join(', ')}]
Attributions: [${lists.attributionNames.join(', ')}], default "${lists.defaultAttribution}"
Accounts: [${lists.paymentAccountNames.join(', ') || 'None'}]
Currencies: [${lists.currencies.join(', ') || 'USD, CAD, CNY'}], default ${lists.defaultCurrency}

User text:
"${text.replace(/"/g, '\\"')}"`;
}

async function callSeriesModel(prompt: string): Promise<Record<string, unknown>> {
  const genAI = new GoogleGenerativeAI(getRecognitionApiKeyPlaceholder());
  const modelsToTry = await resolveModelsToTryOrder({ promptTextLength: prompt.length });
  let lastError: Error | null = null;
  for (const modelName of modelsToTry) {
    try {
      const model = genAI.getGenerativeModel({ model: modelName });
      const result = await model.generateContent(prompt);
      const textResponse = (await result.response).text();
      geminiDevLog('[recurring-series] model response', textResponse);
      const jsonMatch = textResponse.match(/\{[\s\S]*\}/);
      if (!jsonMatch) throw new Error('No JSON found in series response');
      return JSON.parse(jsonMatch[0]) as Record<string, unknown>;
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
    }
  }
  throw lastError || new Error('All models failed');
}

function asItems(
  parsed: Record<string, unknown>,
  fallbackName: string,
  fallbackCategory: string,
  fallbackAttribution: string,
  totalAmount: number,
): GeminiReceiptResult['items'] {
  const raw = Array.isArray(parsed.items) ? parsed.items : [];
  const items = raw
    .map((item: any) => ({
      name: String(item?.name || fallbackName),
      categoryName: String(item?.categoryName || fallbackCategory),
      attributionName: String(item?.attributionName || fallbackAttribution),
      price: Number(item?.price ?? totalAmount) || 0,
    }))
    .filter((item) => item.name);
  if (items.length === 0) {
    items.push({
      name: fallbackName,
      categoryName: fallbackCategory,
      attributionName: fallbackAttribution,
      price: totalAmount,
    });
  }
  return items;
}

function templateExpense(parsed: Record<string, unknown>, date: string, lists: Awaited<ReturnType<typeof loadLists>>): GeminiReceiptResult {
  const totalAmount = Number(parsed.totalAmount) || 0;
  const firstItem = Array.isArray(parsed.items) ? (parsed.items[0] as { name?: string } | undefined) : undefined;
  const supplierName = String(parsed.supplierName || parsed.customerName || firstItem?.name || 'Unknown');
  return {
    supplierName,
    date,
    totalAmount,
    currency: String(parsed.currency || lists.defaultCurrency),
    tax: Number(parsed.tax) || 0,
    paymentAccountName: parsed.paymentAccountName ? String(parsed.paymentAccountName) : undefined,
    paymentCardLastFour: parsed.paymentCardLastFour ? String(parsed.paymentCardLastFour) : undefined,
    items: asItems(parsed, supplierName, lists.categoryNames[0] || 'Other', lists.defaultAttribution, totalAmount),
    confidence: typeof parsed.confidence === 'number' ? parsed.confidence : 0.8,
  };
}

function templateIncome(parsed: Record<string, unknown>, date: string, lists: Awaited<ReturnType<typeof loadLists>>): GeminiVoucherResult {
  const expense = templateExpense(parsed, date, lists);
  return {
    ...expense,
    customerName: String(parsed.customerName || parsed.supplierName || 'Customer'),
  };
}

async function recognizeSingle(kind: RecurringLogKind, text: string): Promise<RecurringLogRecognition> {
  if (kind === 'receipt') {
    return { kind: 'single_expense', result: await recognizeReceiptFromText(text) };
  }
  return { kind: 'single_income', result: await recognizeVoucherFromText(text, 'invoice') };
}

export async function recognizeRecurringLogFromText(
  text: string,
  kind: RecurringLogKind,
  priorDraft?: RecurringSeriesDraft | null,
): Promise<RecurringLogRecognition> {
  const combined = (text || '').trim();
  if (!combined) return recognizeSingle(kind, combined);

  const seriesLikely = looksLikeSeriesIntent(combined) || Boolean(priorDraft);
  if (!seriesLikely) return recognizeSingle(kind, combined);

  const today = getLocalDateString();
  const lists = await loadLists(kind);
  const parsed = await callSeriesModel(buildSeriesPrompt({ kind, text: combined, today, lists }));
  const mode = String(parsed.mode || '').toLowerCase();
  const draft = mergeSeriesDraft(priorDraft || {}, draftFromModelAndText(parsed, combined), combined);
  const language = draft.inputLanguage || detectInputLanguage(combined);

  if (mode === 'single' && !looksLikeSeriesIntent(combined) && !priorDraft) {
    return recognizeSingle(kind, combined);
  }

  const completeness = assessSeriesCompleteness(draft, combined);
  if (completeness.status === 'not_series') {
    return recognizeSingle(kind, combined);
  }
  if (completeness.status === 'incomplete') {
    return {
      kind: 'incomplete',
      missing: completeness.missing,
      question: buildClarificationQuestion(completeness.missing, language),
      language,
      draft,
      combinedText: combined,
    };
  }

  const expanded = expandCompleteSeries(completeness);
  if (!expanded.ok) {
    if (expanded.reason === 'too_many') {
      return { kind: 'too_many', message: tooManySeriesMessage(language, expanded.count), language, count: expanded.count };
    }
    return recognizeSingle(kind, combined);
  }

  if (kind === 'receipt') {
    return {
      kind: 'series_expense',
      dates: expanded.dates,
      language,
      results: expanded.dates.map((date) => templateExpense(parsed, date, lists)),
    };
  }
  return {
    kind: 'series_income',
    dates: expanded.dates,
    language,
    results: expanded.dates.map((date) => templateIncome(parsed, date, lists)),
  };
}

export async function recognizeRecurringLogFromAudio(
  audioUri: string,
  kind: RecurringLogKind,
  priorDraft?: RecurringSeriesDraft | null,
  priorText?: string | null,
): Promise<RecurringLogRecognition & { transcript: string }> {
  const transcript = (await transcribeAudioUtterance(audioUri)).trim();
  const combined = priorText ? combineOriginalAndReply(priorText, transcript) : transcript;
  if (!combined) {
    const single = await recognizeSingle(kind, '');
    return { ...single, transcript };
  }
  const recognized = await recognizeRecurringLogFromText(combined, kind, priorDraft);
  return { ...recognized, transcript: combined };
}

export function mergeClarificationTurn(original: string, reply: string): string {
  return combineOriginalAndReply(original, reply);
}
