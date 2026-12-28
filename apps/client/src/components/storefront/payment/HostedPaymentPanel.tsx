'use client';

import { useId, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ExternalLink, Lock } from 'lucide-react';
import { splitFullName } from '@baia/shared';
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
  const maxInstallments = total >= config.installments.minTotal ? config.installments.max : 1;
  // Asked only when the order's name is not a first + last name (Grow and the invoice need both).
  const [askName] = useState(() => !isFullName(recipientName));
  const [name, setName] = useState(() => splitFullName(recipientName));
  const [touched, setTouched] = useState({ firstName: false, lastName: false });
  const partValid = (value: string) => value.trim().length >= 2;
  const errorFor = (part: 'firstName' | 'lastName') =>
    askName && touched[part] && !partValid(name[part]) ? t(part === 'firstName' ? 'firstNameError' : 'lastNameError') : null;
  const submit = () => {
    if (askName && !(partValid(name.firstName) && partValid(name.lastName))) {
      setTouched({ firstName: true, lastName: true });
      document.getElementById(`${id}-${partValid(name.firstName) ? 'last' : 'first'}`)?.focus();
      return;
    }
    onContinue(installments, askName ? `${name.firstName.trim()} ${name.lastName.trim()}` : undefined);
  };
  return (
    <div className="space-y-4">
      <p className="text-sm text-gray-700 leading-relaxed">{t('intro')}</p>
      <ul className="text-sm text-gray-600 space-y-1 list-disc ps-5">
        <li>{t('methods')}</li>
        {maxInstallments > 1 && installments === 1 && <li>{t('installments', { max: maxInstallments })}</li>}
      </ul>
      {askName && (
        <div className="space-y-2">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {(['firstName', 'lastName'] as const).map((part) => {
              const inputId = `${id}-${part === 'firstName' ? 'first' : 'last'}`;
              const error = errorFor(part);
              return (
                <TextField
                  key={part}
                  id={inputId}
                  label={t(part === 'firstName' ? 'firstNameLabel' : 'lastNameLabel')}
                  error={error}
                  required
                >
                  <input
                    id={inputId}
                    type="text"
                    autoComplete={part === 'firstName' ? 'given-name' : 'family-name'}
                    maxLength={50}
                    required
                    value={name[part]}
                    onChange={(e) => setName((n) => ({ ...n, [part]: e.target.value }))}
                    onBlur={() => setTouched((v) => ({ ...v, [part]: true }))}
                    disabled={busy}
                    aria-invalid={!!error}
                    aria-describedby={error ? `${inputId}-error` : `${id}-name-hint`}
                    className={paymentInputClasses(!!error, 'min-h-[44px]')}
                  />
                </TextField>
              );
            })}
          </div>
          <p id={`${id}-name-hint`} className="text-xs text-gray-500">
            {t('fullNameHint')}
          </p>
        </div>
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
