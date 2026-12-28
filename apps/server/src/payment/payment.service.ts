import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { OrdersService } from '../orders/orders.service';
import { ORDER_NOTIFIER, type OrderNotifier } from '../orders/order-notifier';
import type { OrderRequester } from '../orders/order-access';
import {
  PAYMENT_PROVIDER,
  isHostedProvider,
  type HostedPaymentProvider,
  type PaymentMethod,
  type PaymentProvider,
  type PaymentResult,
} from './payment.interface';
import { growPhone, isGrowFullName, MakeGrowPaymentProvider, parseGrowNotification } from './grow/make-grow.provider';
import { getConfig } from '../config/env';
import { ITEM_IMAGES_SELECT, itemImage } from '../orders/order-views';
import { logoUrl } from '../email/templates/layout';
import { timingSafeEqual } from 'crypto';
import { MAX_INSTALLMENTS, type PayDto } from './dto/charge.dto';
import { paymentsEnabled } from './payments-enabled';
import { RefundsService } from '../orders/refunds.service';
import { recordStatusEvent } from '../orders/status-events';
import type { PaymentWebhookEvent } from './webhook/webhook-verifier';

export const PAYMENT_CURRENCY = 'ILS';
export { PAYMENT_CLAIM_TTL_MS } from './payment-claim';
import { PAYMENT_CLAIM_TTL_MS } from './payment-claim';
import { shopBadRequest, shopConflict, shopUnavailable } from '../common/error-codes';

export type ChargeResponse =
  | {
      success: true;
      orderId: string;
      status: string;
      transactionId: string;
      alreadyPaid?: boolean;
    }
  | {
      /** Hosted payment page (Grow): send the shopper here; the order is confirmed by the provider's notice. */
      success: false;
      orderId: string;
      status: 'PENDING_PAYMENT';
      redirectUrl: string;
    };

/** A payment link is reused for this long, so reopening the page never creates a second link to pay. */
export const HOSTED_LINK_REUSE_MS = 30 * 60 * 1000;

/** Outcome of a Grow payment notice; `retry` asks Grow to send it again (Make unreachable). */
export type GrowNoticeResult = { outcome: 'confirmed' | 'duplicate' | 'refund_pending' | 'ignored'; retry?: false } | { retry: true };

/** What the storefront's payment page needs to know (GET /payment/config). */
export type PaymentConfig = {
  /** PAYMENTS_ENABLED (read at request time). Off: no orders, no payments; the storefront shows "Payments coming soon". */
  enabled: boolean;
  provider: string;
  /** No money moves: show the test banner and test cards; `simulation` is accepted. */
  testMode: boolean;
  methods: PaymentMethod[];
  installments: { max: number; minTotal: number };
  /** Payment happens on the provider's own page: the storefront shows a "continue to payment" button, not a card form. */
  hosted: boolean;
};

/** Order total from which the shopper may split a card payment (PAYMENT_INSTALLMENTS_MIN_TOTAL, default ₪300). */
export function installmentsMinTotal(env: Record<string, string | undefined> = process.env): number {
  const v = Number(env.PAYMENT_INSTALLMENTS_MIN_TOTAL);
  return Number.isFinite(v) && v >= 0 && env.PAYMENT_INSTALLMENTS_MIN_TOTAL?.trim() ? v : 300;
}

/** Most installments offered at or above the minimum total (PAYMENT_INSTALLMENTS_MAX, default 3, at most 12). */
export function installmentsMax(env: Record<string, string | undefined> = process.env): number {
  const v = Number(env.PAYMENT_INSTALLMENTS_MAX);
  if (!env.PAYMENT_INSTALLMENTS_MAX?.trim() || !Number.isInteger(v) || v < 1) return 3;
  return Math.min(v, MAX_INSTALLMENTS);
}

/** Stored on the order once it is paid; the provider's report of how the money was taken. */
type PaymentDetails = {
  paymentMethod: PaymentMethod | null;
  paymentInstallments: number | null;
  cardBrand: string | null;
  cardLast4: string | null;
};

