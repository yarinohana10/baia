import { createTestApp, resetDb, seedCatalog, SHIPPING, type TestApp } from './app';
import { MakeGrowPaymentProvider, type GrowNotification } from '../../src/payment/grow/make-grow.provider';
import type { HostedPaymentLink, HostedPaymentParams } from '../../src/payment/payment.interface';

/** Grow via Make, with both Make scenarios stubbed. */
class FakeGrow extends MakeGrowPaymentProvider {
  links: HostedPaymentParams[] = [];
  approvals: GrowNotification[] = [];
  failLinks = false;
  approveResult: boolean | 'throw' = true;

  constructor() {
    super({
      createLinkUrl: 'https://hook.eu1.make.com/create',
      approveUrl: 'https://hook.eu1.make.com/approve',
      secret: 's'.repeat(40),
      businessName: 'BAIA',
      vatType: 3,
      transactionTypes: [1, 6, 13],
      timeoutMs: 1000,
    });
  }

  async createHostedPayment(params: HostedPaymentParams): Promise<HostedPaymentLink> {
    if (this.failLinks) throw new Error('Make is down');
    this.links.push(params);
    const n = this.links.length;
    return { url: `https://pay.grow.link/link-${n}`, processId: `p-${n}-${Date.now()}`, processToken: `tok-${n}` };
  }

  async approve(n: GrowNotification): Promise<boolean> {
    this.approvals.push(n);
    if (this.approveResult === 'throw') throw new Error('Make is down');
    return this.approveResult;
  }

  reset() {
    this.links = [];
    this.approvals = [];
    this.failLinks = false;
    this.approveResult = true;
  }
}

