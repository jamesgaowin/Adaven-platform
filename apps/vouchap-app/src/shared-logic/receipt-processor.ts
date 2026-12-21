// 后台处理小票识别的模块（先落库 processing，再异步识别并 update）
import {
  recognizeReceipt,
  recognizeReceiptFromText,
  recognizeReceiptFromAudio,
  recognizeReceiptFromDocument,
  recognizeUnifiedBookkeepingMedia,
} from './gemini';
import { convertGeminiResultToReceiptResilient, convertGeminiResultToInvoice } from './receipt-helpers';
import { updateReceipt, getReceiptById, saveReceipt, deleteReceipt, insertPendingReceiptSeries } from './database';
import { saveInvoice, getInvoiceById } from './invoices';
import type { Invoice } from './types';
import {
  buildDraftFromPriorReceipt,
  planExpenseBackfill,
  type ExpenseGroundingPatch,
  type ReuseIntent,
} from './expense-history-reuse';
import {
  recognizeRecurringLogFromAudio,
  recognizeRecurringLogFromText,
  type RecurringLogRecognition,
} from './recurring-voucher-recognize';
import type { RecurringSeriesDraft } from './recurring-voucher-series';
import { uploadReceiptImage, supabase } from './supabase';
import { checkDuplicateReceipt } from './receipt-duplicate-checker';
import { getUserFacingMessage, runWithRecognitionRetry } from './recognition-retry';
import { getCurrentUser } from './auth';
import {
  assertClientRecognitionAllowed,
  formatRecognitionQuotaBlockedNotice,
  recordClientRecognitionSuccessIfEnforced,
} from './client-recognition-quota';
import {
  incrementReceiptRecognitionFailCount,
  resetReceiptRecognitionFailCount,
} from './recognition-fail-count';
import { getLocalDateString } from './date-utils';
import type { GeminiReceiptResult, InputType, Receipt } from './types';

// 从公共 URL 提取 bucket 与对象路径。URL 格式: .../storage/v1/object/public/{bucket_id}/{path}
function extractBucketAndPathFromUrl(url: string): { bucket: string; filePath: string } | null {
  try {
    const urlObj = new URL(url);
    const pathParts = urlObj.pathname.split('/');
    const publicIndex = pathParts.indexOf('public');
    if (publicIndex === -1 || publicIndex + 2 > pathParts.length) return null;
    const bucket = pathParts[publicIndex + 1];
    const filePath = pathParts.slice(publicIndex + 2).join('/');
    return filePath ? { bucket, filePath } : null;
  } catch (error) {
    console.error('Error extracting bucket/path from URL:', error);
    return null;
  }
}

// 删除临时文件（支持 receipts 与 tax-filing bucket）
async function deleteTempFile(imageUrl: string): Promise<void> {
  try {
    const parsed = extractBucketAndPathFromUrl(imageUrl);
    if (!parsed) {
      console.warn('Could not extract bucket/path from URL:', imageUrl);
      return;
    }
    const { bucket, filePath } = parsed;

    console.log(`Deleting temp file from bucket: ${bucket}, path: ${filePath}`);
    const { error } = await supabase.storage.from(bucket).remove([filePath]);

    if (error) {
      console.error('Error deleting temp file:', error);
    } else {
      console.log('Temp file deleted successfully:', filePath);
    }
  } catch (error) {
    console.error('Error deleting temp file:', error);
  }
}

async function resolveQuotaSpaceForReceipt(receiptId: string): Promise<{
  quotaSpaceId: string;
  activeSpaceId: string;
  existingRow: Receipt | null;
}> {
  const userForQuota = await getCurrentUser(true);
  const activeSpaceId = userForQuota?.currentSpaceId || userForQuota?.spaceId || '';
  const existingRow = await getReceiptById(receiptId);
  const quotaSpaceId =
    existingRow?.spaceId && String(existingRow.spaceId).trim() !== ''
      ? String(existingRow.spaceId)
      : activeSpaceId;
  if (existingRow?.spaceId && activeSpaceId && existingRow.spaceId !== activeSpaceId) {
    console.warn('[receipt-processor] receipt.space_id differs from active workspace:', {
      receiptSpaceId: existingRow.spaceId,
      activeSpaceId,
      quotaSpaceUsed: quotaSpaceId,
    });
  }
  return { quotaSpaceId, activeSpaceId, existingRow };
}