/** What the shopper asked for (validated PayDto); the provider's result is what gets stored. */
type PaymentRequest = { method: PaymentMethod | null; installments: number | null };

@Injectable()
export class PaymentService {
  private readonly logger = new Logger(PaymentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: OrdersService,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
    @Inject(ORDER_NOTIFIER) private readonly notifier: OrderNotifier,
    private readonly refunds: RefundsService,
  ) {}

  /**
   * Charge an order on behalf of its owner.
   *
   * Security properties:
   *  - ownership proof required (session owner or valid guest token); admins
   *    are NOT allowed to pay for other people's orders; failures are 404.
   *  - amount/currency/email are always taken from the stored order.
   *  - at most one in-flight charge per order: a conditional claim
   *    (UPDATE ... WHERE status = PENDING_PAYMENT AND claim is free/stale)
   *    must succeed before the provider is called.
   *  - confirmation is a conditional update inside a transaction; repeated
   *    calls after success return the original result (idempotent).
   *  - every provider call is recorded as a PaymentAttempt.
   */
  async charge(
    orderId: string,
    requester: OrderRequester,
    ipAddress?: string,
    input: PayDto = {},
  ): Promise<ChargeResponse> {
    await this.orders.assertAccess(orderId, requester, { allowAdmin: false });

    const order = await this.prisma.order.findUnique({ where: { id: orderId } });
    if (!order) throw new NotFoundException('Order not found');

    if (order.status !== 'PENDING_PAYMENT') {
      return this.alreadyProcessed(order);
    }

    if (isHostedProvider(this.provider)) {
      const fullName = (input.fullName ?? order.recipientName ?? '').trim().replace(/\s+/g, ' ');
      if (!isGrowFullName(fullName)) {
        throw shopBadRequest('FULL_NAME_REQUIRED', 'Please enter a first and last name for the payment and invoice.');
      }
      return this.startHostedPayment(
        this.provider,
        { ...order, recipientName: fullName },
        this.hostedInstallments(input, Number(order.total)),
        ipAddress,
      );
    }

    const requested = this.validateRequest(input, Number(order.total));

    const now = new Date();
    const claim = await this.prisma.order.updateMany({
      where: {
        id: orderId,
        status: 'PENDING_PAYMENT',
        OR: [{ paymentClaimedAt: null }, { paymentClaimedAt: { lt: new Date(now.getTime() - PAYMENT_CLAIM_TTL_MS) } }],
      },
      data: { paymentClaimedAt: now },
    });
    if (claim.count === 0) {
      const latest = await this.prisma.order.findUnique({ where: { id: orderId } });
      if (latest && latest.status !== 'PENDING_PAYMENT') return this.alreadyProcessed(latest);
      throw new ConflictException('Payment already in progress');
    }

    const attempt = await this.prisma.paymentAttempt.create({
      data: {
        orderId,
        provider: this.provider.name,
        amount: order.total,
        currency: PAYMENT_CURRENCY,
        ipAddress: ipAddress?.slice(0, 64),
      },
    });

    let result: PaymentResult;
    try {
      result = await this.provider.charge({
        amount: Number(order.total),
        currency: PAYMENT_CURRENCY,
        orderId,
        customerEmail: order.customerEmail,
        idempotencyKey: attempt.id,
        method: requested.method ?? undefined,
        installments: requested.installments ?? undefined,
        ...(input.simulation ? { simulation: input.simulation } : {}),
        // Test providers have no processor to report the card, so they echo what the page displays.
        ...(this.provider.testMode && (input.cardBrand || input.cardLast4)
          ? { displayHint: { cardBrand: input.cardBrand, cardLast4: input.cardLast4 } }
          : {}),
      });
    } catch (err) {
      this.logger.error(`provider error for attempt ${attempt.id}: ${(err as Error)?.message}`);
      result = { success: false, transactionId: '', error: 'Payment provider error', errorCode: 'provider_error' };
    }

    if (!result.success) {
      await this.prisma.$transaction([
        this.prisma.paymentAttempt.update({
          where: { id: attempt.id },
          data: { status: 'FAILED', error: (result.error ?? 'declined').slice(0, 500), providerRef: result.transactionId || null },
        }),
        this.prisma.order.updateMany({
          where: { id: orderId, status: 'PENDING_PAYMENT' },
          data: { paymentClaimedAt: null },
        }),
      ]);
      throw new HttpException(
        {
          statusCode: 402,
          message: 'Payment was declined',
          success: false,
          // Stable reason the storefront translates ("card declined", "insufficient funds").
          declineCode: result.errorCode ?? 'declined',
        },
        HttpStatus.PAYMENT_REQUIRED,
      );
    }

    const confirmed = await this.confirmPaid(
      orderId,
      attempt.id,
      result.transactionId,
      order.customerEmail,
      this.storedDetails(requested, result),
    );
    if (!confirmed) {
      // The order left PENDING_PAYMENT while we were charging (e.g. an admin
      // cancelled it). Money moved but the order is not payable: refund, and
      // keep a durable Refund record if the provider cannot do it right now.
      this.logger.error(`order ${orderId} not pending after successful charge; refunding attempt ${attempt.id}`);
      await this.prisma.paymentAttempt.update({
        where: { id: attempt.id },
        data: { error: 'ORDER_NOT_PENDING_AFTER_CHARGE_REFUND_REQUESTED' },
      });
      await this.refunds.refundLateCharge(orderId, order.total, result.transactionId);
      throw shopConflict('ORDER_NOT_PAYABLE', 'Order is no longer awaiting payment');
    }

    await this.notifyConfirmed(orderId);
    return { success: true, orderId, status: 'CONFIRMED', transactionId: result.transactionId };
  }

