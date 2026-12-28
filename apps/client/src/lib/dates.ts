/**
 * Day.month.year dates ("28.12.2026", with time "28.12.2026, 14:05") in the
 * store's time zone, the same in Hebrew and English. Numeric on purpose: a
 * month name between numbers is reordered by right-to-left layout.
 */
export const STORE_TIME_ZONE = 'Asia/Jerusalem';

const PARTS = new Intl.DateTimeFormat('en-GB', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: STORE_TIME_ZONE,
});

export type DateFormatter = { format(value: Date): string };

function parts(value: Date) {
  const all = PARTS.formatToParts(value);
  const get = (type: Intl.DateTimeFormatPartTypes) => all.find((p) => p.type === type)?.value ?? '';
  return { day: get('day'), month: get('month'), year: get('year'), hour: get('hour'), minute: get('minute') };
}

export const DAY_MONTH_YEAR: DateFormatter = {
  format(value) {
    const p = parts(value);
    return `${p.day}.${p.month}.${p.year}`;
  },
};

export const DAY_MONTH_YEAR_TIME: DateFormatter = {
  format(value) {
    const p = parts(value);
    return `${p.day}.${p.month}.${p.year}, ${p.hour}:${p.minute}`;
  },
};
