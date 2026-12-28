import { Logger } from '@nestjs/common';
import type {
  HostedPaymentLink,
  HostedPaymentParams,
  HostedPaymentProvider,
  PaymentChargeParams,
  PaymentMethod,
  PaymentResult,
} from '../payment.interface';

/**
 * Grow (formerly Meshulam), reached through two Make scenarios because Grow's
 * own API is a paid add-on while its Make app is free:
 *
 *   1. createLink  — Make webhook -> Grow "Create Payment Link" (sending mode
 *      none) -> Webhook response { url, processId, processToken }.
 *   2. approve     — Make webhook -> Grow "Approve Transaction" -> Webhook
 *      response { status }. Grow resends its payment notice until approved.
 *
 * Grow posts its payment notice straight to our server (notifyUrl). The order
 * is confirmed only when the notice matches the link we created (process id,
 * and token when present), the amount matches the order, and Grow accepts the
 * approval: a forged notice has no real transaction for Grow to approve.
 *
 * Every request to Make carries the `x-make-apikey` header (GROW_MAKE_SECRET);
 * both webhooks have that API key set, so strangers cannot create or approve
 * links even if a webhook address leaks.
 */
export type MakeGrowConfig = {
  createLinkUrl: string;
  approveUrl: string;
  secret: string;
  /** Product line on the payment page and invoice: "<businessName> - order <number>". */
  businessName: string;
  /** Grow vatType: 1 = VAT-registered (osek murshe / company), 3 = VAT exempt (osek patur). */
  vatType: 1 | 3;
  /** Grow transactionType codes to offer: 1 card, 6 Bit, 13 Apple Pay, 14 Google Pay. */
  transactionTypes: number[];
  timeoutMs: number;
};

/** Grow's payment notice, provider-neutral. Field names follow Grow's notify payload. */
export type GrowNotification = {
  orderId: string | null;
  processId: string | null;
  processToken: string | null;
  transactionId: string | null;
  transactionToken: string | null;
  /** Major units. */
  sum: number | null;
  method: PaymentMethod | null;
  installments: number | null;
  cardSuffix: string | null;
  cardBrand: string | null;
  /** Everything Grow sent under `data`, forwarded to Make's Approve Transaction. */
  data: Record<string, unknown>;
  /** Top-level status: Grow sends 1 for a completed payment. */
  success: boolean;
};

export const GROW_METHODS: Record<string, PaymentMethod> = { '1': 'card', '6': 'bit', '13': 'apple_pay', '14': 'card' };

const GROW_HOSTS = /(^|\.)(grow\.link|grow\.business|meshulam\.co\.il)$/i;

export class MakeGrowPaymentProvider implements HostedPaymentProvider {
  readonly name = 'grow';
  readonly hosted = true as const;
  private readonly logger = new Logger('GrowPayment');

  constructor(private readonly config: MakeGrowConfig) {}

  async createHostedPayment(params: HostedPaymentParams): Promise<HostedPaymentLink> {
    const body = {
      orderId: params.orderId,
      orderNumber: params.orderNumber,
      pageTitle: `${this.config.businessName} ${params.orderNumber}`,
      productName: `${this.config.businessName} - ${params.orderNumber}`,
      productImageUrl: params.productImageUrl,
      amount: Number(params.amount.toFixed(2)),
      vatType: this.config.vatType,
      fullName: params.fullName,
      phone: params.phone,
      email: params.email,
      successUrl: params.successUrl,
      notifyUrl: params.notifyUrl,
      // Grow "Custom Payments": exactly this many payments, chosen by the shopper on our page.
      paymentsNum: params.installments,
      transactionTypes: this.config.transactionTypes,
      // Same values as separate fields, easier to map one by one in Make.
      allowCard: this.config.transactionTypes.includes(1),
      allowBit: this.config.transactionTypes.includes(6),
      allowApplePay: this.config.transactionTypes.includes(13),
      allowGooglePay: this.config.transactionTypes.includes(14),
    };
    const res = await this.post(this.config.createLinkUrl, body);
    const link = parseLinkResponse(res);
    if (!link) {
      this.logger.error(`create-link scenario returned no usable link for order ${params.orderNumber}: ${describe(res)}`);
      throw new Error('Grow did not return a payment link');
    }
    return link;
  }

  /** Asks Grow (via Make) to approve a payment notice. True only when Grow accepted it. */
  async approve(notification: GrowNotification): Promise<boolean> {
    const res = await this.post(this.config.approveUrl, {
      ...flattenForMake(notification.data),
      transactionId: notification.transactionId,
      transactionToken: notification.transactionToken,
      processId: notification.processId,
      processToken: notification.processToken,
    });
    const status = res && typeof res === 'object' ? (res as Record<string, unknown>).status : undefined;
    const ok = String(status) === '1';
    if (!ok) this.logger.error(`Grow did not approve transaction ${notification.transactionId}: ${describe(res)}`);
    return ok;
  }

  /** Not used: payment happens on Grow's page. */
  async charge(_params: PaymentChargeParams): Promise<PaymentResult> {
    return { success: false, transactionId: '', error: 'Grow payments happen on the hosted page', errorCode: 'provider_error' };
  }

