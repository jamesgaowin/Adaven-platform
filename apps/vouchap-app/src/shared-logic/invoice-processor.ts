// 后台处理发票识别（先落库 processing，再异步识别并 update）
import {
  recognizeInvoiceFromImage,
  recognizeInvoiceFromDocument,
  recognizeVoucherFromText,
  recognizeVoucherFromAudio,
} from './gemini';
import { convertGeminiResultToInvoice } from './receipt-helpers';
import { saveInvoice, getInvoiceById, deleteInvoice, insertPendingInvoiceSeries } from './invoices';
import {
  recognizeRecurringLogFromAudio,
  recognizeRecurringLogFromText,
  type RecurringLogRecognition,
} from './recurring-voucher-recognize';
import type { RecurringSeriesDraft } from './recurring-voucher-series';
import { getUserFacingMessage, runWithRecognitionRetry } from './recognition-retry';
import { getCurrentUser } from './auth';
import {
  assertClientRecognitionAllowed,
  formatRecognitionQuotaBlockedNotice,
  recordClientRecognitionSuccessIfEnforced,
} from './client-recognition-quota';
import {
  recordInvoiceRecognitionFailure,
  resetInvoiceRecognitionFailCount,
} from './recognition-fail-count';
import { getLocalDateString } from './date-utils';
import type { GeminiVoucherResult, InputType, Invoice } from './types';

/** 立即创建 processing 占位发票 */
export async function createProcessingInvoice(opts: {
  imageUrl?: string;
  inputType: InputType;
}): Promise<string> {
  const today = getLocalDateString();
  return saveInvoice(
    {
      spaceId: '',
      customerName: 'Processing...',
      totalAmount: 0,
      date: today,
      status: 'processing',
      items: [],
      imageUrl: opts.imageUrl,
      inputType: opts.inputType,
    },
    true
  );
}

async function resolveQuotaSpaceForInvoice(invoiceId: string): Promise<string> {
  const user = await getCurrentUser(true);
  const activeSpaceId = user?.currentSpaceId || user?.spaceId || '';
  const existing = await getInvoiceById(invoiceId);
  return existing?.spaceId && String(existing.spaceId).trim() !== ''
    ? String(existing.spaceId)
    : activeSpaceId;
}

async function markInvoiceRecognitionFailed(invoiceId: string, _notice?: string): Promise<void> {
  const existing = await getInvoiceById(invoiceId);
  await saveInvoice(
    {
      ...(existing ?? {
        spaceId: '',
        customerName: 'Processing...',
        totalAmount: 0,
        date: getLocalDateString(),
        items: [],
      }),
      id: invoiceId,
      status: 'needs_retake',
    } as Invoice,
    true
  );
  await recordInvoiceRecognitionFailure(invoiceId);
}

type InvoiceSource =
  | { kind: 'image'; imageUrl: string }
  | { kind: 'document'; fileUrl: string; mimeHint?: string }
  | { kind: 'text'; text: string }
  | { kind: 'audio'; audioUri: string };

async function processInvoiceRecognition(
  invoiceId: string,
  source: InvoiceSource
): Promise<Invoice | null> {
  try {
    const quotaSpaceId = await resolveQuotaSpaceForInvoice(invoiceId);
    const gate = await assertClientRecognitionAllowed(quotaSpaceId);
    if (!gate.allowed) {
      await markInvoiceRecognitionFailed(invoiceId, formatRecognitionQuotaBlockedNotice(gate.message));
      return null;
    }

    const recognizeFn = () => {
      if (source.kind === 'image') return recognizeInvoiceFromImage(source.imageUrl);
      if (source.kind === 'document') return recognizeInvoiceFromDocument(source.fileUrl, source.mimeHint);
      if (source.kind === 'text') return recognizeVoucherFromText(source.text, 'invoice');
      return recognizeVoucherFromAudio(source.audioUri, 'invoice');
    };

    const ret = await runWithRecognitionRetry(recognizeFn, { maxAttempts: 5, delayMs: 2000 });
    if (!ret.success) {
      const notice =
        getUserFacingMessage(ret) ||
        ret.error?.message ||
        'Recognition failed. Please try again later.';
      await markInvoiceRecognitionFailed(invoiceId, notice);
      return null;
    }

    const invoice = await convertGeminiResultToInvoice(ret.result as any);
    const imageUrl =
      source.kind === 'image'
        ? source.imageUrl
        : source.kind === 'document'
          ? source.fileUrl
          : (await getInvoiceById(invoiceId))?.imageUrl;

    await saveInvoice(
      {
        ...invoice,
        id: invoiceId,
        imageUrl,
        confidence: (ret.result as { confidence?: number }).confidence,
      } as Invoice,
      true
    );
    await resetInvoiceRecognitionFailCount(invoiceId);
    await recordClientRecognitionSuccessIfEnforced(quotaSpaceId);
    return getInvoiceById(invoiceId);
  } catch (error) {
    console.error('[invoice-processor] background failed:', error);
    try {
      await markInvoiceRecognitionFailed(
        invoiceId,
        error instanceof Error ? error.message : 'Recognition failed. Please try again later.'
      );
    } catch (updateError) {
      console.error('[invoice-processor] failed to mark needs_retake:', updateError);
    }
    throw error;
  }
}