  /**
   * Webhook path (real providers). Same idempotent transition as charge();
   * additionally verifies amount + currency against the stored order.
   */
  async applyWebhookEvent(event: PaymentWebhookEvent): Promise<{ applied: boolean }> {
    const order = await this.prisma.order.findUnique({ where: { id: event.orderId } });
    if (!order) return { applied: false };

    if (event.type === 'payment.failed') {
      await this.prisma.order.updateMany({
        where: { id: order.id, status: 'PENDING_PAYMENT' },
        data: { paymentClaimedAt: null },
      });
      return { applied: false };
    }

    const amountMatches = Math.round(Number(order.total) * 100) === Math.round(event.amount * 100);
    if (!amountMatches || event.currency.toUpperCase() !== PAYMENT_CURRENCY) {
      this.logger.error(`webhook ${event.eventId}: amount/currency mismatch for order ${order.id}`);
      return { applied: false };
    }

    const attempt = await this.prisma.paymentAttempt.create({
      data: {
        orderId: order.id,
        provider: this.provider.name,
        amount: order.total,
        currency: PAYMENT_CURRENCY,
        providerRef: event.providerRef,
      },
    });
    const applied = await this.confirmPaid(order.id, attempt.id, event.providerRef, null);
    if (applied) await this.notifyConfirmed(order.id);
    return { applied };
  }

