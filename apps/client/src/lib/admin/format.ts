/**
 * Admin date and money formatting. Formatters are built once, with an explicit
 * locale and the store's time zone, so server and browser render the same text.
 */

import { DAY_MONTH_YEAR, DAY_MONTH_YEAR_TIME, type DateFormatter } from '@/lib/dates';

export const STORE_TIME_ZONE = 'Asia/Jerusalem';

export type AdminDateStyle = 'short' | 'medium' | 'shortTime' | 'mediumTime';


/** Every style is day.month.year ("20.10.2026", with time "20.10.2026, 14:05"), the same in both languages. */
const DATE_ONLY = DAY_MONTH_YEAR;
const DATE_TIME = DAY_MONTH_YEAR_TIME;
const DATE_FORMATTERS: Record<'he' | 'en', Record<AdminDateStyle, DateFormatter>> = {
  he: { short: DATE_ONLY, medium: DATE_ONLY, shortTime: DATE_TIME, mediumTime: DATE_TIME },
  en: { short: DATE_ONLY, medium: DATE_ONLY, shortTime: DATE_TIME, mediumTime: DATE_TIME },
};

/** Formats an ISO date (or Date) for the admin UI in the store's time zone. */
export function formatAdminDate(value: string | Date, locale: string, style: AdminDateStyle): string {
  const formatters = locale === 'he' ? DATE_FORMATTERS.he : DATE_FORMATTERS.en;
  return formatters[style].format(typeof value === 'string' ? new Date(value) : value);
}

const STORE_DAY_FORMAT = new Intl.DateTimeFormat('en-CA', {
  timeZone: STORE_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** `YYYY-MM-DD` of the instant in Israel time (for `<input type="date">`). */
export function toStoreDay(value: string | Date): string {
  return STORE_DAY_FORMAT.format(typeof value === 'string' ? new Date(value) : value);
}

const WHOLE_SHEKELS = new Intl.NumberFormat('he-IL', { minimumFractionDigits: 0, maximumFractionDigits: 0 });

/** `₪1,234` — rounded to whole shekels (dashboard figures). */
export function formatWholeShekels(amount: number): string {
  return `₪${WHOLE_SHEKELS.format(amount)}`;
}