async function markReceiptRecognitionFailed(receiptId: string, notice: string): Promise<void> {
  await updateReceipt(
    receiptId,
    {
      status: 'needs_retake',
      recognitionNotice: notice,
    },
    true
  );
  await incrementReceiptRecognitionFailCount(receiptId);
}

async function finalizeDuplicateCheck(receiptId: string): Promise<void> {
  const updatedReceipt = await getReceiptById(receiptId);
  if (!updatedReceipt) return;
  const duplicateReceipt = await checkDuplicateReceipt(updatedReceipt);
  if (duplicateReceipt) {
    await updateReceipt(receiptId, { status: 'duplicate' }, true);
    await resetReceiptRecognitionFailCount(receiptId);
    console.log(
      `小票数据已更新，发现重复小票，状态：duplicate，重复的小票ID：${duplicateReceipt.id}`
    );
  }
}

/** 立即创建 processing 占位收据（识别前落库，退出 UI 不影响后续更新） */
export async function createProcessingReceipt(opts: {
  imageUrl?: string;
  inputType: InputType;
}): Promise<string> {
  const today = getLocalDateString();
  return saveReceipt({
    spaceId: '',
    supplierName: 'Processing...',
    totalAmount: 0,
    date: today,
    status: 'processing',
    items: [],
    imageUrl: opts.imageUrl,
    inputType: opts.inputType,
  });
}

type RecognizeSource =
  | { kind: 'image'; imageUrl: string; localUri: string; skipDeleteSourceUrl?: boolean }
  | { kind: 'document'; fileUrl: string; mimeHint?: string }
  | { kind: 'text'; text: string }
  | { kind: 'audio'; audioUri: string };

async function processReceiptRecognition(
  receiptId: string,
  source: RecognizeSource
): Promise<Receipt | null> {
  try {
    console.log('[receipt-processor] start', source.kind, receiptId);

    const { quotaSpaceId, activeSpaceId, existingRow } = await resolveQuotaSpaceForReceipt(receiptId);

    const gate = await assertClientRecognitionAllowed(quotaSpaceId);
    if (!gate.allowed) {
      console.warn(
        '[receipt-processor] Recognition blocked by quota/billing (model NOT invoked).',
        gate.message ?? 'No message',
        {
          quotaSpaceId: quotaSpaceId || '(empty)',
          activeSpaceId: activeSpaceId || '(empty)',
          receiptSpaceId: existingRow?.spaceId,
        }
      );
      await markReceiptRecognitionFailed(receiptId, formatRecognitionQuotaBlockedNotice(gate.message));
      return null;
    }

    const recognizeFn = () => {
      if (source.kind === 'image') return recognizeReceipt(source.imageUrl);
      if (source.kind === 'document') return recognizeReceiptFromDocument(source.fileUrl, source.mimeHint);
      if (source.kind === 'text') return recognizeReceiptFromText(source.text);
      return recognizeReceiptFromAudio(source.audioUri);
    };

    const ret = await runWithRecognitionRetry(recognizeFn, { maxAttempts: 5, delayMs: 2000 });
    if (!ret.success) {
      console.error(
        '[receipt-processor] recognition failed after retries',
        source.kind,
        ret.error?.message,
        'isContentQuality:',
        ret.isContentQuality
      );
      const notice =
        getUserFacingMessage(ret) ||
        ret.error?.message ||
        'Recognition failed. Please try again later.';
      await markReceiptRecognitionFailed(
        receiptId,
        `${notice}\n\nIf recognition keeps failing, check connectivity and project AI (gemini-proxy / DeepSeek or Gemini secrets) configuration.`
      );
      return null;
    }

    const recognizedData = ret.result;
    let receipt = await convertGeminiResultToReceiptResilient(recognizedData);
    receipt = {
      ...receipt,
      spaceId: quotaSpaceId || receipt.spaceId || activeSpaceId,
    };

    let finalImageUrl = existingRow?.imageUrl;
    if (source.kind === 'image') {
      finalImageUrl = await uploadReceiptImage(source.localUri, receiptId, receipt.spaceId || '');
      if (
        source.imageUrl &&
        source.imageUrl !== finalImageUrl &&
        !source.skipDeleteSourceUrl
      ) {
        await deleteTempFile(source.imageUrl);
      }
    } else if (source.kind === 'document') {
      finalImageUrl = source.fileUrl;
    }

    await updateReceipt(
      receiptId,
      {
        ...receipt,
        ...(finalImageUrl ? { imageUrl: finalImageUrl } : {}),
        confidence: receipt.confidence,
        recognitionNotice: null,
      },
      true
    );

    if (receipt.status === 'needs_retake') {
      await incrementReceiptRecognitionFailCount(receiptId);
    } else {
      await resetReceiptRecognitionFailCount(receiptId);
    }

    await recordClientRecognitionSuccessIfEnforced(quotaSpaceId || receipt.spaceId || '');
    await finalizeDuplicateCheck(receiptId);

    const updated = await getReceiptById(receiptId);
    console.log(
      `[receipt-processor] done ${source.kind}`,
      receiptId,
      'status:',
      updated?.status ?? receipt.status
    );
    return updated;
  } catch (error) {
    console.error('[receipt-processor] background failed:', error);
    try {
      const notice =
        error instanceof Error ? error.message : 'Recognition failed. Please try again later.';
      await markReceiptRecognitionFailed(receiptId, notice);
    } catch (updateError) {
      console.error('[receipt-processor] failed to mark needs_retake:', updateError);
    }
    throw error;
  }
}

