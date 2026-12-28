'use client';

import { useReducer } from 'react';
import { useLocale } from 'next-intl';
import { useRouter } from '@/i18n/navigation';
import { api } from '@/lib/api';
import { orderPageHref } from '@/lib/orders';
import { isProviderPaymentUrl, type HostedPayResponse, type PayRequest } from '@/lib/payment';
import { initialPaymentState, payFailure, paymentReducer } from './paymentState';

/**
 * Paying an order: POST /orders/:id/pay (guests
 * also send their token; the order cookie works too), then on to the order
 * page. Declines keep the order and reset the card form for another card.
 * With a hosted provider (Grow) the answer is the provider's payment page,
 * and the browser goes there instead.
 */
export function usePayment({
  orderId,
  guestToken,
  onNotPayable,
}: {
  orderId: string;
  guestToken: string | null;
  /** The order changed under us (paid elsewhere, cancelled): reload it. */
  onNotPayable: () => void;
}) {
  const locale = useLocale();
  const router = useRouter();
  const [state, dispatch] = useReducer(paymentReducer, initialPaymentState);

  const pay = async (body: PayRequest | { installments?: number; fullName?: string }) => {
    if (state.paying) return;
    dispatch({ type: 'start' });
    let redirectUrl: string | null = null;
    try {
      const res = await api.post<Partial<HostedPayResponse>>(
        `/orders/${encodeURIComponent(orderId)}/pay`,
        body,
        guestToken ? { headers: { 'X-Order-Token': guestToken } } : undefined,
      );
      if (res.data?.redirectUrl !== undefined) {
        if (!isProviderPaymentUrl(res.data.redirectUrl)) throw new Error('Unexpected payment page address');
        redirectUrl = res.data.redirectUrl;
      }
    } catch (err) {
      const failure = payFailure(err, locale);
      dispatch({ type: 'failed', error: failure.error, declined: failure.declined });
      if (failure.notPayable) onNotPayable();
      return;
    }
    dispatch({ type: 'succeeded' });
    if (redirectUrl) {
      // Hosted page (Grow): the order is confirmed by the provider's notice; the shopper comes back to ?returned=1.
      window.location.assign(redirectUrl);
      return;
    }
    // The confirmation page exchanges the token again (or uses the cookie).
    router.replace(orderPageHref(orderId, guestToken));
  };

  return { state, dispatch, pay };
}