  /**
   * Hosted payment page: create (or reuse) the provider's payment link for this
   * order and hand it to the storefront. Nothing is confirmed here; the
   * provider's notice does that (handleGrowNotice).
   */
  private async startHostedPayment(
    provider: HostedPaymentProvider,
    order: {
      id: string;
      orderNumber: string;
      total: { toString(): string };
      customerEmail: string;
      recipientName: string | null;
      phone: string | null;
      locale: string;
    },
    installments: number,
    ipAddress?: string,
  ): Promise<ChargeResponse> {
    const now = new Date();
    const reusable = await this.prisma.paymentAttempt.findFirst({
      where: {
        orderId: order.id,
        provider: provider.name,
        status: 'PENDING',
        checkoutUrl: { not: null },
        amount: order.total.toString(),
        installments,
        createdAt: { gt: new Date(now.getTime() - HOSTED_LINK_REUSE_MS) },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (reusable?.checkoutUrl) {
      return { success: false, orderId: order.id, status: 'PENDING_PAYMENT', redirectUrl: reusable.checkoutUrl };
    }

    // One link at a time per order (a double click must not open two links).
    const claim = await this.prisma.order.updateMany({
      where: {
        id: order.id,
        status: 'PENDING_PAYMENT',
        OR: [{ paymentClaimedAt: null }, { paymentClaimedAt: { lt: new Date(now.getTime() - PAYMENT_CLAIM_TTL_MS) } }],
      },
      data: { paymentClaimedAt: now },
    });
    if (claim.count === 0) {
      const latest = await this.prisma.order.findUnique({ where: { id: order.id } });
      if (latest && latest.status !== 'PENDING_PAYMENT') return this.alreadyProcessed(latest);
      throw new ConflictException('Payment already in progress');
    }

    const attempt = await this.prisma.paymentAttempt.create({
      data: {
        orderId: order.id,
        provider: provider.name,
        amount: order.total.toString(),
        currency: PAYMENT_CURRENCY,
        ipAddress: ipAddress?.slice(0, 64),
        installments,
      },
    });
    const total = Number(order.total.toString());
    try {
      const link = await provider.createHostedPayment({
        orderId: order.id,
        orderNumber: order.orderNumber,
        amount: total,
        fullName: (order.recipientName ?? '').trim(),
        phone: growPhone(order.phone),
        email: order.customerEmail,
        successUrl: this.hostedReturnUrl(order.id, order.locale),
        notifyUrl: this.hostedNotifyUrl(),
        installments,
        productImageUrl: await this.hostedProductImage(order.id),
      });
      await this.prisma.$transaction([
        this.prisma.paymentAttempt.update({
          where: { id: attempt.id },
          data: { providerRef: link.processId, providerToken: link.processToken || null, checkoutUrl: link.url },
        }),
        this.prisma.order.updateMany({ where: { id: order.id }, data: { paymentClaimedAt: null } }),
      ]);
      return { success: false, orderId: order.id, status: 'PENDING_PAYMENT', redirectUrl: link.url };
    } catch (err) {
      this.logger.error(`payment link for order ${order.orderNumber} failed: ${(err as Error)?.message}`);
      await this.prisma.$transaction([
        this.prisma.paymentAttempt.update({
          where: { id: attempt.id },
          data: { status: 'FAILED', error: `LINK_FAILED: ${(err as Error)?.message ?? 'unknown'}`.slice(0, 500) },
        }),
        this.prisma.order.updateMany({ where: { id: order.id }, data: { paymentClaimedAt: null } }),
      ]);
      throw shopUnavailable('PAYMENT_LINK_UNAVAILABLE', 'The payment page could not be opened. Please try again in a minute.');
    }
  }

  /**
   * Payments the shopper chose on our page for a hosted link: 1 unless the
   * order reaches PAYMENT_INSTALLMENTS_MIN_TOTAL, then up to PAYMENT_INSTALLMENTS_MAX.
   */
  private hostedInstallments(input: PayDto, total: number): number {
    const requested = input.installments ?? 1;
    if (requested === 1) return 1;
    if (total < installmentsMinTotal() || requested > installmentsMax()) {
      throw new BadRequestException('Installments are not available for this payment');
    }
    return requested;
  }

  /** The first ordered item's photo for the payment page; the store logo when it has none (e.g. a test product). */
  private async hostedProductImage(orderId: string): Promise<string> {
    const first = await this.prisma.orderItem.findFirst({
      where: { orderId },
      orderBy: { createdAt: 'asc' },
      include: { variant: ITEM_IMAGES_SELECT },
    });
    const photo = first ? itemImage(first.variant?.product?.images, first.color) : null;
    return photo && photo.startsWith('https://') ? photo : logoUrl(getConfig().clientUrl);
  }

  /** Storefront page the shopper returns to after paying (shows "confirming your payment" until the notice lands). */
  private hostedReturnUrl(orderId: string, locale: string): string {
    const prefix = locale === 'he' ? '/he' : '';
    return `${getConfig().clientUrl}${prefix}/checkout/payment/${encodeURIComponent(orderId)}?returned=1`;
  }

  private hostedNotifyUrl(): string {
    const origin = (process.env.SERVER_URL || process.env.BETTER_AUTH_URL || 'http://localhost:8000').replace(/\/+$/, '');
    return `${origin}/v1/payment/grow/notify`;
  }

  /**
   * Grow's payment notice (POST /payment/grow/notify). The order is confirmed
   * only when all of these hold:
   *  - the notice names a payment link we created (process id), with the
   *    same process token when Grow sends one, for the same order;
   *  - the amount equals the stored order total;
   *  - Grow approves the transaction (through Make). A forged notice has no
   *    real transaction, so Grow refuses it.
   * Duplicates are harmless: the transaction id is recorded on the order and a
   * second notice for it changes nothing. Money that arrives for an order that
   * can no longer take it (paid twice, cancelled and out of stock) becomes a
   * pending Refund for the Admin.
   */
  async handleGrowNotice(body: unknown): Promise<GrowNoticeResult> {
    const provider = this.provider;
    if (!(provider instanceof MakeGrowPaymentProvider)) return { outcome: 'ignored' };
    const notice = parseGrowNotification(body);
    if (!notice) {
      this.logger.warn(`Grow notice without a transaction id; fields: ${fieldNames(body)}`);
      return { outcome: 'ignored' };
    }
    const tag = `Grow transaction ${notice.transactionId}`;

    const attempt = notice.processId
      ? await this.prisma.paymentAttempt.findFirst({
          where: { provider: provider.name, providerRef: notice.processId },
          include: { order: true },
        })
      : null;
    if (!attempt) {
      this.logger.error(`${tag}: no payment link of ours matches process ${notice.processId ?? '(none)'}; fields: ${fieldNames(body)}`);
      return { outcome: 'ignored' };
    }
    const order = attempt.order;
    if (notice.orderId && notice.orderId !== order.id) {
      this.logger.error(`${tag}: notice names order ${notice.orderId} but process ${notice.processId} belongs to ${order.id}`);
      return { outcome: 'ignored' };
    }
    if (attempt.providerToken && notice.processToken && !sameSecret(attempt.providerToken, notice.processToken)) {
      this.logger.error(`${tag}: process token mismatch for order ${order.orderNumber}`);
      return { outcome: 'ignored' };
    }
    if (!notice.success) {
      this.logger.warn(`${tag}: notice for order ${order.orderNumber} is not a completed payment`);
      return { outcome: 'ignored' };
    }
    if (order.paymentRef === notice.transactionId) return { outcome: 'duplicate' };
    const reused = await this.prisma.order.findFirst({ where: { paymentRef: notice.transactionId }, select: { id: true } });
    if (reused) {
      this.logger.error(`${tag}: already recorded on order ${reused.id}; ignoring notice for ${order.id}`);
      return { outcome: 'ignored' };
    }
    const amountMatches = notice.sum !== null && Math.round(Number(order.total) * 100) === Math.round(notice.sum * 100);
    if (!amountMatches) {
      this.logger.error(`${tag}: amount ${notice.sum} does not match order ${order.orderNumber} total ${order.total.toString()}`);
      await this.prisma.paymentAttempt.update({
        where: { id: attempt.id },
        data: { error: `AMOUNT_MISMATCH: notice ${notice.sum}, order ${order.total.toString()}` },
      });
      return { outcome: 'ignored' };
    }

    let approved: boolean;
    try {
      approved = await provider.approve(notice);
    } catch (err) {
      // Make unreachable: let Grow send the notice again.
      this.logger.error(`${tag}: approval call failed, asking Grow to retry: ${(err as Error)?.message}`);
      return { retry: true };
    }
    if (!approved) {
      await this.prisma.paymentAttempt.update({ where: { id: attempt.id }, data: { error: `NOT_APPROVED: ${notice.transactionId}` } });
      return { outcome: 'ignored' };
    }

    const details: PaymentDetails = {
      paymentMethod: notice.method,
      paymentInstallments: notice.method === 'card' ? (notice.installments ?? 1) : null,
      cardBrand: notice.method === 'card' || notice.method === 'apple_pay' ? notice.cardBrand : null,
      cardLast4: notice.method === 'card' || notice.method === 'apple_pay' ? notice.cardSuffix : null,
    };

    if (order.status === 'CANCELLED' && (await this.orders.reviveExpiredOrder(order.id))) {
      this.logger.warn(`${tag}: order ${order.orderNumber} had expired unpaid and was restored by its payment`);
    }

    if (await this.confirmHosted(order.id, attempt.id, notice.transactionId!, details)) {
      await this.notifyConfirmed(order.id);
      return { outcome: 'confirmed' };
    }
    const latest = await this.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    if (latest.paymentRef === notice.transactionId) return { outcome: 'duplicate' };

    // Money moved for an order that cannot take it (paid twice, or cancelled and its stock is gone).
    this.logger.error(`${tag}: order ${order.orderNumber} is ${latest.status}; recording a pending refund`);
    await this.prisma.paymentAttempt.update({
      where: { id: attempt.id },
      data: { status: 'SUCCEEDED', error: `REFUND_NEEDED: transaction ${notice.transactionId} on a ${latest.status} order` },
    });
    await this.refunds.refundLateCharge(order.id, order.total, notice.transactionId!);
    return { outcome: 'refund_pending' };
  }

  /** PENDING_PAYMENT -> CONFIRMED for a hosted payment; the attempt keeps its process id for lookups. */
  private async confirmHosted(orderId: string, attemptId: string, transactionId: string, details: PaymentDetails): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.order.updateMany({
        where: { id: orderId, status: 'PENDING_PAYMENT' },
        data: { status: 'CONFIRMED', paymentRef: transactionId, paymentClaimedAt: null, paidAt: new Date(), ...details },
      });
      if (updated.count === 1) {
        await tx.paymentAttempt.update({ where: { id: attemptId }, data: { status: 'SUCCEEDED', error: null } });
        await recordStatusEvent(tx, orderId, 'PENDING_PAYMENT', 'CONFIRMED', null);
      }
      return updated.count === 1;
    });
  }