/** 图片：后台识别（不阻塞 UI） */
export async function processReceiptInBackground(
  imageUrl: string,
  receiptId: string,
  processedImageUri: string,
  options?: { skipDeleteSourceUrl?: boolean }
): Promise<void> {
  await processReceiptRecognition(receiptId, {
    kind: 'image',
    imageUrl,
    localUri: processedImageUri,
    skipDeleteSourceUrl: options?.skipDeleteSourceUrl,
  });
}

/** 文档（PDF 等）：后台识别 */
export async function processReceiptFromDocumentInBackground(
  fileUrl: string,
  receiptId: string,
  mimeHint?: string
): Promise<Receipt | null> {
  return processReceiptRecognition(receiptId, { kind: 'document', fileUrl, mimeHint });
}

/** 文字：后台识别 */
export async function processReceiptFromTextInBackground(
  text: string,
  receiptId: string
): Promise<Receipt | null> {
  return processReceiptRecognition(receiptId, { kind: 'text', text });
}

/** 语音：后台识别（传入本地或可下载的 audio URI） */
export async function processReceiptFromAudioInBackground(
  audioUri: string,
  receiptId: string
): Promise<Receipt | null> {
  return processReceiptRecognition(receiptId, { kind: 'audio', audioUri });
}

export type ExpenseSeriesProcessResult =
  | { kind: 'vouchers'; receipts: Receipt[]; reuseExplanation?: string }
  | Extract<RecurringLogRecognition, { kind: 'incomplete' | 'too_many' | 'reuse_candidates' }>
  | { kind: 'failed'; notice: string };

export type ExpenseSeriesProgressHooks = {
  onSeriesCount?: (count: number, dates: string[]) => void;
  onPlaceholders?: (receipts: Receipt[]) => void;
  onItemReady?: (index: number, receipt: Receipt, receipts: Receipt[]) => void;
};

