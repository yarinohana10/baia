'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Clock, Loader2 } from 'lucide-react';
import { Link } from '@/i18n/navigation';

/** Poll this often while waiting for the provider's notice. */
export const CONFIRM_POLL_MS = 3000;
/** After this long, say it is slow (the order still confirms whenever the notice lands). */
export const CONFIRM_SLOW_AFTER_MS = 90_000;

/**
 * The shopper is back from the provider's page but the order is still
 * awaiting payment: the notice has not reached us yet. Re-reads the order
 * until it is paid (PaymentView then moves on to the order page). Never says
 * "paid" by itself: only the server's confirmed status does.
 */
export function PaymentConfirming({
  orderHref,
  onCheck,
  onPayAgain,
}: {
  orderHref: string;
  onCheck: () => void;
  onPayAgain: () => void;
}) {
  const t = useTranslations('payment.confirming');
  const [slow, setSlow] = useState(false);
  const check = useRef(onCheck);
  useEffect(() => {
    check.current = onCheck;
  }, [onCheck]);

  useEffect(() => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - started >= CONFIRM_SLOW_AFTER_MS) {
        setSlow(true);
        clearInterval(timer);
        return;
      }
      check.current();
    }, CONFIRM_POLL_MS);
    return () => clearInterval(timer);
  }, []);

  return (
    <div className="max-w-xl mx-auto py-16 sm:py-20 px-4 text-center" role="status" aria-live="polite">
      {slow ? (
        <Clock size={48} className="mx-auto text-gray-400 mb-6" aria-hidden="true" />
      ) : (
        <Loader2 size={48} className="mx-auto text-black animate-spin mb-6" aria-hidden="true" />
      )}
      <h1 className="text-lg sm:text-xl font-semibold mb-3">{slow ? t('slowTitle') : t('title')}</h1>
      <p className="text-sm text-gray-600 mb-8 leading-relaxed">{slow ? t('slowBody') : t('body')}</p>
      {slow && (
        <div className="flex flex-col sm:flex-row gap-3 justify-center">
          <button
            type="button"
            onClick={() => check.current()}
            className="min-h-[44px] px-6 py-2.5 text-sm bg-black text-white rounded-none hover:bg-neutral-800 transition-colors"
          >
            {t('checkAgain')}
          </button>
          <Link
            href={orderHref}
            className="min-h-[44px] inline-flex items-center justify-center px-6 py-2.5 text-sm border border-gray-300 rounded-none hover:border-black transition-colors"
          >
            {t('viewOrder')}
          </Link>
        </div>
      )}
      <button type="button" onClick={onPayAgain} className="mt-6 min-h-[44px] text-sm text-gray-500 underline underline-offset-4 hover:text-black">
        {t('notPaid')}
      </button>
    </div>
  );
}
