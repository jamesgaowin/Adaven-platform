/**
 * P0/P1: Reuse prior expenses from natural language
 * ("rent, same amount and payment as last month").
 *
 * Intent → retrieve confirmed history (and optional patterns) → clone draft.
 * Amounts/accounts always come from DB, never invented by the model.
 */
import { supabase } from './supabase';
import { getCurrentUser } from './auth';
import { getReceiptById, updateReceipt, saveReceipt } from './database';
import { getLocalDateString } from './date-utils';
import { parseSeriesDatesFromText } from './recurring-voucher-series';
import type { Receipt, ReceiptItem, ReceiptStatus } from './types';

export type ReuseTimeRef =
  | { type: 'previous_month' }
  | { type: 'last' }
  | { type: 'same_month_last_year' };

export type ReuseField =
  | 'totalAmount'
  | 'accountId'
  | 'items'
  | 'category'
  | 'supplier'
  | 'currency'
  | 'tax';

export interface ReuseIntent {
  isReuse: boolean;
  payeeHint: string;
  timeRef: ReuseTimeRef;
  reuseFields: ReuseField[];
  /** Raw leftover text for weak matching */
  raw: string;
}

export interface PriorExpenseCandidate {
  receiptId: string;
  date: string;
  supplierName: string;
  totalAmount: number;
  currency?: string;
  accountId?: string;
  accountName?: string;
  score: number;
  matchReason: string;
  /** Pattern label when matched via expense_patterns */
  patternLabel?: string;
}

/** Patches applied after cloning a prior receipt (amounts computed server-side). */
export type ExpenseGroundingPatch = {
  set?: { date?: string | null; currency?: string | null };
  adjust?: {
    totalAmount?: { op: 'add' | 'subtract' | 'set'; value: number } | null;
  };
  topicLabel?: string | null;
};

export type ReuseAttemptResult =
  | { kind: 'none' }
  | { kind: 'applied'; receipt: Receipt; sourceReceiptId: string; explanation: string; patch?: ExpenseGroundingPatch }
  | {
      kind: 'candidates';
      intent: ReuseIntent;
      candidates: PriorExpenseCandidate[];
      explanation: string;
      patch?: ExpenseGroundingPatch;
    }
  /** History-anchored utterance but no safe base — do NOT invent a $0 draft. */
  | { kind: 'unresolved'; explanation: string };

/** Grounded history match before a draft is saved. Series reuse clones this base onto each date. */
export type ExpenseHistoryResolution =
  | { kind: 'none' }
  | {
      kind: 'base';
      prior: Receipt;
      sourceReceiptId: string;
      intent: ReuseIntent;
      explanation: string;
      patch?: ExpenseGroundingPatch;
    }
  | {
      kind: 'candidates';
      intent: ReuseIntent;
      candidates: PriorExpenseCandidate[];
      explanation: string;
      patch?: ExpenseGroundingPatch;
    }
  | { kind: 'unresolved'; explanation: string };

const DEFAULT_REUSE_FIELDS: ReuseField[] = [
  'totalAmount',
  'accountId',
  'items',
  'category',
  'supplier',
  'currency',
  'tax',
];

/** English + Chinese cues that the user wants to copy a prior expense. */
const REUSE_PHRASE_RE =
  /(?:same\s+as\s+(?:last\s+month|before|previous|上次|上月)|same\s+(?:amount|payment|price|total|method|account|payee|everything|it).{0,48}as\s+(?:last\s+month|last\s+time|before|previous|上次|上月)|(?:跟上月|和上月|同上月|跟上次|和上次|照上次|按上月).{0,12}(?:一样|相同)|(?:一样的|相同的).{0,16}(?:金额|价钱|价格|支付|付款|方式|账户|帐户)|(?:金额|支付方式|付款方式|账户).{0,8}(?:跟上月|和上月|跟上次|一样)|as\s+usual|像以前一样|照旧|老样子|复用上[次月])/i;

const PREV_MONTH_RE = /last\s+month|previous\s+month|上月|上个月|上一個月|上一个月/i;
const LAST_YEAR_SAME_MONTH_RE = /last\s+year|去年同月|上年同月/i;
const LAST_ONE_RE = /last\s+time|previous(?:\s+one)?|上次|上一次|最近一[次笔]/i;