async function persistPendingExpenseTemplate(
  template: Receipt,
  dates: string[],
  inputType: InputType,
  hooks?: ExpenseSeriesProgressHooks,
): Promise<Receipt[]> {
  const createdIds: string[] = [];
  try {
    const receipts = await insertPendingReceiptSeries(
      { ...template, status: 'pending', inputType },
      dates,
      inputType,
    );
    createdIds.push(...receipts.map((row) => row.id!).filter(Boolean));
    hooks?.onPlaceholders?.(receipts);
    receipts.forEach((receipt, index) => {
      hooks?.onItemReady?.(index, receipt, receipts);
    });
    return receipts;
  } catch (error) {
    for (const id of createdIds) {
      try {
        await deleteReceipt(id);
      } catch (cleanupError) {
        console.warn('[receipt-processor] failed to roll back series receipt', id, cleanupError);
      }
    }
    throw error;
  }
}

async function persistPendingExpenseResults(
  results: GeminiReceiptResult[],
  inputType: InputType,
  hooks?: ExpenseSeriesProgressHooks,
): Promise<Receipt[]> {
  const template = await convertGeminiResultToReceiptResilient(results[0]);
  return persistPendingExpenseTemplate(template, results.map((result) => result.date), inputType, hooks);
}

async function processExpenseSeriesRecognition(
  kind: 'text' | 'audio',
  payload: string,
  inputType: InputType,
  priorDraft?: RecurringSeriesDraft | null,
  priorText?: string | null,
  hooks?: ExpenseSeriesProgressHooks,
): Promise<ExpenseSeriesProcessResult> {
  const userForQuota = await getCurrentUser(true);
  const quotaSpaceId = userForQuota?.currentSpaceId || userForQuota?.spaceId || '';
  const gate = await assertClientRecognitionAllowed(quotaSpaceId);
  if (!gate.allowed) {
    return { kind: 'failed', notice: formatRecognitionQuotaBlockedNotice(gate.message) };
  }

  const recognized =
    kind === 'text'
      ? await recognizeRecurringLogFromText(payload, 'receipt', priorDraft)
      : await recognizeRecurringLogFromAudio(payload, 'receipt', priorDraft, priorText);

  if (recognized.kind === 'incomplete' || recognized.kind === 'too_many' || recognized.kind === 'reuse_candidates') {
    return recognized;
  }
  if (recognized.kind === 'reuse_unresolved') {
    return { kind: 'failed', notice: recognized.explanation };
  }

  try {
    if (recognized.kind === 'series_expense') {
      hooks?.onSeriesCount?.(recognized.results.length, recognized.dates);
      const receipts = recognized.templateReceipt
        ? await persistPendingExpenseTemplate(recognized.templateReceipt, recognized.dates, inputType, hooks)
        : await persistPendingExpenseResults(recognized.results, inputType, hooks);
      await recordClientRecognitionSuccessIfEnforced(quotaSpaceId);
      return { kind: 'vouchers', receipts, reuseExplanation: recognized.reuseExplanation };
    }
    if (recognized.kind === 'single_expense') {
      const receiptId = await createProcessingReceipt({ inputType });
      let receipt = await convertGeminiResultToReceiptResilient(recognized.result);
      receipt = { ...receipt, spaceId: quotaSpaceId || receipt.spaceId };
      await updateReceipt(
        receiptId,
        { ...receipt, confidence: receipt.confidence, recognitionNotice: null },
        true,
      );
      await recordClientRecognitionSuccessIfEnforced(quotaSpaceId);
      await finalizeDuplicateCheck(receiptId);
      const updated = await getReceiptById(receiptId);
      return { kind: 'vouchers', receipts: updated ? [updated] : [] };
    }
    return { kind: 'failed', notice: 'Recognition failed. Please try again later.' };
  } catch (error) {
    const notice = error instanceof Error ? error.message : 'Recognition failed. Please try again later.';
    return { kind: 'failed', notice };
  }
}

/** After the user picks a historical base, clone the full prior receipt onto each series date. */
export async function persistExpenseSeriesFromPrior(
  sourceReceiptId: string,
  dates: string[],
  intent?: ReuseIntent,
  patch?: ExpenseGroundingPatch,
  hooks?: ExpenseSeriesProgressHooks,
): Promise<Receipt[]> {
  const prior = await getReceiptById(sourceReceiptId);
  if (!prior) throw new Error('Failed to reuse that expense.');
  const seriesPatch = patch ? { ...patch, set: { ...(patch.set || {}), date: undefined } } : undefined;
  const template = {
    ...buildDraftFromPriorReceipt(prior, {
      reuseFields: intent?.reuseFields,
      date: dates[0],
      patch: seriesPatch,
    }),
    processedBy: 'history-reuse',
  } as Receipt;
  hooks?.onSeriesCount?.(dates.length, dates);
  return persistPendingExpenseTemplate(template, dates, 'text', hooks);
}