describe('Grow via Make: hosted payment link and payment notice (e2e)', () => {
  let t: TestApp;
  const grow = new FakeGrow();
  let catalog: Awaited<ReturnType<typeof seedCatalog>>;

  beforeAll(async () => {
    t = await createTestApp({ provider: grow });
  });
  afterAll(async () => t.close());
  beforeEach(async () => {
    await resetDb(t.prisma);
    grow.reset();
    catalog = await seedCatalog(t.prisma);
  });

  async function guestOrder(quantity = 2) {
    const guest = t.agent();
    await guest.post('/v1/cart/items').send({ variantId: catalog.inStock.id, quantity }).expect(201);
    const res = await guest.post('/v1/orders').send({ ...SHIPPING, customerEmail: 'g@example.test' }).expect(201);
    return { order: res.body as { id: string; total: string; orderNumber: string }, token: res.body.accessToken as string };
  }

  const pay = (orderId: string, token: string, body: Record<string, unknown> = {}) =>
    t.http().post(`/v1/orders/${orderId}/pay`).set('X-Order-Token', token).send(body);

  async function linkFor(orderId: string, token: string) {
    const res = await pay(orderId, token).expect(200);
    const attempt = await t.prisma.paymentAttempt.findFirstOrThrow({ where: { orderId }, orderBy: { createdAt: 'desc' } });
    return { url: res.body.redirectUrl as string, attempt };
  }

  /** Grow's notice as form fields (data[...] nested), the way Grow posts it. */
  function notify(fields: Record<string, string>) {
    const req = t.http().post('/v1/payment/grow/notify').type('form');
    return req.send(fields);
  }

  const notice = (attempt: { providerRef: string | null; providerToken: string | null; orderId: string }, sum: string, extra: Record<string, string> = {}) => ({
    status: '1',
    'data[transactionId]': extra.transactionId ?? `tx-${attempt.providerRef}`,
    'data[transactionToken]': 'ttok',
    // As Grow sends them: its own process id/token plus the payment link's.
    'data[processId]': '39601639',
    'data[processToken]': 'grow-internal',
    'data[paymentLinkProcessId]': attempt.providerRef ?? '',
    'data[paymentLinkProcessToken]': extra.processToken ?? attempt.providerToken ?? '',
    'data[sum]': sum,
    'data[paymentsNum]': '1',
    'data[transactionTypeId]': '1',
    'data[cardSuffix]': '4242',
    'data[cardBrand]': 'Visa',
    'data[customFields][cField1]': attempt.orderId,
  });

  it('opens a Grow link from the stored order and reuses it on a second click', async () => {
    const { order, token } = await guestOrder();
    const first = await linkFor(order.id, token);
    expect(first.url).toBe('https://pay.grow.link/link-1');
    expect(grow.links[0]).toMatchObject({
      orderId: order.id,
      amount: Number(order.total),
      fullName: 'Dana Levi',
      phone: '0501234567',
      email: 'g@example.test',
      installments: 1,
    });
    expect(grow.links[0].successUrl).toBe(`http://localhost:3999/he/checkout/payment/${order.id}?returned=1`);
    expect(grow.links[0].notifyUrl).toBe('http://localhost:8999/v1/payment/grow/notify');
    // The test product has no photo: the store logo stands in.
    expect(grow.links[0].productImageUrl).toBe('http://localhost:3999/email/baia-logo.png');

    const again = await linkFor(order.id, token);
    expect(again.url).toBe(first.url);
    expect(grow.links).toHaveLength(1);
    const row = await t.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(row.status).toBe('PENDING_PAYMENT');
  });

  it('passes the chosen number of payments from ₪300, and opens a new link when the choice changes', async () => {
    const small = await guestOrder(1);
    await pay(small.order.id, small.token, { installments: 3 }).expect(400);

    const big = await guestOrder(4);
    expect(Number(big.order.total)).toBeGreaterThanOrEqual(300);
    await pay(big.order.id, big.token, { installments: 4 }).expect(400);
    const three = await pay(big.order.id, big.token, { installments: 3 }).expect(200);
    expect(grow.links.at(-1)?.installments).toBe(3);
    const again = await pay(big.order.id, big.token, { installments: 3 }).expect(200);
    expect(again.body.redirectUrl).toBe(three.body.redirectUrl);
    const single = await pay(big.order.id, big.token).expect(200);
    expect(single.body.redirectUrl).not.toBe(three.body.redirectUrl);
    expect(grow.links.at(-1)?.installments).toBe(1);
  });

  it('asks for a first and last name when the order has a single name (Grow rejects it)', async () => {
    const guest = t.agent();
    await guest.post('/v1/cart/items').send({ variantId: catalog.inStock.id, quantity: 1 }).expect(201);
    // Checkout now requires a full name; orders placed before that rule can still hold a single one.
    await guest.post('/v1/orders').send({ ...SHIPPING, recipientName: 'ירין', customerEmail: 'g@example.test' }).expect(400);
    const res = await guest.post('/v1/orders').send({ ...SHIPPING, customerEmail: 'g@example.test' }).expect(201);
    const { id, accessToken } = res.body;
    await t.prisma.order.update({ where: { id }, data: { recipientName: 'ירין' } });
    const refused = await pay(id, accessToken).expect(400);
    expect(refused.body.code).toBe('FULL_NAME_REQUIRED');
    await pay(id, accessToken, { fullName: 'ירין' }).expect(400);
    expect(grow.links).toHaveLength(0);
    await pay(id, accessToken, { fullName: '  ירין   אוחנה ' }).expect(200);
    expect(grow.links[0].fullName).toBe('ירין אוחנה');
  });

  it('says "try again" when Make is down, and the order stays unpaid', async () => {
    const { order, token } = await guestOrder();
    grow.failLinks = true;
    const res = await pay(order.id, token).expect(503);
    expect(res.body.code).toBe('PAYMENT_LINK_UNAVAILABLE');
    const row = await t.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(row.status).toBe('PENDING_PAYMENT');
    expect(row.paymentClaimedAt).toBeNull();
    grow.failLinks = false;
    await linkFor(order.id, token);
  });

  it('confirms the order from a genuine notice, once', async () => {
    const { order, token } = await guestOrder();
    const { attempt } = await linkFor(order.id, token);
    await notify(notice(attempt, order.total)).expect(200);

    const row = await t.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(row).toMatchObject({ status: 'CONFIRMED', paymentRef: `tx-${attempt.providerRef}`, paymentMethod: 'card', cardLast4: '4242', cardBrand: 'visa', paymentInstallments: 1 });
    expect(grow.approvals).toHaveLength(1);

    // Grow's resend of the same notice changes nothing.
    await notify(notice(attempt, order.total)).expect(200);
    expect(grow.approvals).toHaveLength(1);
    expect(await t.prisma.refund.count()).toBe(0);
  });

  it('ignores a notice with the wrong amount, an unknown link or a wrong token', async () => {
    const { order, token } = await guestOrder();
    const { attempt } = await linkFor(order.id, token);
    await notify(notice(attempt, '1')).expect(200);
    await notify(notice({ ...attempt, providerRef: 'not-ours' }, order.total)).expect(200);
    await notify(notice(attempt, order.total, { processToken: 'forged' })).expect(200);
    expect(grow.approvals).toHaveLength(0);
    const row = await t.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(row.status).toBe('PENDING_PAYMENT');
  });

  it('does not confirm when Grow refuses the approval (forged notice)', async () => {
    const { order, token } = await guestOrder();
    const { attempt } = await linkFor(order.id, token);
    grow.approveResult = false;
    await notify(notice(attempt, order.total)).expect(200);
    const row = await t.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(row.status).toBe('PENDING_PAYMENT');
  });

  it('asks Grow to resend when Make cannot approve, then confirms on the resend', async () => {
    const { order, token } = await guestOrder();
    const { attempt } = await linkFor(order.id, token);
    grow.approveResult = 'throw';
    await notify(notice(attempt, order.total)).expect(503);
    expect((await t.prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('PENDING_PAYMENT');
    grow.approveResult = true;
    await notify(notice(attempt, order.total)).expect(200);
    expect((await t.prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('CONFIRMED');
  });

  it('records a pending refund when the same order is paid twice', async () => {
    const { order, token } = await guestOrder();
    const { attempt } = await linkFor(order.id, token);
    await notify(notice(attempt, order.total)).expect(200);
    await notify(notice(attempt, order.total, { transactionId: 'second-payment' })).expect(200);
    const refunds = await t.prisma.refund.findMany({ where: { orderId: order.id } });
    expect(refunds).toHaveLength(1);
    expect(refunds[0].status).toBe('PENDING');
    expect((await t.prisma.order.findUniqueOrThrow({ where: { id: order.id } })).paymentRef).toBe(`tx-${attempt.providerRef}`);
  });

  it('keeps an order whose payment link is fresh out of the abandoned-order sweep', async () => {
    const { order, token } = await guestOrder();
    await linkFor(order.id, token);
    const { OrdersService } = await import('../../src/orders/orders.service');
    const released = await t.app.get(OrdersService).releaseExpiredPendingOrders(0, new Date(Date.now() + 1000));
    expect(released).toBe(0);
    expect((await t.prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('PENDING_PAYMENT');
  });

  async function expireOrder(orderId: string) {
    // Age the link past the hold, then let the sweeper cancel the order as abandoned.
    await t.prisma.paymentAttempt.updateMany({ where: { orderId }, data: { createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000) } });
    const { OrdersService } = await import('../../src/orders/orders.service');
    await t.app.get(OrdersService).releaseExpiredPendingOrders(0, new Date(Date.now() + 1000));
    expect((await t.prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe('CANCELLED');
  }

  it('restores an expired order when its payment arrives late and the stock is still there', async () => {
    const { order, token } = await guestOrder(2);
    const { attempt } = await linkFor(order.id, token);
    await expireOrder(order.id);
    expect((await t.prisma.productVariant.findUniqueOrThrow({ where: { id: catalog.inStock.id } })).stockQuantity).toBe(5);

    await notify(notice(attempt, order.total)).expect(200);
    expect((await t.prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('CONFIRMED');
    expect((await t.prisma.productVariant.findUniqueOrThrow({ where: { id: catalog.inStock.id } })).stockQuantity).toBe(3);
    expect(await t.prisma.refund.count()).toBe(0);
  });

  it('records a pending refund when a late payment finds the stock gone', async () => {
    const { order, token } = await guestOrder(2);
    const { attempt } = await linkFor(order.id, token);
    await expireOrder(order.id);
    await t.prisma.productVariant.update({ where: { id: catalog.inStock.id }, data: { stockQuantity: 1 } });

    await notify(notice(attempt, order.total)).expect(200);
    expect((await t.prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('CANCELLED');
    expect((await t.prisma.productVariant.findUniqueOrThrow({ where: { id: catalog.inStock.id } })).stockQuantity).toBe(1);
    const refunds = await t.prisma.refund.findMany({ where: { orderId: order.id } });
    expect(refunds.map((r) => r.status)).toEqual(['PENDING']);
  });

  it('tells the storefront to use the hosted page', async () => {
    const res = await t.http().get('/v1/payment/config').expect(200);
    expect(res.body).toMatchObject({ provider: 'grow', hosted: true, testMode: false, installments: { max: 3, minTotal: 300 } });
  });
});
