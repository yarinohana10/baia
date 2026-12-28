'use client';

import { useId, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ExternalLink, Lock } from 'lucide-react';
import { isFullName, type PaymentConfig } from '@/lib/payment';
import { BusyIcon } from './BusyIcon';
import { InstallmentsField } from './InstallmentsField';
import { TextField } from './TextField';
import { paymentInputClasses } from './styles';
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
  recipientName,
  busy,
  redirecting,
  onContinue,
}: {
  amount: string;
  total: number;
  config: PaymentConfig;
  /** The order's name; when it is not a first + last name, the shopper completes it here. */
  recipientName: string | null;
  busy: boolean;
  redirecting: boolean;
  onContinue: (installments: number, fullName?: string) => void;
}) {
  const t = useTranslations('payment.hosted');
  const id = useId();
  const [installments, setInstallments] = useState(1);
  // Asked only when the checkout name is a single word (Grow and the invoice need first and last name).
  const [askName] = useState(() => !isFullName(recipientName));
  const [fullName, setFullName] = useState(() => (recipientName ?? '').trim());
  const [nameTouched, setNameTouched] = useState(false);
  const nameError = askName && nameTouched && !isFullName(fullName) ? t('fullNameError') : null;
  const submit = () => {
    if (askName && !isFullName(fullName)) {
      setNameTouched(true);
      return;
    }
    onContinue(installments, askName ? fullName.trim() : undefined);
  };
  const maxInstallments = total >= config.installments.minTotal ? config.installments.max : 1;
  return (
    <div className="space-y-4">
      <p className="text-sm text-gray-700 leading-relaxed">{t('intro')}</p>
      <ul className="text-sm text-gray-600 space-y-1 list-disc ps-5">
        <li>{t('methods')}</li>
        {maxInstallments > 1 && installments === 1 && <li>{t('installments', { max: maxInstallments })}</li>}
      </ul>
      {askName && (
        <TextField id={`${id}-name`} label={t('fullNameLabel')} error={nameError} hint={t('fullNameHint')}>
          <input
            id={`${id}-name`}
            type="text"
            autoComplete="name"
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            onBlur={() => setNameTouched(true)}
            disabled={busy}
            aria-invalid={!!nameError}
            aria-describedby={`${id}-name-${nameError ? 'error' : 'hint'}`}
            className={paymentInputClasses(!!nameError, 'min-h-[44px]')}
          />
        </TextField>
      )}
      {config.installments.max > 1 && (
        <InstallmentsField id={id} total={total} config={config} value={installments} busy={busy} onChange={setInstallments} />
      )}
      <button
        type="button"
        className={`${payButtonClass} min-h-[48px]`}
        disabled={busy}
        onClick={submit}
      >
        <BusyIcon busy={busy} icon={<Lock size={16} aria-hidden="true" />} />
        <span>{redirecting ? t('redirecting') : t('continue', { amount })}</span>
        {!busy && <ExternalLink size={14} aria-hidden="true" className="rtl:-scale-x-100" />}
      </button>
      <p className="text-xs text-gray-500">{t('note')}</p>
    </div>
  );
}