  /** Provider name and mode for the storefront's payment page. */
  config(): PaymentConfig {
    const hosted = isHostedProvider(this.provider);
    return {
      enabled: paymentsEnabled(),
      provider: this.provider.name,
      testMode: this.simulationEnabled(),
      methods: ['card', 'bit', 'apple_pay'],
      installments: { max: hosted ? installmentsMax() : MAX_INSTALLMENTS, minTotal: installmentsMinTotal() },
      hosted,
    };
  }

  /**
   * Test cards (`simulation`) are honoured only while a test-mode provider
   * (the mock) is bound, and never in production — even a staging deploy
   * that runs the mock with NODE_ENV=production gets plain "always succeeds".
   */
  simulationEnabled(): boolean {
    return this.provider.testMode === true && process.env.NODE_ENV !== 'production';
  }

  /** Admin: how an order was paid plus every provider attempt, newest first. */
  async paymentsForAdmin(orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        status: true,
        paymentRef: true,
        paidAt: true,
        paymentMethod: true,
        paymentInstallments: true,
        cardBrand: true,
        cardLast4: true,
        paymentAttempts: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            provider: true,
            status: true,
            amount: true,
            currency: true,
            providerRef: true,
            error: true,
            createdAt: true,
          },
        },
      },
    });
    if (!order) throw new NotFoundException('Order not found');
    const { paymentAttempts, ...rest } = order;
    return { ...rest, attempts: paymentAttempts };
  }

  /**
   * Validates what the payment page asked for. Installments only apply to
   * card payments at or above the configured minimum.
   */
  private validateRequest(input: PayDto, total: number): PaymentRequest {
    if (input.simulation && !this.simulationEnabled()) {
      throw new BadRequestException('Payment simulation is not available');
    }
    const method = input.method ?? null;
    const installments = input.installments ?? 1;
    if (installments > 1 && (method !== 'card' || total < installmentsMinTotal())) {
      throw new BadRequestException('Installments are not available for this payment');
    }
    // Older clients (and API users) send no details: nothing is recorded.
    if (!method) return { method: null, installments: null };
    return { method, installments: method === 'card' ? installments : null };
  }

  /**
   * What gets stored on the order: the provider's own report. Card brand and
   * last four are never taken from the browser; only the method/installments
   * the shopper chose fill in what a provider does not echo back.
   */
  private storedDetails(requested: PaymentRequest, result: PaymentResult): PaymentDetails {
    const reported = result.details ?? {};
    const method = reported.method ?? requested.method;
    const card = method === 'card' || (method === 'apple_pay' && !!reported.cardLast4);
    return {
      paymentMethod: method,
      paymentInstallments: method === 'card' ? (reported.installments ?? requested.installments) : null,
      cardBrand: card ? (reported.cardBrand ?? null) : null,
      cardLast4: card ? (reported.cardLast4 ?? null) : null,
    };
  }

  /** Conditional PENDING_PAYMENT -> CONFIRMED transition, in one transaction. `actorEmail` null = system (webhook). */
  private async confirmPaid(
    orderId: string,
    attemptId: string,
    providerRef: string,
    actorEmail: string | null,
    details?: PaymentDetails,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.order.updateMany({
        where: { id: orderId, status: 'PENDING_PAYMENT' },
        data: { status: 'CONFIRMED', paymentRef: providerRef, paymentClaimedAt: null, paidAt: new Date(), ...details },
      });
      await tx.paymentAttempt.update({
        where: { id: attemptId },
        data: { status: 'SUCCEEDED', providerRef },
      });
      if (updated.count === 1) await recordStatusEvent(tx, orderId, 'PENDING_PAYMENT', 'CONFIRMED', actorEmail);
      return updated.count === 1;
    });
  }

  private alreadyProcessed(order: { id: string; status: string; paymentRef: string | null }): ChargeResponse {
    const paidStatuses = ['CONFIRMED', 'PROCESSING', 'SHIPPED', 'DELIVERED'];
    if (paidStatuses.includes(order.status) && order.paymentRef) {
      return { success: true, orderId: order.id, status: order.status, transactionId: order.paymentRef, alreadyPaid: true };
    }
    throw shopConflict('ORDER_NOT_PAYABLE', 'Order is not awaiting payment');
  }

  private async notifyConfirmed(orderId: string) {
    try {
      const order = await this.prisma.order.findUnique({ where: { id: orderId } });
      if (!order) return;
      await this.notifier.orderConfirmed({
        orderId: order.id,
        orderNumber: order.orderNumber,
        customerEmail: order.customerEmail,
        userId: order.userId,
        total: order.total.toString(),
        currency: PAYMENT_CURRENCY,
      });
    } catch (err) {
      this.logger.error(`order notifier failed for ${orderId}: ${(err as Error)?.message}`);
    }
  }
}

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Field names only (no values: they hold personal data), to help map an unexpected notice. */
function fieldNames(body: unknown, prefix = ''): string {
  if (!body || typeof body !== 'object') return '(none)';
  return Object.entries(body as Record<string, unknown>)
    .map(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? fieldNames(v, `${prefix}${k}.`) : `${prefix}${k}`))
    .join(', ')
    .slice(0, 1000);
}
