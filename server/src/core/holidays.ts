import { addDays } from './dates.js';

export interface HolidayRange {
  from: string;
  to: string;
}

function covers(range: HolidayRange, date: string): boolean {
  return range.from <= date && date <= range.to;
}

/** Adds `date` as a one-day holiday, unless a range already covers it. Sorted by start. */
export function addHoliday(holidays: HolidayRange[], date: string): HolidayRange[] {
  if (holidays.some((h) => covers(h, date))) return holidays;
  return [...holidays, { from: date, to: date }].sort((a, b) => a.from.localeCompare(b.from));
}

/** Takes `date` out of the holidays, splitting the range that holds it if needed. */
export function removeHoliday(holidays: HolidayRange[], date: string): HolidayRange[] {
  return holidays.flatMap((h) => {
    if (!covers(h, date)) return [h];
    const parts: HolidayRange[] = [];
    if (h.from < date) parts.push({ from: h.from, to: addDays(date, -1) });
    if (date < h.to) parts.push({ from: addDays(date, 1), to: h.to });
    return parts;
  });
}
