import type { MakeGrowConfig } from './make-grow.provider';

type Env = Record<string, string | undefined>;

const GROW_METHOD_CODES: Record<string, number> = { card: 1, bit: 6, apple_pay: 13, google_pay: 14 };

/** GROW_MAKE_* settings; throws with every problem listed so a bad deploy fails at boot, not at checkout. */
export function growConfigFromEnv(env: Env = process.env): MakeGrowConfig {
  const errors: string[] = [];
  const makeUrl = (name: string) => {
    const raw = env[name]?.trim();
    if (!raw) {
      errors.push(`${name} is required when PAYMENT_PROVIDER=grow (the Make scenario's webhook address).`);
      return '';
    }
    try {
      const u = new URL(raw);
      if (u.protocol !== 'https:' || !/(^|\.)make\.com$/i.test(u.hostname)) throw new Error();
      return u.toString();
    } catch {
      errors.push(`${name} must be an https://hook.<zone>.make.com/... webhook address.`);
      return '';
    }
  };
  const createLinkUrl = makeUrl('GROW_MAKE_CREATE_LINK_URL');
  const approveUrl = makeUrl('GROW_MAKE_APPROVE_URL');
  const secret = env.GROW_MAKE_SECRET?.trim() ?? '';
  if (secret.length < 32) errors.push('GROW_MAKE_SECRET must be at least 32 characters (the key each Make scenario filter checks).');

  const vatRaw = (env.GROW_VAT_TYPE ?? 'exempt').trim().toLowerCase();
  if (!['exempt', 'registered'].includes(vatRaw)) errors.push('GROW_VAT_TYPE must be "exempt" (osek patur) or "registered" (osek murshe / company).');

  const methods = (env.GROW_PAYMENT_METHODS ?? 'card,bit,apple_pay')
    .split(',')
    .map((m) => m.trim().toLowerCase())
    .filter(Boolean);
  const unknown = methods.filter((m) => !(m in GROW_METHOD_CODES));
  if (unknown.length || !methods.length) {
    errors.push(`GROW_PAYMENT_METHODS must list some of ${Object.keys(GROW_METHOD_CODES).join(', ')} (got "${env.GROW_PAYMENT_METHODS}").`);
  }

  if (errors.length) throw new Error(`Grow payment settings are invalid:\n - ${errors.join('\n - ')}`);
  return {
    createLinkUrl,
    approveUrl,
    secret,
    businessName: env.GROW_BUSINESS_NAME?.trim() || 'BAIA',
    vatType: vatRaw === 'registered' ? 1 : 3,
    transactionTypes: methods.map((m) => GROW_METHOD_CODES[m]),
    timeoutMs: Number(env.GROW_MAKE_TIMEOUT_MS) > 0 ? Number(env.GROW_MAKE_TIMEOUT_MS) : 20_000,
  };
}