export async function processInvoiceInBackground(
  imageUrl: string,
  invoiceId: string
): Promise<Invoice | null> {
  return processInvoiceRecognition(invoiceId, { kind: 'image', imageUrl });
}

export async function processInvoiceFromDocumentInBackground(
  fileUrl: string,
  invoiceId: string,
  mimeHint?: string
): Promise<Invoice | null> {
  return processInvoiceRecognition(invoiceId, { kind: 'document', fileUrl, mimeHint });
}

export async function processInvoiceFromTextInBackground(
  text: string,
  invoiceId: string
): Promise<Invoice | null> {
  return processInvoiceRecognition(invoiceId, { kind: 'text', text });
}

export async function processInvoiceFromAudioInBackground(
  audioUri: string,
  invoiceId: string
): Promise<Invoice | null> {
  return processInvoiceRecognition(invoiceId, { kind: 'audio', audioUri });
}

export type IncomeSeriesProcessResult =
  | { kind: 'vouchers'; invoices: Invoice[] }
  | Extract<RecurringLogRecognition, { kind: 'incomplete' | 'too_many' }>
  | { kind: 'failed'; notice: string };

export type IncomeSeriesProgressHooks = {
  onSeriesCount?: (count: number, dates: string[]) => void;
  onPlaceholders?: (invoices: Invoice[]) => void;
  onItemReady?: (index: number, invoice: Invoice, invoices: Invoice[]) => void;
};

async function persistPendingIncomeResults(
  results: GeminiVoucherResult[],
  inputType: InputType,
  hooks?: IncomeSeriesProgressHooks,
): Promise<Invoice[]> {
  const createdIds: string[] = [];
  try {
    const template = await convertGeminiResultToInvoice(results[0]);
    const dates = results.map((result) => result.date);
    const invoices = await insertPendingInvoiceSeries(
      { ...template, status: 'pending', inputType },
      dates,
      inputType,
    );
    createdIds.push(...invoices.map((row) => row.id!).filter(Boolean));
    hooks?.onPlaceholders?.(invoices);
    invoices.forEach((invoice, index) => {
      hooks?.onItemReady?.(index, invoice, invoices);
    });
    return invoices;
  } catch (error) {
    for (const id of createdIds) {
      try {
        await deleteInvoice(id);
      } catch (cleanupError) {
        console.warn('[invoice-processor] failed to roll back series invoice', id, cleanupError);
      }
    }
    throw error;
  }
}

async function processIncomeSeriesRecognition(
  kind: 'text' | 'audio',
  payload: string,
  inputType: InputType,
  priorDraft?: RecurringSeriesDraft | null,
  priorText?: string | null,
  hooks?: IncomeSeriesProgressHooks,
): Promise<IncomeSeriesProcessResult> {
  const user = await getCurrentUser(true);
  const quotaSpaceId = user?.currentSpaceId || user?.spaceId || '';
  const gate = await assertClientRecognitionAllowed(quotaSpaceId);
  if (!gate.allowed) {
    return { kind: 'failed', notice: formatRecognitionQuotaBlockedNotice(gate.message) };
  }

  const recognized =
    kind === 'text'
      ? await recognizeRecurringLogFromText(payload, 'invoice', priorDraft)
      : await recognizeRecurringLogFromAudio(payload, 'invoice', priorDraft, priorText);

  if (recognized.kind === 'incomplete' || recognized.kind === 'too_many') {
    return recognized;
  }

  try {
    if (recognized.kind === 'series_income') {
      hooks?.onSeriesCount?.(recognized.results.length, recognized.dates);
      const invoices = await persistPendingIncomeResults(recognized.results, inputType, hooks);
      await recordClientRecognitionSuccessIfEnforced(quotaSpaceId);
      return { kind: 'vouchers', invoices };
    }
    if (recognized.kind === 'single_income') {
      const invoiceId = await createProcessingInvoice({ inputType });
      const invoice = await convertGeminiResultToInvoice(recognized.result);
      await saveInvoice(
        {
          ...invoice,
          id: invoiceId,
          confidence: recognized.result.confidence,
        } as Invoice,
        true,
      );
      await recordClientRecognitionSuccessIfEnforced(quotaSpaceId);
      const saved = await getInvoiceById(invoiceId);
      return { kind: 'vouchers', invoices: saved ? [saved] : [] };
    }
    return { kind: 'failed', notice: 'Recognition failed. Please try again later.' };
  } catch (error) {
    const notice = error instanceof Error ? error.message : 'Recognition failed. Please try again later.';
    return { kind: 'failed', notice };
  }
}

export async function processIncomeSeriesFromText(
  text: string,
  priorDraft?: RecurringSeriesDraft | null,
  hooks?: IncomeSeriesProgressHooks,
): Promise<IncomeSeriesProcessResult> {
  return processIncomeSeriesRecognition('text', text, 'text', priorDraft, undefined, hooks);
}

export async function processIncomeSeriesFromAudio(
  audioUri: string,
  priorDraft?: RecurringSeriesDraft | null,
  priorText?: string | null,
  hooks?: IncomeSeriesProgressHooks,
): Promise<IncomeSeriesProcessResult> {
  return processIncomeSeriesRecognition('audio', audioUri, 'audio', priorDraft, priorText, hooks);
}
