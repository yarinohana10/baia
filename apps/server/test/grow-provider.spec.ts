import { growPhone, isGrowFullName, parseGrowNotification, parseLinkResponse } from '../src/payment/grow/make-grow.provider';
import { growConfigFromEnv } from '../src/payment/grow/grow-config';

describe('Grow via Make: parsing and settings', () => {
  it('reads the create-link scenario response, Grow-hosted https links only', () => {
    expect(parseLinkResponse({ url: 'https://pay.grow.link/abc', processId: 123, processToken: 'tok' })).toEqual({
      url: 'https://pay.grow.link/abc',
      processId: '123',
      processToken: 'tok',
    });
    expect(parseLinkResponse({ data: { url: 'https://sandbox.grow.link/x', processId: '9' } })?.processId).toBe('9');
    expect(parseLinkResponse({ url: 'https://evil.example/abc', processId: '1' })).toBeNull();
    expect(parseLinkResponse({ url: 'http://pay.grow.link/abc', processId: '1' })).toBeNull();
    expect(parseLinkResponse({ url: 'https://pay.grow.link/abc' })).toBeNull();
    expect(parseLinkResponse('Accepted')).toBeNull();
  });

  it('matches payment-link notices by paymentLinkProcessId, not Grow\'s internal processId', () => {
    const n = parseGrowNotification({
      status: '1',
      data: { transactionId: '92429059', processId: '39601639', processToken: 'internal', paymentLinkProcessId: '4533718', paymentLinkProcessToken: 'ours', sum: '1' },
    });
    expect(n).toMatchObject({ processId: '4533718', processToken: 'ours' });
  });

  it('reads Grow notices, nested or flat', () => {
    const nested = parseGrowNotification({
      status: '1',
      data: {
        transactionId: '777',
        processId: '55',
        processToken: 'pt',
        sum: '149.90',
        paymentsNum: '3',
        transactionTypeId: '6',
        cardSuffix: '1234',
        customFields: { cField1: 'order-1' },
      },
    });
    expect(nested).toMatchObject({ transactionId: '777', processId: '55', sum: 149.9, installments: 3, method: 'bit', orderId: 'order-1' });
    expect(nested?.success).toBe(true);

    const flat = parseGrowNotification({ transactionId: '8', processId: '1', sum: 10, transactionTypeId: 13, cardBrand: 'MasterCard' });
    expect(flat).toMatchObject({ method: 'apple_pay', cardBrand: 'mastercard', sum: 10 });

    expect(parseGrowNotification({ status: '0', data: { transactionId: '1' } })?.success).toBe(false);
    expect(parseGrowNotification({ data: {} })).toBeNull();
    expect(parseGrowNotification(null)).toBeNull();
  });

  it("applies Grow's full-name rule", () => {
    expect(isGrowFullName('Dana Levi')).toBe(true);
    expect(isGrowFullName('ירין')).toBe(false);
    expect(isGrowFullName('Dana L')).toBe(false);
    expect(isGrowFullName('  ')).toBe(false);
  });

  it('formats Israeli mobiles the way Grow wants them', () => {
    expect(growPhone('050-1234567')).toBe('0501234567');
    expect(growPhone('+972 52 123 4567')).toBe('0521234567');
    expect(growPhone('03-1234567')).toBe('');
    expect(growPhone(null)).toBe('');
  });

  it('refuses to boot with missing or unsafe Make settings', () => {
    expect(() => growConfigFromEnv({})).toThrow(/GROW_MAKE_CREATE_LINK_URL[\s\S]*GROW_MAKE_APPROVE_URL[\s\S]*GROW_MAKE_SECRET/);
    expect(() =>
      growConfigFromEnv({
        GROW_MAKE_CREATE_LINK_URL: 'https://evil.example/hook',
        GROW_MAKE_APPROVE_URL: 'https://hook.eu1.make.com/b',
        GROW_MAKE_SECRET: 'x'.repeat(40),
      }),
    ).toThrow(/GROW_MAKE_CREATE_LINK_URL must be/);
    const cfg = growConfigFromEnv({
      GROW_MAKE_CREATE_LINK_URL: 'https://hook.eu1.make.com/a',
      GROW_MAKE_APPROVE_URL: 'https://hook.eu1.make.com/b',
      GROW_MAKE_SECRET: 'x'.repeat(40),
    });
    expect(cfg).toMatchObject({ vatType: 3, transactionTypes: [1, 6, 13], businessName: 'BAIA' });
  });
});
