import { ValidationError } from "./errors";

declare const taipeiDateBrand: unique symbol;

/** 台北自然日，格式 YYYY-MM-DD。 */
export type TaipeiDate = string & { readonly [taipeiDateBrand]: true };

const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;

const CALENDAR_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** 返回该日 UTC 零点。格式不对或日历上不存在（如 2 月 30 日）时返回 null。 */
function calendarDateMs(value: string): number | null {
  const match = CALENDAR_DATE.exec(value);
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = Date.UTC(year, month - 1, day);
  const check = new Date(utc);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return null;
  }
  return utc;
}

export function isCalendarDate(value: unknown): value is string {
  return typeof value === "string" && calendarDateMs(value) !== null;
}

function utcMidnight(day: string): number {
  const utc = calendarDateMs(day);
  if (utc === null) {
    throw new ValidationError("Invalid date");
  }
  return utc;
}

export function todayTaipei(nowMs: number): TaipeiDate {
  const day = new Date(nowMs + TAIPEI_OFFSET_MS).toISOString().slice(0, 10);
  if (!CALENDAR_DATE.test(day)) {
    throw new ValidationError("Invalid clock");
  }
  return day as TaipeiDate;
}

export function addTaipeiDays(day: TaipeiDate, days: number): TaipeiDate {
  if (!Number.isInteger(days)) {
    throw new ValidationError("Invalid date");
  }
  return new Date(utcMidnight(day) + days * DAY_MS).toISOString().slice(0, 10) as TaipeiDate;
}

/** 自然日序号，相邻两天差 1。 */
export function dayNumber(day: string): number {
  return Math.floor(utcMidnight(day) / DAY_MS);
}
