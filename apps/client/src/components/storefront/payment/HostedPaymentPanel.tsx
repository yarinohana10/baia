'use client';

import { useId, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ExternalLink, Lock } from 'lucide-react';
import type { PaymentConfig } from '@/lib/payment';
import { BusyIcon } from './BusyIcon';
import { InstallmentsField } from './InstallmentsField';
import { payButtonClass } from './styles';

/**
 * Hosted provider (Grow): no card form here. The shopper picks the number of
 * payments (from the configured minimum total), then one button opens the
 * provider's page, where they pay by card, Bit or Apple Pay.
 */
export function HostedPaymentPanel({
  amount,
  total,
  config,
  busy,
  redirecting,
  onContinue,
}: {
  amount: string;
  total: number;
  config: PaymentConfig;
  busy: boolean;
  redirecting: boolean;
  onContinue: (installments: number) => void;
}) {
  const t = useTranslations('payment.hosted');
  const id = useId();
  const [installments, setInstallments] = useState(1);
  const maxInstallments = total >= config.installments.minTotal ? config.installments.max : 1;
  return (
    <div className="space-y-4">
      <p className="text-sm text-gray-700 leading-relaxed">{t('intro')}</p>
      <ul className="text-sm text-gray-600 space-y-1 list-disc ps-5">
        <li>{t('methods')}</li>
        {maxInstallments > 1 && installments === 1 && <li>{t('installments', { max: maxInstallments })}</li>}
      </ul>
      {config.installments.max > 1 && (
        <InstallmentsField id={id} total={total} config={config} value={installments} busy={busy} onChange={setInstallments} />
      )}
      <button
        type="button"
        className={`${payButtonClass} min-h-[48px]`}
        disabled={busy}
        onClick={() => onContinue(installments)}
      >
        <BusyIcon busy={busy} icon={<Lock size={16} aria-hidden="true" />} />
        <span>{redirecting ? t('redirecting') : t('continue', { amount })}</span>
        {!busy && <ExternalLink size={14} aria-hidden="true" className="rtl:-scale-x-100" />}
      </button>
      <p className="text-xs text-gray-500">{t('note')}</p>
    </div>
  );
}
