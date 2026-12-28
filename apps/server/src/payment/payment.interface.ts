/**
 * How the money was actually taken, as reported by the provider. This (not
 * anything the browser sent) is what gets stored on the order.
 */
export interface PaymentResultDetails {
  method?: PaymentMethod;
  installments?: number;
  cardBrand?: string;
  cardLast4?: string;
}

export interface PaymentResult {
  success: boolean;
  transactionId: string;
  details?: PaymentResultDetails;
  error?: string;
  /**
   * Stable, machine-readable decline reason (e.g. "card_declined",
   * "insufficient_funds") the storefront can translate. Real providers map
   * their own codes onto these.
   */
  errorCode?: PaymentDeclineCode;
}

/** How the shopper paid. Stored on the order as `paymentMethod`. */
export const PAYMENT_METHODS = ['card', 'bit', 'apple_pay'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

/** Card brands we display; anything else is rejected by the DTO. */
export const CARD_BRANDS = ['visa', 'mastercard', 'amex', 'isracard', 'diners'] as const;
export type CardBrand = (typeof CARD_BRANDS)[number];

/**
 * Outcome the mock provider should produce (test cards on the mock hosted
 * payment page). Only honoured while a test-mode provider is bound outside
 * production; see PaymentService.simulationEnabled().
 */
export const PAYMENT_SIMULATIONS = ['success', 'decline', 'insufficient_funds', '3ds'] as const;
export type PaymentSimulation = (typeof PAYMENT_SIMULATIONS)[number];

export type PaymentDeclineCode = 'card_declined' | 'insufficient_funds' | 'provider_error' | 'declined';

export interface PaymentChargeParams {
  amount: number;
  currency: string;
  orderId: string;
  customerEmail: string;
  idempotencyKey: string;
  cardToken?: string;
  method?: PaymentMethod;
  installments?: number;
  /** Test-mode providers only; never forwarded when simulation is disabled. */
  simulation?: PaymentSimulation;
  /**
   * Brand / last four the payment page displays. Only forwarded to test-mode
   * providers, which have no card processor to report them; real providers
   * return the truth in `PaymentResult.details`.
   */
  displayHint?: { cardBrand?: string; cardLast4?: string };
}

export interface PaymentProvider {
  /** Stable identifier recorded on every PaymentAttempt (e.g. "mock"). */
  readonly name: string;

  /**
   * True for providers that move no money (the mock). Enables the storefront's
   * test banner and test cards, and the `simulation` parameter.
   */
  readonly testMode?: boolean;

  /**
   * Charge the customer. `amount` always comes from the server-side order
   * total, never from the client. `idempotencyKey` is the PaymentAttempt id:
   * real providers must forward it so a retried HTTP call cannot double-charge.
   * Raw card data never reaches this server: a real hosted-page / tokenised
   * integration passes an opaque `cardToken`.
   */
  charge(params: PaymentChargeParams): Promise<PaymentResult>;

  refund(transactionId: string, amount?: number): Promise<PaymentResult>;
}

/** What a hosted payment page needs to open for one order. All of it comes from the stored order. */
export interface HostedPaymentParams {
  orderId: string;
  orderNumber: string;
  /** Major units (₪149.90 -> 149.9), the server-side order total. */
  amount: number;
  fullName: string;
  /** Israeli mobile, digits only (05XXXXXXXX), or '' when the order has none usable. */
  phone: string;
  email: string;
  /** Where the shopper lands after paying. */
  successUrl: string;
  /** Where the provider reports the payment (server to server). */
  notifyUrl: string;
  /** Number of payments the shopper chose on our payment page (1 = a single payment). */
  installments: number;
  /** https photo shown beside the product line on the payment page (the first item's, else the store logo). */
  productImageUrl: string;
}

export interface HostedPaymentLink {
  url: string;
  /** Provider's id for this payment link; must match the payment notice. */
  processId: string;
  /** Provider's secret for this payment link; must match the payment notice when it carries one. */
  processToken: string;
}

/**
 * A provider whose payment happens on its own page: the shopper is sent to
 * `createHostedPayment().url`, and the provider reports the result to our
 * server. `charge()` is not used for these.
 */
export interface HostedPaymentProvider extends PaymentProvider {
  readonly hosted: true;
  createHostedPayment(params: HostedPaymentParams): Promise<HostedPaymentLink>;
}

export function isHostedProvider(provider: PaymentProvider): provider is HostedPaymentProvider {
  return (provider as Partial<HostedPaymentProvider>).hosted === true;
}

export const PAYMENT_PROVIDER = 'PAYMENT_PROVIDER';