function normalizeHint(s: string): string {
  return s
    .toLowerCase()
    .replace(/[，,。.!！？?、]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripReusePhrases(text: string): string {
  // Keep topic words (房租 / rent / netflix…) — only strip reuse/time/field chatter.
  return text
    .replace(REUSE_PHRASE_RE, ' ')
    .replace(PREV_MONTH_RE, ' ')
    .replace(LAST_YEAR_SAME_MONTH_RE, ' ')
    .replace(LAST_ONE_RE, ' ')
    .replace(
      /\b(amount|payment(?:\s+method)?|account|pay(?:ee)?|金额|支付方式|付款方式|支付|付款|账户|帐户|方式)\b/gi,
      ' '
    )
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Heuristic intent parser (no LLM). Returns isReuse=false when cues are absent.
 */
export function detectReuseIntent(text: string): ReuseIntent {
  const raw = (text || '').trim();
  if (!raw) {
    return {
      isReuse: false,
      payeeHint: '',
      timeRef: { type: 'last' },
      reuseFields: [...DEFAULT_REUSE_FIELDS],
      raw: '',
    };
  }

  const isReuse = REUSE_PHRASE_RE.test(raw);
  let timeRef: ReuseTimeRef = { type: 'last' };
  if (LAST_YEAR_SAME_MONTH_RE.test(raw)) timeRef = { type: 'same_month_last_year' };
  else if (PREV_MONTH_RE.test(raw) || /跟上月|和上月|同上月|按上月/.test(raw)) {
    timeRef = { type: 'previous_month' };
  } else if (LAST_ONE_RE.test(raw)) {
    timeRef = { type: 'last' };
  } else if (isReuse) {
    // "same as usual" / 照旧 → prefer previous calendar month for recurring bills
    timeRef = { type: 'previous_month' };
  }

  const reuseFields = [...DEFAULT_REUSE_FIELDS];
  if (/金额|amount|价钱|价格/i.test(raw) && !/支付|付款|账户|account|payment/i.test(raw)) {
    // keep all; phrase often implies both
  }

  const payeeHint = stripReusePhrases(raw);

  return {
    isReuse,
    payeeHint,
    timeRef,
    reuseFields,
    raw,
  };
}

function monthBounds(year: number, monthIndex0: number): { start: string; end: string } {
  const start = new Date(year, monthIndex0, 1);
  const end = new Date(year, monthIndex0 + 1, 0);
  return { start: getLocalDateString(start), end: getLocalDateString(end) };
}

function resolveTimeWindow(timeRef: ReuseTimeRef): { start?: string; end?: string; label: string } {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth();
  if (timeRef.type === 'previous_month') {
    const prev = m === 0 ? { y: y - 1, m: 11 } : { y, m: m - 1 };
    const { start, end } = monthBounds(prev.y, prev.m);
    return { start, end, label: `${prev.y}-${String(prev.m + 1).padStart(2, '0')}` };
  }
  if (timeRef.type === 'same_month_last_year') {
    const { start, end } = monthBounds(y - 1, m);
    return { start, end, label: `${y - 1}-${String(m + 1).padStart(2, '0')}` };
  }
  return { label: 'most recent' };
}

function scoreTextMatch(haystack: string, needle: string): number {
  const h = normalizeHint(haystack);
  const n = normalizeHint(needle);
  if (!n || !h) return 0;
  if (h === n) return 1;
  if (h.includes(n) || n.includes(h)) return 0.85;
  // token overlap (also keep CJK bigrams without spaces)
  const ht = new Set(h.split(' ').filter((t) => t.length > 1));
  const nt = n.split(' ').filter((t) => t.length > 1);
  if (nt.length === 0) {
    // e.g. needle "房租" with no spaces — substring already handled above
    return 0;
  }
  let hit = 0;
  for (const t of nt) if (ht.has(t) || h.includes(t)) hit += 1;
  return hit / nt.length;
}

/** Topic synonyms so "房租" matches item "Rent" / "10月房租". */
const TOPIC_SYNONYM_GROUPS: string[][] = [
  ['房租', '租金', 'rent', 'rental', "first month's rent", 'housing'],
  ['网费', '宽带', 'internet', 'wifi', 'broadband'],
  ['水电', '水费', '电费', 'utilities', 'utility'],
  ['物业', '管理费', 'condo fee', 'strata', 'hoa'],
  ['车险', '汽车保险', '车辆保险', 'car insurance', 'auto insurance', 'vehicle insurance'],
  ['保险', 'insurance'],
  ['话费', '手机费', 'phone', 'mobile'],
];

const RECURRING_TOPIC_RE =
  /房租|租金|rent|网费|宽带|internet|水电|水费|电费|物业|车险|汽车保险|车辆保险|保险|insurance|话费|手机费|condo|strata|hoa|utilities|car\s+insurance|auto\s+insurance/i;

function topicGroupsInText(text: string): number[] {
  const raw = normalizeHint(text);
  if (!raw) return [];
  const hits: number[] = [];
  TOPIC_SYNONYM_GROUPS.forEach((group, index) => {
    if (group.some((g) => raw.includes(normalizeHint(g)))) hits.push(index);
  });
  // "车险" is more specific than generic "保险".
  if (hits.includes(4) && hits.includes(5)) return hits.filter((i) => i !== 5);
  return hits;
}

function candidateTopicBlob(c: { supplierName?: string; matchReason?: string; patternLabel?: string }): string {
  return [c.supplierName, c.matchReason, c.patternLabel].filter(Boolean).join(' ');
}

export function candidateMatchesUtteranceTopic(utterance: string, candidateBlob: string): boolean {
  const wanted = topicGroupsInText(utterance);
  if (wanted.length === 0) return true;
  const got = topicGroupsInText(candidateBlob);
  const insuranceLike = (groups: number[]) => groups.includes(4) || groups.includes(5);
  if (got.length === 0) {
    const hints = wanted.flatMap((i) => TOPIC_SYNONYM_GROUPS[i].map((g) => normalizeHint(g)));
    if (wanted.includes(4)) hints.push('insurance', '保险');
    return hints.some((h) => normalizeHint(candidateBlob).includes(h));
  }
  if (insuranceLike(wanted) && insuranceLike(got)) return true;
  return wanted.some((i) => got.includes(i));
}

function inferAmountPatchFromUtterance(text: string): ExpenseGroundingPatch['adjust'] | null {
  const raw = text || '';
  const absolute =
    raw.match(/(?:涨成了?|涨到|变成|改为|改成|调整为|increase(?:d)?\s+to|now)\s*[\$￥]?\s*(\d+(?:\.\d{1,2})?)/i) ||
    raw.match(/(\d+(?:\.\d{1,2})?)\s*(?:刀|元|块|加元|CAD|USD)/i);
  if (absolute) {
    const value = Number(absolute[1]);
    if (Number.isFinite(value) && value > 0) return { totalAmount: { op: 'set', value } };
  }
  const relativeAdd = raw.match(/(?:涨了?|增加|多付|上调|increase(?:d)?\s+by|\+)\s*[\$￥]?\s*(\d+(?:\.\d{1,2})?)/i);
  if (relativeAdd && !/涨成|涨到|变成|改为|改成/.test(raw)) {
    const value = Number(relativeAdd[1]);
    if (Number.isFinite(value) && value > 0) return { totalAmount: { op: 'add', value } };
  }
  return null;
}

function expandTopicHints(hint: string): string[] {
  const base = normalizeHint(hint);
  if (!base) return [];
  const out = new Set<string>([base]);
  for (const group of TOPIC_SYNONYM_GROUPS) {
    const hit = group.some((g) => base.includes(normalizeHint(g)) || normalizeHint(g).includes(base));
    if (hit) {
      for (const g of group) out.add(normalizeHint(g));
    }
  }
  return [...out].filter(Boolean);
}

function bestHintScore(haystack: string, hints: string[]): number {
  let best = 0;
  for (const h of hints) {
    best = Math.max(best, scoreTextMatch(haystack, h));
  }
  return best;
}

type ReceiptItemLite = { name?: string | null; item_alias?: string | null };

type ReceiptRowLite = {
  id: string;
  date: string;
  total_amount: number;
  currency: string | null;
  account_id: string | null;
  entity_id: string | null;
  entities?: { id: string; name: string } | { id: string; name: string }[] | null;
  accounts?: { id: string; name: string } | { id: string; name: string }[] | null;
  receipt_items?: ReceiptItemLite[] | null;
};

function entityName(row: ReceiptRowLite): string {
  const e = row.entities;
  if (!e) return '';
  return (Array.isArray(e) ? e[0]?.name : e.name) || '';
}

function accountName(row: ReceiptRowLite): string {
  const a = row.accounts;
  if (!a) return '';
  return (Array.isArray(a) ? a[0]?.name : a.name) || '';
}

function itemNamesBlob(row: ReceiptRowLite): string {
  const items = row.receipt_items;
  if (!items?.length) return '';
  return items
    .map((it) => [it.name, it.item_alias].filter(Boolean).join(' '))
    .filter(Boolean)
    .join(' | ');
}

async function loadPatterns(spaceId: string, hint: string): Promise<PriorExpenseCandidate[]> {
  try {
    const hints = expandTopicHints(hint);
    const { data, error } = await supabase
      .from('expense_patterns')
      .select(
        'id, label, label_aliases, entity_id, account_id, typical_amount, currency, last_receipt_id, use_count'
      )
      .eq('space_id', spaceId)
      .order('use_count', { ascending: false })
      .limit(20);
    if (error || !data?.length) return [];

    const out: PriorExpenseCandidate[] = [];
    for (const p of data) {
      const aliases = Array.isArray(p.label_aliases) ? p.label_aliases : [];
      const blob = [p.label, ...aliases].filter(Boolean).join(' ');
      const score = Math.max(bestHintScore(blob, hints), bestHintScore(p.label || '', hints));
      if (hint && score < 0.45) continue;
      if (!p.last_receipt_id) continue;
      out.push({
        receiptId: p.last_receipt_id,
        date: '',
        supplierName: p.label || '',
        totalAmount: Number(p.typical_amount) || 0,
        currency: p.currency || undefined,
        accountId: p.account_id || undefined,
        score: score + Math.min(0.15, (Number(p.use_count) || 0) * 0.01),
        matchReason: `Saved pattern “${p.label}”`,
        patternLabel: p.label || undefined,
      });
    }
    return out;
  } catch {
    // Table may not exist yet on older DBs — patterns are optional.
    return [];
  }
}

/**
 * Find confirmed prior expenses for this space matching hint + time window.
 */
export async function findPriorExpenses(
  intent: ReuseIntent,
  options?: { limit?: number; spaceId?: string }
): Promise<PriorExpenseCandidate[]> {
  const user = await getCurrentUser(true);
  const spaceId = options?.spaceId || user?.currentSpaceId || user?.spaceId || '';
  if (!spaceId) return [];

  const limit = options?.limit ?? 5;
  const window = resolveTimeWindow(intent.timeRef);
  const hint = intent.payeeHint || intent.raw;
  const hints = expandTopicHints(hint);

  const patternHits = hint ? await loadPatterns(spaceId, hint) : [];

  let query = supabase
    .from('receipts')
    .select(
      `
      id, date, total_amount, currency, account_id, entity_id, status,
      entities (id, name),
      accounts (id, name),
      receipt_items (name, item_alias)
    `
    )
    .eq('space_id', spaceId)
    .eq('status', 'confirmed')
    .order('date', { ascending: false })
    .limit(80);

  if (window.start) query = query.gte('date', window.start);
  if (window.end) query = query.lte('date', window.end);

  const { data, error } = await query;
  if (error) {
    console.warn('[expense-history-reuse] findPriorExpenses query failed:', error.message);
    return patternHits.slice(0, limit);
  }

  const rows = (data || []) as ReceiptRowLite[];
  const scored: PriorExpenseCandidate[] = [];

  for (const row of rows) {
    const payee = entityName(row);
    const itemsBlob = itemNamesBlob(row);
    let score = 0;
    let reason = `Confirmed expense on ${row.date}`;
    if (hint) {
      const payeeScore = bestHintScore(payee, hints);
      const itemScore = bestHintScore(itemsBlob, hints);
      score = Math.max(payeeScore, itemScore);
      if (itemScore >= 0.45 && itemScore >= payeeScore) {
        reason = `Matched line item “${itemsBlob.split(' | ')[0]}” (${window.label})`;
      } else if (payeeScore >= 0.45) {
        reason = `Matched payee “${payee}” (${window.label})`;
      } else {
        // No topic match — drop when user gave a hint (e.g. 房租 vs unrelated payee).
        continue;
      }
    } else {
      score = 0.35;
      reason = `Most recent confirmed expense (${window.label})`;
    }

    // Prefer rows inside explicit month window (already filtered); bump amount presence
    if (Number(row.total_amount) > 0) score += 0.05;

    if (hint && score < 0.45) continue;

    scored.push({
      receiptId: row.id,
      date: row.date,
      supplierName: payee || itemsBlob.split(' | ')[0] || 'Unknown',
      totalAmount: Number(row.total_amount) || 0,
      currency: row.currency || undefined,
      accountId: row.account_id || undefined,
      accountName: accountName(row) || undefined,
      score,
      matchReason: reason,
    });
  }

  // Merge pattern candidates (enrich date from receipt if needed)
  const byId = new Map<string, PriorExpenseCandidate>();
  for (const c of [...patternHits, ...scored]) {
    const prev = byId.get(c.receiptId);
    if (!prev || c.score > prev.score) byId.set(c.receiptId, c);
  }

  const merged = Array.from(byId.values()).sort((a, b) => b.score - a.score || b.date.localeCompare(a.date));

  // Enrich pattern-only rows missing date/amount from receipt
  for (const c of merged.slice(0, limit)) {
    if (c.date && c.totalAmount) continue;
    const full = await getReceiptById(c.receiptId);
    if (!full) continue;
    c.date = full.date;
    c.totalAmount = full.totalAmount;
    c.currency = full.currency;
    c.accountId = full.accountId;
    c.accountName = full.account?.name;
    c.supplierName = full.supplierName || c.supplierName;
  }

  return merged.slice(0, limit);
}

function cloneItems(items: ReceiptItem[]): ReceiptItem[] {
  return (items || []).map((it) => ({
    name: it.name,
    itemAlias: it.itemAlias,
    categoryId: it.categoryId,
    category: it.category,
    attributionId: it.attributionId ?? null,
    attribution: it.attribution,
    price: it.price,
    isAsset: !!it.isAsset,
    confidence: it.confidence,
  }));
}

function defaultReuseDate(): string {
  return getLocalDateString();
}

function applyAmountAdjust(
  base: number,
  adj?: { op: 'add' | 'subtract' | 'set'; value: number } | null
): number {
  if (!adj || !Number.isFinite(Number(adj.value))) return base;
  const v = Number(adj.value);
  if (adj.op === 'add') return base + v;
  if (adj.op === 'subtract') return Math.max(0, base - v);
  if (adj.op === 'set') return v;
  return base;
}

function rescaleItemsToTotal(items: ReceiptItem[], newTotal: number, tax: number): ReceiptItem[] {
  const cloned = cloneItems(items);
  if (cloned.length === 0) {
    return [{ name: 'Expense', price: Math.max(0, newTotal - (tax || 0)), confidence: 0.9 }];
  }
  const target = Math.max(0, newTotal - (tax || 0));
  if (cloned.length === 1) {
    cloned[0] = { ...cloned[0], price: target };
    return cloned;
  }
  const sum = cloned.reduce((s, it) => s + (Number(it.price) || 0), 0);
  if (sum <= 0) {
    cloned[0] = { ...cloned[0], price: target };
    return cloned;
  }
  const scale = target / sum;
  return cloned.map((it) => ({ ...it, price: Math.round((Number(it.price) || 0) * scale * 100) / 100 }));
}

/**
 * Build a pending draft Receipt from a prior confirmed receipt (no insert yet).
 */
export function buildDraftFromPriorReceipt(
  prior: Receipt,
  opts?: { reuseFields?: ReuseField[]; date?: string; patch?: ExpenseGroundingPatch }
): Omit<Receipt, 'id'> {
  const fields = new Set(opts?.reuseFields?.length ? opts.reuseFields : DEFAULT_REUSE_FIELDS);
  const patch = opts?.patch;
  const date =
    (patch?.set?.date && String(patch.set.date).trim()) ||
    opts?.date ||
    defaultReuseDate();
  const currency =
    (patch?.set?.currency && String(patch.set.currency).trim()) ||
    (fields.has('currency') ? prior.currency : prior.currency);
  const baseAmount = fields.has('totalAmount') ? Number(prior.totalAmount) || 0 : 0;
  const totalAmount = applyAmountAdjust(baseAmount, patch?.adjust?.totalAmount);
  const tax = fields.has('tax') ? prior.tax : 0;
  let items =
    fields.has('items') || fields.has('category') ? cloneItems(prior.items) : [];
  if (fields.has('totalAmount') && totalAmount !== baseAmount) {
    items = rescaleItemsToTotal(items, totalAmount, Number(tax) || 0);
  }

  return {
    spaceId: prior.spaceId,
    supplierName: fields.has('supplier') ? prior.supplierName : 'Unknown',
    storeName: fields.has('supplier') ? prior.storeName : undefined,
    entityId: fields.has('supplier') ? prior.entityId : undefined,
    entity: fields.has('supplier') ? prior.entity : undefined,
    totalAmount,
    currency,
    tax: fields.has('tax') ? prior.tax : 0,
    taxBreakdown: fields.has('tax') ? prior.taxBreakdown : undefined,
    date,
    accountId: fields.has('accountId') ? prior.accountId : undefined,
    account: fields.has('accountId') ? prior.account : undefined,
    status: 'pending' as ReceiptStatus,
    inputType: 'text',
    items,
    confidence: 0.92,
    processedBy: 'history-reuse',
    recognitionNotice: null,
  };
}

/** Apply prior expense onto an existing processing receipt row. */
export async function applyPriorExpenseToReceipt(
  receiptId: string,
  sourceReceiptId: string,
  intent?: ReuseIntent
): Promise<Receipt | null> {
  const prior = await getReceiptById(sourceReceiptId);
  if (!prior) return null;
  const draft = buildDraftFromPriorReceipt(prior, {
    reuseFields: intent?.reuseFields,
  });
  await updateReceipt(receiptId, { ...draft, status: 'pending' }, true);
  return getReceiptById(receiptId);
}

/** Create a new pending receipt cloned from a prior one (optional set/adjust patch). */
export async function createReceiptFromPrior(
  sourceReceiptId: string,
  intent?: ReuseIntent,
  patch?: ExpenseGroundingPatch
): Promise<Receipt | null> {
  const prior = await getReceiptById(sourceReceiptId);
  if (!prior) return null;
  const draft = buildDraftFromPriorReceipt(prior, {
    reuseFields: intent?.reuseFields,
    patch,
  });
  const id = await saveReceipt(draft);
  return getReceiptById(id);
}

/**
 * Fast heuristic history match for recurring series templates.
 * Does not call the model, and does not collapse a series into one cloned expense.
 */
export async function findBestPriorExpenseForUtterance(
  text: string,
  options?: { spaceId?: string },
): Promise<Receipt | null> {
  const raw = (text || '').trim();
  if (!raw) return null;
  const user = await getCurrentUser(true);
  const spaceId = options?.spaceId || user?.currentSpaceId || user?.spaceId || '';
  if (!spaceId) return null;

  const intent = detectReuseIntent(raw);
  const hint = intent.payeeHint || raw;
  const hints = expandTopicHints(hint);
  if (RECURRING_TOPIC_RE.test(raw)) {
    for (const group of TOPIC_SYNONYM_GROUPS) {
      if (group.some((g) => raw.toLowerCase().includes(g.toLowerCase()))) {
        for (const g of group) hints.push(normalizeHint(g));
      }
    }
  }
  const uniqueHints = [...new Set(hints.filter(Boolean))];
  if (uniqueHints.length === 0 && !intent.isReuse && !RECURRING_TOPIC_RE.test(raw)) return null;

  const start = new Date();
  start.setMonth(start.getMonth() - 8);
  const startStr = getLocalDateString(start);
  const { data, error } = await supabase
    .from('receipts')
    .select(
      `
      id, date, total_amount, currency, account_id, entity_id, status,
      entities (id, name),
      accounts (id, name),
      receipt_items (name, item_alias)
    `,
    )
    .eq('space_id', spaceId)
    .in('status', ['confirmed', 'pending'])
    .gte('date', startStr)
    .order('date', { ascending: false })
    .limit(60);

  if (error) {
    console.warn('[expense-history-reuse] series template query failed:', error.message);
    return null;
  }

  const scored: Array<PriorExpenseCandidate & { status: string }> = [];
  for (const row of (data || []) as Array<ReceiptRowLite & { status?: string }>) {
    if (!(Number(row.total_amount) > 0)) continue;
    const payee = entityName(row);
    const itemsBlob = itemNamesBlob(row);
    const payeeScore = bestHintScore(payee, uniqueHints);
    const itemScore = bestHintScore(itemsBlob, uniqueHints);
    const score = Math.max(payeeScore, itemScore);
    if (score < 0.45) continue;
    scored.push({
      receiptId: row.id,
      date: row.date,
      supplierName: payee || itemsBlob.split(' | ')[0] || 'Unknown',
      totalAmount: Number(row.total_amount) || 0,
      currency: row.currency || undefined,
      accountId: row.account_id || undefined,
      accountName: accountName(row) || undefined,
      score: score + (row.status === 'confirmed' ? 0.08 : 0),
      matchReason: `Matched prior expense on ${row.date}`,
      status: row.status || '',
    });
  }

  scored.sort((a, b) => b.score - a.score || b.date.localeCompare(a.date));
  const top = scored[0];
  if (!top) return null;
  return getReceiptById(top.receiptId);
}

/** Whether the utterance likely needs history grounding (reuse / relative change / recurring topic). */
export function shouldTryHistoryGrounding(text: string, options?: { allowSeries?: boolean }): boolean {
  const t = (text || '').trim();
  if (!t) return false;
  // Single-expense chat must not collapse a series into one cloned receipt.
  // Series recognition may still ground the shared template from history.
  if (
    !options?.allowSeries &&
    /每周|每星期|双周|每两周|每月|每个月|按月|每季|每个季度|共\s*\d+\s*笔|一共\s*\d+|连续\s*\d+\s*(?:个)?月|weekly|bi-?weekly|every\s+month|monthly|quarterly|every\s+quarter|\d+\s+payments/i.test(
      t,
    )
  ) {
    return false;
  }
  if (detectReuseIntent(t).isReuse) return true;
  const topic = RECURRING_TOPIC_RE.test(t);
  const relative =
    /涨|降|少付|多付|增加|减少|上调|下调|increase|decrease|raise|lower|\+\s*\d|-\s*\d/i.test(t);
  const timeAnchor = /上月|上个月|上次|last\s+month|last\s+time|本月|这个月|自动(支付|扣款|付款)|auto.?pay|\d{1,2}\s*月/i.test(
    t
  );
  if (topic && (relative || timeAnchor)) return true;
  if (relative && timeAnchor) return true;
  // Topic alone without a clear absolute "pay X yuan" full ticket → try grounding first
  if (topic && !/\b(买|coffee|starbucks|uber|午餐|晚饭|午饭)\b/i.test(t)) {
    const absoluteOnly =
      /^\s*.{0,12}\d+(\.\d+)?\s*(元|块|CAD|USD|AUD|EUR|\$|加元)/i.test(t) && !relative;
    if (!absoluteOnly) return true;
  }
  return false;
}

async function loadGroundingCandidatePool(
  spaceId: string,
  opts?: { monthsBack?: number; limit?: number }
): Promise<PriorExpenseCandidate[]> {
  const monthsBack = opts?.monthsBack ?? 4;
  const limit = opts?.limit ?? 30;
  const start = new Date();
  start.setMonth(start.getMonth() - monthsBack);
  const startStr = getLocalDateString(start);

  const { data, error } = await supabase
    .from('receipts')
    .select(
      `
      id, date, total_amount, currency, account_id, entity_id, status,
      entities (id, name),
      accounts (id, name),
      receipt_items (name, item_alias)
    `
    )
    .eq('space_id', spaceId)
    .eq('status', 'confirmed')
    .gte('date', startStr)
    .order('date', { ascending: false })
    .limit(limit);

  if (error) {
    console.warn('[expense-history-reuse] grounding pool query failed:', error.message);
    return [];
  }

  return ((data || []) as ReceiptRowLite[]).map((row) => {
    const payee = entityName(row);
    const itemsBlob = itemNamesBlob(row);
    return {
      receiptId: row.id,
      date: row.date,
      supplierName: payee || itemsBlob.split(' | ')[0] || 'Unknown',
      totalAmount: Number(row.total_amount) || 0,
      currency: row.currency || undefined,
      accountId: row.account_id || undefined,
      accountName: accountName(row) || undefined,
      score: 0.5,
      matchReason: itemsBlob ? `items: ${itemsBlob}` : `payee: ${payee || '?'}`,
    };
  });
}

function patchFromModel(decision: {
  set?: ExpenseGroundingPatch['set'];
  adjust?: ExpenseGroundingPatch['adjust'];
  topicLabel?: string | null;
}): ExpenseGroundingPatch {
  return {
    set: decision.set,
    adjust: decision.adjust,
    topicLabel: decision.topicLabel,
  };
}

function explainGroundedApply(
  c: PriorExpenseCandidate,
  patch: ExpenseGroundingPatch,
  finalAmount: number
): string {
  const adj = patch.adjust?.totalAmount;
  let amountNote = formatMoney(finalAmount, c.currency);
  if (adj?.op === 'add') {
    amountNote = `${formatMoney(c.totalAmount, c.currency)} + ${adj.value} → ${amountNote}`;
  } else if (adj?.op === 'subtract') {
    amountNote = `${formatMoney(c.totalAmount, c.currency)} - ${adj.value} → ${amountNote}`;
  }
  const dateNote = patch.set?.date ? ` · date ${patch.set.date}` : '';
  return `Based on ${c.supplierName} (${c.date}): ${amountNote}${dateNote}${c.accountName ? ` · ${c.accountName}` : ''}`;
}

function formatMoney(amount: number, currency?: string): string {
  const cur = currency || '';
  const n = Number.isFinite(amount) ? amount.toFixed(2) : '0.00';
  return cur ? `${cur} ${n}` : n;
}

export function explainCandidate(c: PriorExpenseCandidate): string {
  const pay = c.accountName ? ` · ${c.accountName}` : '';
  return `${c.supplierName} · ${formatMoney(c.totalAmount, c.currency)} · ${c.date}${pay}`;
}

/**
 * End-to-end: grounded selection + optional amount/date patches.
 * - none → caller may use normal Gemini (brand-new expense)
 * - applied → draft cloned from DB id (+ patches)
 * - candidates → UI picker (patches preserved)
 * - unresolved → show message; do NOT invent $0
 */
/** Already-logged bills are missing a field; fill that field, do not clone a new bill. */
export function isExistingPaymentPatchUtterance(text: string): boolean {
  const raw = text || '';
  const mentionsPayment = /支付账户|付款账户|支付方式|付款方式|payment account|payment method/i.test(raw);
  const missingOrFill = /没有记录|没记|未记|缺少|漏了|忘了|补充|补上|补全|fill in|missing/i.test(raw);
  const alreadyLogged = /之前记录|已经记录|已记录|记过|已有的|现有|之前的|recorded|already logged/i.test(raw);
  const sameAsBefore = /一样|相同|照旧|仍是|仍然|same as|still the same/i.test(raw);
  if (!mentionsPayment || !missingOrFill) return false;
  return alreadyLogged || sameAsBefore || /新一年|这组|这些|这几笔|有一笔|补充为|补成/.test(raw);
}

export async function resolveExpenseHistoryReuse(
  text: string,
  options?: { spaceId?: string; allowSeries?: boolean }
): Promise<ExpenseHistoryResolution> {
  const raw = (text || '').trim();
  if (!raw) return { kind: 'none' };
  if (isExistingPaymentPatchUtterance(raw)) return { kind: 'none' };
  if (!shouldTryHistoryGrounding(raw, { allowSeries: options?.allowSeries })) return { kind: 'none' };

  const user = await getCurrentUser(true);
  const spaceId = options?.spaceId || user?.currentSpaceId || user?.spaceId || '';
  if (!spaceId) return { kind: 'none' };

  const intent = detectReuseIntent(raw);
  const pool = await loadGroundingCandidatePool(spaceId, { monthsBack: 4, limit: 30 });

  // Also merge pattern-linked receipts into the pool for alias learning
  const patternHits = intent.payeeHint
    ? await loadPatterns(spaceId, intent.payeeHint)
    : await loadPatterns(spaceId, raw.slice(0, 32));
  const byId = new Map<string, PriorExpenseCandidate>();
  for (const c of [...pool, ...patternHits]) {
    if (!byId.has(c.receiptId)) byId.set(c.receiptId, c);
  }
  let candidates = Array.from(byId.values());

  if (candidates.length === 0) {
    if (intent.isReuse || /涨|降|increase|decrease/i.test(raw)) {
      return {
        kind: 'unresolved',
        explanation:
          'Could not find a prior expense to base this on. Log the full amount once, then reuse next time.',
      };
    }
    return { kind: 'none' };
  }

  // Ensure rows have date/amount/items for the model catalog
  for (const c of candidates) {
    if (c.date && c.totalAmount && c.matchReason?.startsWith('items:')) continue;
    const full = await getReceiptById(c.receiptId);
    if (!full) continue;
    c.date = c.date || full.date;
    c.totalAmount = c.totalAmount || full.totalAmount;
    c.currency = c.currency || full.currency;
    c.accountId = c.accountId || full.accountId;
    c.accountName = c.accountName || full.account?.name;
    c.supplierName = full.supplierName || c.supplierName;
    if (!c.matchReason?.startsWith('items:') && full.items?.length) {
      c.matchReason = `items: ${full.items
        .map((it) => [it.name, it.itemAlias].filter(Boolean).join(' '))
        .join(' | ')}`;
    }
  }

  const topicHints = topicGroupsInText(raw);
  if (topicHints.length > 0) {
    candidates = candidates.filter((c) => candidateMatchesUtteranceTopic(raw, candidateTopicBlob(c)));
    if (candidates.length === 0) {
      // Explicit new total can be recognized without cloning an unrelated bill such as rent.
      if (inferAmountPatchFromUtterance(raw)?.totalAmount?.op === 'set') return { kind: 'none' };
      if (intent.isReuse || /涨|降|increase|decrease/i.test(raw)) {
        return {
          kind: 'unresolved',
          explanation:
            'Could not find a prior expense of the same type to base this on. Log the full amount once, then reuse next time.',
        };
      }
      return { kind: 'none' };
    }
  }

  const { selectGroundedExpenseDecision } = await import('./gemini');
  const modelDecision = await selectGroundedExpenseDecision(
    raw,
    candidates.map((c) => ({
      id: c.receiptId,
      date: c.date,
      payee: c.supplierName,
      items: c.matchReason?.startsWith('items:')
        ? c.matchReason.replace(/^items:\s*/, '')
        : c.matchReason || '',
      amount: c.totalAmount,
      currency: c.currency || '',
      account: c.accountName || '',
    }))
  );

  const patch = patchFromModel(modelDecision);
  const inferredAdjust = inferAmountPatchFromUtterance(raw);
  if (inferredAdjust?.totalAmount) {
    patch.adjust = { ...(patch.adjust || {}), totalAmount: inferredAdjust.totalAmount };
  }
  const allowedIds = new Set(candidates.map((c) => c.receiptId));

  if (modelDecision.decision === 'new') {
    // Relative change without admitting a base → do not invent
    if (patch.adjust?.totalAmount?.op === 'add' || patch.adjust?.totalAmount?.op === 'subtract') {
      return {
        kind: 'unresolved',
        explanation:
          modelDecision.reason ||
          'Need a prior expense to apply that amount change. Pick from history or enter the full total.',
      };
    }
    return { kind: 'none' };
  }

  if (modelDecision.decision === 'ambiguous') {
    const ids = (modelDecision.candidateReceiptIds || []).filter((id) => allowedIds.has(id));
    const picked = (ids.length ? ids : candidates.slice(0, 5).map((c) => c.receiptId))
      .map((id) => candidates.find((c) => c.receiptId === id))
      .filter(Boolean) as PriorExpenseCandidate[];
    if (picked.length === 0) {
      return {
        kind: 'unresolved',
        explanation: 'Several past expenses might match, but none could be loaded.',
      };
    }
    if (picked.length === 1) {
      const prior = await getReceiptById(picked[0].receiptId);
      if (!prior) {
        return { kind: 'unresolved', explanation: 'Failed to build draft from the matched expense.' };
      }
      const priorBlob = `${prior.supplierName} ${(prior.items || []).map((it) => `${it.name} ${it.itemAlias || ''}`).join(' ')}`;
      if (!candidateMatchesUtteranceTopic(raw, priorBlob)) {
        return inferAmountPatchFromUtterance(raw)?.totalAmount?.op === 'set'
          ? { kind: 'none' }
          : { kind: 'unresolved', explanation: 'The matched history is a different expense type. Please name the bill again or enter the full total.' };
      }
      return {
        kind: 'base',
        prior,
        sourceReceiptId: picked[0].receiptId,
        intent,
        explanation: explainGroundedApply(picked[0], patch, applyAmountAdjust(Number(prior.totalAmount) || 0, patch.adjust?.totalAmount)),
        patch,
      };
    }
    return {
      kind: 'candidates',
      intent: intent.isReuse
        ? intent
        : {
            isReuse: true,
            payeeHint: modelDecision.topicLabel || intent.payeeHint || '',
            timeRef: intent.timeRef,
            reuseFields: intent.reuseFields,
            raw,
          },
      candidates: picked,
      explanation:
        modelDecision.reason ||
        'Several past expenses match. Pick one to use as the base.',
      patch,
    };
  }

  // decision === 'reuse'
  const baseId = modelDecision.baseReceiptId || '';
  if (!baseId || !allowedIds.has(baseId)) {
    // Model hallucinated id — fall back to heuristic top match if confident, else unresolved
    const heuristic = await findPriorExpenses(
      intent.isReuse
        ? intent
        : {
            isReuse: true,
            payeeHint: modelDecision.topicLabel || stripReusePhrases(raw) || raw,
            timeRef: { type: 'previous_month' },
            reuseFields: [...DEFAULT_REUSE_FIELDS],
            raw,
          },
      { spaceId, limit: 5 }
    );
    if (heuristic.length === 1 || (heuristic[0] && heuristic[0].score >= 0.85)) {
      const top = heuristic[0];
      const prior = await getReceiptById(top.receiptId);
      const priorBlob = prior
        ? `${prior.supplierName} ${(prior.items || []).map((it) => `${it.name} ${it.itemAlias || ''}`).join(' ')}`
        : '';
      if (prior && candidateMatchesUtteranceTopic(raw, priorBlob)) {
        return {
          kind: 'base',
          prior,
          sourceReceiptId: top.receiptId,
          intent,
          explanation: explainGroundedApply(top, patch, applyAmountAdjust(Number(prior.totalAmount) || 0, patch.adjust?.totalAmount)),
          patch,
        };
      }
    }
    if (heuristic.length > 1) {
      return {
        kind: 'candidates',
        intent,
        candidates: heuristic,
        explanation: 'Pick which past expense this refers to.',
        patch,
      };
    }
    return {
      kind: 'unresolved',
      explanation:
        modelDecision.reason ||
        'Could not safely match this to a prior expense. Please pick from history or enter the full total.',
    };
  }

  const base = candidates.find((c) => c.receiptId === baseId)!;
  const prior = await getReceiptById(baseId);
  if (!prior) {
    return { kind: 'unresolved', explanation: 'Failed to build draft from the matched expense.' };
  }
  const priorBlob = `${prior.supplierName} ${(prior.items || []).map((it) => `${it.name} ${it.itemAlias || ''}`).join(' ')}`;
  if (!candidateMatchesUtteranceTopic(raw, priorBlob)) {
    return inferAmountPatchFromUtterance(raw)?.totalAmount?.op === 'set'
      ? { kind: 'none' }
      : { kind: 'unresolved', explanation: 'The matched history is a different expense type. Please name the bill again or enter the full total.' };
  }
  return {
    kind: 'base',
    prior,
    sourceReceiptId: baseId,
    intent,
    explanation: explainGroundedApply(base, patch, applyAmountAdjust(Number(prior.totalAmount) || 0, patch.adjust?.totalAmount)),
    patch,
  };
}

export async function tryReuseExpenseFromText(
  text: string,
  options?: { spaceId?: string; autoApplyMinScore?: number }
): Promise<ReuseAttemptResult> {
  const resolved = await resolveExpenseHistoryReuse(text, { spaceId: options?.spaceId });
  if (resolved.kind !== 'base') return resolved;
  const receipt = await createReceiptFromPrior(resolved.sourceReceiptId, resolved.intent, resolved.patch);
  if (!receipt) {
    return { kind: 'unresolved', explanation: 'Failed to build draft from the matched expense.' };
  }
  return {
    kind: 'applied',
    receipt,
    sourceReceiptId: resolved.sourceReceiptId,
    explanation: resolved.explanation,
    patch: resolved.patch,
  };
}

/**
 * Upsert a weak-learning pattern after the user confirms a receipt.
 * No-op if expense_patterns table is missing.
 */
export async function learnExpensePatternFromReceipt(
  receipt: Receipt,
  opts?: { labelHint?: string; aliases?: string[] }
): Promise<void> {
  try {
    const spaceId = receipt.spaceId;
    if (!spaceId || !receipt.id) return;
    if (receipt.status !== 'confirmed') return;

    const label =
      (opts?.labelHint || '').trim() ||
      receipt.supplierName?.trim() ||
      receipt.items?.[0]?.name?.trim() ||
      '';
    if (!label || label === 'Unknown' || label === 'Processing...') return;

    const extraAliases = (opts?.aliases || [])
      .map((a) => String(a || '').trim())
      .filter((a) => a && a.toLowerCase() !== label.toLowerCase());

    const { data: existing } = await supabase
      .from('expense_patterns')
      .select('id, use_count, label_aliases')
      .eq('space_id', spaceId)
      .ilike('label', label)
      .maybeSingle();

    const mergedAliases = [
      ...new Set([
        ...(Array.isArray(existing?.label_aliases) ? existing.label_aliases : []),
        ...extraAliases,
      ]),
    ].slice(0, 20);

    const payload = {
      space_id: spaceId,
      label,
      entity_id: receipt.entityId || null,
      account_id: receipt.accountId || null,
      typical_amount: receipt.totalAmount,
      currency: receipt.currency || null,
      category_id: receipt.items?.[0]?.categoryId || null,
      last_receipt_id: receipt.id,
      last_used_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      label_aliases: mergedAliases,
    };

    if (existing?.id) {
      await supabase
        .from('expense_patterns')
        .update({
          ...payload,
          use_count: (Number(existing.use_count) || 0) + 1,
        })
        .eq('id', existing.id);
    } else {
      await supabase.from('expense_patterns').insert({
        ...payload,
        use_count: 1,
      });
    }

    // Second row keyed by how the user said it (e.g. 房租 → same receipt as Thorwin)
    for (const alias of extraAliases) {
      if (!alias) continue;
      const { data: byAlias } = await supabase
        .from('expense_patterns')
        .select('id')
        .eq('space_id', spaceId)
        .ilike('label', alias)
        .maybeSingle();
      if (byAlias?.id) continue;
      await supabase.from('expense_patterns').insert({
        space_id: spaceId,
        label: alias,
        label_aliases: [label],
        entity_id: receipt.entityId || null,
        account_id: receipt.accountId || null,
        typical_amount: receipt.totalAmount,
        currency: receipt.currency || null,
        category_id: receipt.items?.[0]?.categoryId || null,
        last_receipt_id: receipt.id,
        use_count: 1,
        last_used_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
    }
  } catch (e) {
    console.warn('[expense-history-reuse] learn pattern skipped:', e);
  }
}

/** Optional: enrich Gemini text prompt with short history snippets (fallback path). */
export async function buildHistoryContextSnippetForPrompt(spaceId: string, limit = 5): Promise<string> {
  try {
    const { data } = await supabase
      .from('receipts')
      .select(
        `
        date, total_amount, currency, status,
        entities (name),
        accounts (name),
        receipt_items (name, item_alias)
      `
      )
      .eq('space_id', spaceId)
      .eq('status', 'confirmed')
      .order('date', { ascending: false })
      .limit(limit);
    if (!data?.length) return '';
    const lines = data.map((r: any) => {
      const payee = Array.isArray(r.entities) ? r.entities[0]?.name : r.entities?.name;
      const acct = Array.isArray(r.accounts) ? r.accounts[0]?.name : r.accounts?.name;
      const items = Array.isArray(r.receipt_items)
        ? r.receipt_items
            .map((it: any) => it?.name || it?.item_alias)
            .filter(Boolean)
            .slice(0, 3)
            .join(', ')
        : '';
      return `- ${r.date}: ${payee || '?'} [${items || 'no items'}] ${r.currency || ''} ${Number(r.total_amount).toFixed(2)}${acct ? ` via ${acct}` : ''}`;
    });
    return `Recent confirmed expenses (for “same as last month / last time” reuse only; copy numbers exactly, do not invent):\n${lines.join('\n')}`;
  } catch {
    return '';
  }
}

export type ExpenseBackfillResult =
  | { kind: 'ready'; template: Receipt; missingDates: string[]; existingMonths: string[] }
  | { kind: 'none_missing'; existingMonths: string[] }
  | { kind: 'unresolved'; explanation: string };

/** Find same-topic expenses in a window and return months that still need a record. */
export async function planExpenseBackfill(opts: {
  topic: string;
  startDate: string;
  endDate: string;
  spaceId?: string;
}): Promise<ExpenseBackfillResult> {
  const user = await getCurrentUser(true);
  const spaceId = opts.spaceId || user?.currentSpaceId || user?.spaceId || '';
  if (!spaceId) return { kind: 'unresolved', explanation: 'No space selected.' };

  const { data, error } = await supabase
    .from('receipts')
    .select(
      `
      id, date, total_amount, currency, account_id, entity_id, status,
      entities (id, name),
      accounts (id, name),
      receipt_items (name, item_alias)
    `,
    )
    .eq('space_id', spaceId)
    .in('status', ['confirmed', 'pending'])
    .gte('date', opts.startDate)
    .lte('date', opts.endDate)
    .order('date', { ascending: false })
    .limit(80);
  if (error) return { kind: 'unresolved', explanation: error.message };

  const matched = ((data || []) as ReceiptRowLite[]).filter((row) => {
    const blob = `${entityName(row)} ${itemNamesBlob(row)}`;
    return candidateMatchesUtteranceTopic(opts.topic, blob);
  });
  let templateId = matched[0]?.id;
  if (!templateId) {
    const widerStart = new Date(`${opts.startDate}T00:00:00`);
    widerStart.setFullYear(widerStart.getFullYear() - 2);
    const { data: wider } = await supabase
      .from('receipts')
      .select(
        `
        id, date, total_amount, currency, account_id, entity_id, status,
        entities (id, name),
        accounts (id, name),
        receipt_items (name, item_alias)
      `,
      )
      .eq('space_id', spaceId)
      .in('status', ['confirmed', 'pending'])
      .gte('date', getLocalDateString(widerStart))
      .order('date', { ascending: false })
      .limit(80);
    const widerMatched = ((wider || []) as ReceiptRowLite[]).filter((row) => {
      const blob = `${entityName(row)} ${itemNamesBlob(row)}`;
      return candidateMatchesUtteranceTopic(opts.topic, blob);
    });
    templateId = widerMatched[0]?.id;
  }
  if (!templateId) {
    return {
      kind: 'unresolved',
      explanation: 'Could not find a prior expense of the same type to fill the missing months.',
    };
  }

  const existingMonths = [...new Set(matched.map((row) => String(row.date).slice(0, 7)))];
  const missingDates: string[] = [];
  const start = new Date(`${opts.startDate}T00:00:00`);
  const end = new Date(`${opts.endDate}T00:00:00`);
  const cursor = new Date(start.getFullYear(), start.getMonth(), 1);
  while (cursor <= end) {
    const key = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}`;
    if (!existingMonths.includes(key)) {
      const templateDate = matched[0]?.date || `${opts.startDate}`;
      const day = Math.min(Number(String(templateDate).slice(8, 10)) || 1, new Date(cursor.getFullYear(), cursor.getMonth() + 1, 0).getDate());
      missingDates.push(`${key}-${String(day).padStart(2, '0')}`);
    }
    cursor.setMonth(cursor.getMonth() + 1);
  }

  if (missingDates.length === 0) return { kind: 'none_missing', existingMonths };
  const template = await getReceiptById(templateId);
  if (!template) return { kind: 'unresolved', explanation: 'Matched history could not be loaded.' };
  return { kind: 'ready', template, missingDates, existingMonths };
}

export type PaymentAccountPatchResult =
  | { kind: 'updated'; count: number; accountName: string; topic: string; supplierName: string; amount: number; currency: string; date?: string; startDate?: string; endDate?: string; receiptIds: string[] }
  | { kind: 'already'; topic: string; count: number; startDate?: string; endDate?: string; receiptIds: string[] }
  | { kind: 'need_account'; topic: string; count: number; accounts: Array<{ id: string; name: string }>; receiptIds: string[]; startDate?: string; endDate?: string; namedAccount?: string }
  | { kind: 'unresolved'; explanation: string };

const PATCH_RECEIPT_SELECT = `
  id, date, total_amount, currency, account_id, entity_id, status,
  entities (id, name),
  accounts (id, name),
  receipt_items (name, item_alias)
`;

/** Fill the payment account on already logged same-topic expenses. Does not create rows or change amounts. */
export function extractStatedAccountName(text: string): string | null {
  const raw = text || '';
  const matched = raw.match(/(?:补充为|补成|改为|改成|换成|用|使用)\s*([^,，。!！?？\n]{2,40})/i);
  if (!matched) return null;
  const name = matched[1]
    .replace(/(?:的)?(?:这个|那个)?(?:支付|付款)?账户.*$/i, '')
    .replace(/(?:这张|这个)?卡.*$/i, '')
    .trim();
  return name.length >= 2 ? name : null;
}

export async function applyExistingPaymentAccountPatch(opts: {
  topic: string;
  utterance: string;
  accountHint?: string | null;
  startDate?: string | null;
  endDate?: string | null;
  receiptIds?: string[] | null;
}): Promise<PaymentAccountPatchResult> {
  const user = await getCurrentUser(true);
  const spaceId = user?.currentSpaceId || user?.spaceId || '';
  const zh = /[\u4e00-\u9fff]/.test(opts.utterance || '');
  const topic = shortPatchTopic(opts.topic, opts.utterance, zh);
  if (!spaceId) {
    return { kind: 'unresolved', explanation: zh ? '没有选中的空间。' : 'No space selected.' };
  }

  const parsed = parseSeriesDatesFromText(opts.utterance);
  const startDate = opts.startDate || parsed.startDate;
  const endDate = opts.endDate || parsed.endDate;
  const namedAccount = extractStatedAccountName(opts.accountHint || '') || extractStatedAccountName(opts.utterance);
  let query = supabase
    .from('receipts')
    .select(PATCH_RECEIPT_SELECT)
    .eq('space_id', spaceId)
    .in('status', ['confirmed', 'pending']);
  if (opts.receiptIds?.length) {
    query = query.in('id', opts.receiptIds);
  } else {
    query = query
      .gte('date', startDate || getLocalDateString(new Date(new Date().getFullYear() - 1, 0, 1)))
      .lte('date', endDate || getLocalDateString(new Date(new Date().getFullYear(), 11, 31)))
      .order('date', { ascending: false })
      .limit(80);
  }
  const { data, error } = await query;
  if (error) return { kind: 'unresolved', explanation: zh ? '查询已有记录失败。' : error.message };

  const monthDay = mentionedMonthDay(opts.utterance);
  const matched = ((data || []) as ReceiptRowLite[]).filter((row) => {
    if (opts.receiptIds?.length) return true;
    if (!rowMatchesPatchTopic(row, opts)) return false;
    if (!startDate && !endDate && monthDay) {
      const month = Number(String(row.date).slice(5, 7));
      const day = Number(String(row.date).slice(8, 10));
      return month === monthDay.month && day === monthDay.day;
    }
    return true;
  });
  if (matched.length === 0) {
    const range = startDate && endDate ? (zh ? `${startDate} 至 ${endDate} ` : `${startDate} to ${endDate} `) : '';
    return {
      kind: 'unresolved',
      explanation: zh ? `没有找到${range}已记录的${topic}。` : `No existing ${topic} records were found${range ? ` for ${range}` : ''}.`,
    };
  }

  const missing = matched.filter((row) => !row.account_id || !accountName(row));
  const receiptIds = (missing.length ? missing : matched).map((row) => row.id);
  if (missing.length === 0) {
    return { kind: 'already', topic, count: matched.length, startDate: startDate || undefined, endDate: endDate || undefined, receiptIds };
  }

  const cluster = newestMissingCluster(missing);
  const targets = opts.receiptIds?.length || (startDate && endDate) || monthDay ? missing : cluster.length ? cluster : missing;
  const accounts = namedAccount ? await findAccountsByName(spaceId, namedAccount) : [];
  const chosen = accounts.length === 1 ? accounts[0] : null;
  if (!chosen) {
    return {
      kind: 'need_account',
      topic,
      count: targets.length,
      accounts,
      receiptIds: targets.map((row) => row.id),
      startDate: startDate || undefined,
      endDate: endDate || undefined,
      namedAccount: namedAccount || undefined,
    };
  }

  let updated = 0;
  for (const row of targets) {
    const { error: updateError } = await supabase
      .from('receipts')
      .update({ account_id: chosen.id })
      .eq('id', row.id)
      .eq('space_id', spaceId);
    if (!updateError) updated += 1;
  }
  if (updated === 0) {
    return { kind: 'unresolved', explanation: zh ? '支付账户没有写入成功。' : 'The payment account was not saved.' };
  }
  const sample = targets[0];
  return {
    kind: 'updated',
    count: updated,
    accountName: chosen.name,
    topic,
    supplierName: entityName(sample),
    amount: Number(sample.total_amount) || 0,
    currency: sample.currency || '',
    date: sample.date,
    startDate: startDate || undefined,
    endDate: endDate || undefined,
    receiptIds: targets.map((row) => row.id),
  };
}

function mentionedMonthDay(text: string): { month: number; day: number } | null {
  const matched = (text || '').match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/);
  if (!matched) return null;
  const month = Number(matched[1]);
  const day = Number(matched[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { month, day };
}

async function findAccountsByName(spaceId: string, hint: string): Promise<Array<{ id: string; name: string }>> {
  const needle = normalizeHint(hint);
  if (needle.length < 2) return [];
  const { data, error } = await supabase
    .from('accounts')
    .select('id, name')
    .eq('space_id', spaceId)
    .is('merged_into_id', null)
    .limit(100);
  if (error || !data) return [];
  const rows = data as Array<{ id: string; name: string }>;
  const exact = rows.filter((account) => normalizeHint(account.name) === needle);
  if (exact.length) return exact;
  return rows.filter((account) => normalizeHint(account.name).includes(needle));
}

function rowMatchesPatchTopic(row: ReceiptRowLite, opts: { topic: string; utterance: string }): boolean {
  const blob = normalizeHint(`${entityName(row)} ${itemNamesBlob(row)}`);
  const needles = patchTopicNeedles(opts.topic, opts.utterance);
  if (!needles.length) return false;
  return needles.some((needle) => blob.includes(needle));
}

function patchTopicNeedles(topic: string, utterance: string): string[] {
  const stated = extractStatedAccountName(utterance);
  const source = `${topic} ${utterance}`.replace(stated || '', ' ');
  const latin = (source.match(/[a-z][a-z0-9]{2,}/gi) || []).map((word) => word.toLowerCase());
  const cjk = source.match(/[\u4e00-\u9fff]{2,8}/g) || [];
  const stop = /支付|账户|付款|记账|没有|记录|补充|补成|这笔|一个|月|日|google|pay|card|cash/;
  return [...new Set([...latin, ...cjk.map((word) => word.toLowerCase())])]
    .map((word) => normalizeHint(word))
    .filter((word) => word.length >= 2 && !stop.test(word));
}

function shortPatchTopic(topic: string, utterance: string, zh: boolean): string {
  const raw = (topic || '').trim();
  if (raw && raw.length <= 12 && !/之前|补充|支付账户/.test(raw)) return raw;
  if (/车辆保险|车险|car insurance|auto insurance/i.test(`${topic} ${utterance}`)) return zh ? '车辆保险' : 'car insurance';
  return zh ? '这笔支出' : 'this expense';
}

function newestMissingCluster(rows: ReceiptRowLite[]): ReceiptRowLite[] {
  const sorted = [...rows].sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const groups: ReceiptRowLite[][] = [];
  for (const row of sorted) {
    const prev = groups[groups.length - 1];
    const last = prev?.[prev.length - 1];
    if (!last || !sameBillCluster(last, row) || monthsApart(last.date, row.date) > 1) {
      groups.push([row]);
    } else {
      prev.push(row);
    }
  }
  return groups.sort((a, b) => String(b[b.length - 1].date).localeCompare(String(a[a.length - 1].date)))[0] || [];
}

function sameBillCluster(a: ReceiptRowLite, b: ReceiptRowLite): boolean {
  if (entityName(a) && entityName(b) && entityName(a) !== entityName(b)) return false;
  return Math.abs(Number(a.total_amount) - Number(b.total_amount)) < 0.01;
}

function monthsApart(a: string, b: string): number {
  const ay = Number(a.slice(0, 4));
  const am = Number(a.slice(5, 7));
  const by = Number(b.slice(0, 4));
  const bm = Number(b.slice(5, 7));
  return (by - ay) * 12 + (bm - am);
}

function uniqueAccounts(rows: ReceiptRowLite[]): Array<{ id: string; name: string }> {
  const byId = new Map<string, string>();
  for (const row of rows) {
    if (!row.account_id) continue;
    byId.set(row.account_id, accountName(row) || row.account_id);
  }
  return [...byId.entries()].map(([id, name]) => ({ id, name }));
}

function matchAccountHint(accounts: Array<{ id: string; name: string }>, hint: string): { id: string; name: string } | null {
  const raw = normalizeHint(hint);
  if (!raw) return null;
  const hit = accounts.find((account) => {
    const name = normalizeHint(account.name);
    return name.includes(raw) || raw.includes(name) || raw.includes(account.id);
  });
  return hit || null;
}

export function explainPaymentAccountPatch(result: PaymentAccountPatchResult, utterance: string): string {
  const zh = /[\u4e00-\u9fff]/.test(utterance || '');
  if (result.kind === 'updated') {
    const who = result.supplierName || result.topic;
    const when = result.date ? (zh ? `${result.date} 的` : `${result.date} `) : '';
    return zh
      ? `已为${when}${who}补上支付账户 ${result.accountName}。`
      : `Filled ${result.accountName} onto ${when}${who}.`;
  }
  if (result.kind === 'already') {
    return zh
      ? `这 ${result.count} 笔${result.topic}已经有支付账户。`
      : `These ${result.count} ${result.topic} records already have a payment account.`;
  }
  if (result.kind === 'need_account') {
    if (result.namedAccount && result.accounts.length === 0) {
      return zh
        ? `找到 ${result.count} 笔没有支付账户的${result.topic}，但没有名为「${result.namedAccount}」的账户。`
        : `Found ${result.count} ${result.topic} records without a payment account, but no account named "${result.namedAccount}".`;
    }
    if (result.accounts.length > 1) {
      const names = result.accounts.map((account) => account.name).join(zh ? '、' : ', ');
      return zh ? `「${result.namedAccount}」对应多个账户：${names}。要用哪一个？` : `"${result.namedAccount}" matches more than one account: ${names}. Which one?`;
    }
    return zh
      ? `找到 ${result.count} 笔没有支付账户的${result.topic}。要补成哪个账户？`
      : `Found ${result.count} ${result.topic} records without a payment account. Which account should be used?`;
  }
  return result.explanation;
}

/** Lightweight audio → transcript for reuse intent (P1). */
export async function transcribeAudioForReuseIntent(audioUri: string): Promise<string> {
  try {
    const { transcribeAudioUtterance } = await import('./gemini');
    return await transcribeAudioUtterance(audioUri);
  } catch {
    return '';
  }
}