  /** No refund call is available through Make: the Refund stays pending for an Admin to settle in Grow. */
  async refund(_transactionId: string, _amount?: number): Promise<PaymentResult> {
    return { success: false, transactionId: '', error: 'Refund in the Grow dashboard, then confirm it in the admin panel' };
  }

  private async post(url: string, body: Record<string, unknown>): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      const res = await fetch(url, {
        method: 'POST',
        // Make checks this against the webhook's API key (keychain); calls without it are refused.
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'x-make-apikey': this.config.secret },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`Make answered ${res.status}: ${text.slice(0, 200)}`);
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    } finally {
      clearTimeout(timer);
    }
  }
}

/** { url, processId, processToken } from the create-link scenario, also accepting Grow's own output shape. */
export function parseLinkResponse(res: unknown): HostedPaymentLink | null {
  if (!res || typeof res !== 'object') return null;
  const r = res as Record<string, unknown>;
  const d = (r.data && typeof r.data === 'object' ? r.data : r) as Record<string, unknown>;
  const url = str(d.url ?? d.URL);
  const processId = str(d.processId ?? d.paymentLinkProcessId);
  const processToken = str(d.processToken ?? d.paymentLinkProcessToken) ?? '';
  if (!url || !processId) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || !GROW_HOSTS.test(parsed.hostname)) return null;
  return { url: parsed.toString(), processId, processToken };
}

/**
 * Reads Grow's payment notice. Grow posts form fields (`data[transactionId]`,
 * `data[customFields][cField1]`, ...), which Express parses into nested
 * objects; flat and JSON variants are accepted too.
 */
export function parseGrowNotification(body: unknown): GrowNotification | null {
  if (!body || typeof body !== 'object') return null;
  const root = body as Record<string, unknown>;
  const data = (root.data && typeof root.data === 'object' ? root.data : root) as Record<string, unknown>;
  const custom = (data.customFields && typeof data.customFields === 'object' ? data.customFields : {}) as Record<string, unknown>;
  const pick = (...keys: string[]) => {
    for (const k of keys) {
      const v = str(data[k] ?? root[k] ?? custom[k]);
      if (v) return v;
    }
    return null;
  };
  const transactionId = pick('transactionId', 'transaction_id');
  if (!transactionId) return null;

  const sumRaw = pick('sum', 'paymentSum', 'amount');
  const sum = sumRaw !== null && Number.isFinite(Number(sumRaw)) ? Number(sumRaw) : null;
  const typeId = pick('transactionTypeId', 'transactionType');
  const installmentsRaw = pick('paymentsNum', 'allPaymentsNum');
  const installments = installmentsRaw && /^\d+$/.test(installmentsRaw) ? Math.max(1, Number(installmentsRaw)) : null;
  const suffix = pick('cardSuffix');
  const status = str(root.status ?? data.status);

  return {
    orderId: pick('cField1', 'orderId'),
    // Payment-link notices carry Grow's own processId too; ours (from Create Payment Link) is paymentLinkProcessId.
    processId: pick('paymentLinkProcessId', 'processId'),
    processToken: pick('paymentLinkProcessToken', 'processToken'),
    transactionId,
    transactionToken: pick('transactionToken'),
    sum,
    method: typeId ? (GROW_METHODS[typeId] ?? null) : null,
    installments,
    cardSuffix: suffix && /^\d{4}$/.test(suffix) ? suffix : null,
    cardBrand: normalizeBrand(pick('cardBrand', 'cardType')),
    data,
    success: status === null || status === '1',
  };
}

function normalizeBrand(raw: string | null): string | null {
  if (!raw) return null;
  const v = raw.toLowerCase();
  if (v.includes('visa')) return 'visa';
  if (v.includes('master')) return 'mastercard';
  if (v.includes('amex') || v.includes('american')) return 'amex';
  if (v.includes('isracard') || v.includes('ישראכרט')) return 'isracard';
  if (v.includes('diners')) return 'diners';
  return null;
}

/** Make maps flat fields most easily: { customFields: { cField1 } } -> { customFields_cField1 }. */
function flattenForMake(data: Record<string, unknown>, prefix = ''): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    const key = prefix ? `${prefix}_${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) Object.assign(out, flattenForMake(v as Record<string, unknown>, key));
    else out[key] = v;
  }
  return out;
}

function str(v: unknown): string | null {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v === 'string' && v.trim()) return v.trim();
  return null;
}

function describe(res: unknown): string {
  try {
    return JSON.stringify(res).slice(0, 300);
  } catch {
    return String(res).slice(0, 300);
  }
}

/** Israeli mobile as Grow wants it (05XXXXXXXX), or '' when the number is not one. */
export function growPhone(raw: string | null | undefined): string {
  let d = (raw ?? '').replace(/\D/g, '');
  if (d.startsWith('972')) d = `0${d.slice(3)}`;
  return /^05\d{8}$/.test(d) ? d : '';
}

/** Grow's rule for the payer's name: first and last name, each at least 2 characters. */
export function isGrowFullName(raw: string | null | undefined): boolean {
  const parts = (raw ?? '').trim().split(/\s+/).filter(Boolean);
  return parts.length >= 2 && parts.every((p) => p.length >= 2);
}