export async function processExpenseBackfillFromPlan(opts: {
  topic: string;
  startDate: string;
  endDate: string;
  amount?: number | null;
  hooks?: ExpenseSeriesProgressHooks;
}): Promise<ExpenseSeriesProcessResult> {
  const planned = await planExpenseBackfill({
    topic: opts.topic,
    startDate: opts.startDate,
    endDate: opts.endDate,
  });
  if (planned.kind === 'unresolved') return { kind: 'failed', notice: planned.explanation };
  if (planned.kind === 'none_missing') {
    return { kind: 'failed', notice: 'Those months are already logged. Nothing to backfill.' };
  }
  const patch =
    opts.amount && opts.amount > 0
      ? { adjust: { totalAmount: { op: 'set' as const, value: opts.amount } } }
      : undefined;
  const receipts = await persistExpenseSeriesFromPrior(planned.template.id!, planned.missingDates, undefined, patch, opts.hooks);
  return {
    kind: 'vouchers',
    receipts,
    reuseExplanation: `Backfilled ${receipts.length} missing month(s) from ${planned.template.supplierName}${opts.amount ? ` at ${opts.amount}` : ''}.`,
  };
}

export async function processUnifiedMediaRecognition(opts: {
  fileUrl: string;
  mimeHint?: string;
  inputType: InputType;
}): Promise<
  | { side: 'unknown' }
  | { side: 'expense'; receipt: Receipt }
  | { side: 'income'; invoice: Invoice }
> {
  const recognized = await recognizeUnifiedBookkeepingMedia(opts.fileUrl, opts.mimeHint);
  if (recognized.side === 'unknown') return { side: 'unknown' };
  if (recognized.side === 'expense') {
    const receiptId = await createProcessingReceipt({ imageUrl: opts.fileUrl, inputType: opts.inputType });
    let receipt = await convertGeminiResultToReceiptResilient(recognized.receipt);
    await updateReceipt(receiptId, { ...receipt, imageUrl: opts.fileUrl, status: 'pending' }, true);
    const saved = await getReceiptById(receiptId);
    return { side: 'expense', receipt: saved || { ...receipt, id: receiptId } };
  }
  const invoiceId = await createProcessingInvoicePlaceholder(opts.fileUrl, opts.inputType);
  const invoice = await convertGeminiResultToInvoice(recognized.invoice);
  await saveInvoice({ ...invoice, id: invoiceId, imageUrl: opts.fileUrl, status: 'pending' } as Invoice, true);
  const saved = await getInvoiceById(invoiceId);
  return { side: 'income', invoice: saved || ({ ...invoice, id: invoiceId } as Invoice) };
}

async function createProcessingInvoicePlaceholder(imageUrl: string, inputType: InputType): Promise<string> {
  const { createProcessingInvoice } = await import('./invoice-processor');
  return createProcessingInvoice({ imageUrl, inputType });
}

/** Text series / clarification path. Does not create a placeholder until the series is complete or falls back to single. */
export async function processExpenseSeriesFromText(
  text: string,
  priorDraft?: RecurringSeriesDraft | null,
  hooks?: ExpenseSeriesProgressHooks,
): Promise<ExpenseSeriesProcessResult> {
  return processExpenseSeriesRecognition('text', text, 'text', priorDraft, undefined, hooks);
}

export async function processExpenseSeriesFromAudio(
  audioUri: string,
  priorDraft?: RecurringSeriesDraft | null,
  priorText?: string | null,
  hooks?: ExpenseSeriesProgressHooks,
): Promise<ExpenseSeriesProcessResult> {
  return processExpenseSeriesRecognition('audio', audioUri, 'audio', priorDraft, priorText, hooks);
}
