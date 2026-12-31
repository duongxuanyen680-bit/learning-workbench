import { dayKey } from "../platform/local-day";

export function shiftMonth(year: number, month: number, delta: number): { year: number; month: number } {
  const next = new Date(Date.UTC(year, month - 1 + delta, 1));
  return { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1 };
}

/** 从周一开始、补满整周的月历格子；补上的前后月日子 inMonth 为 false。 */
export function monthCells(year: number, month: number): { key: string; inMonth: boolean }[] {
  const lead = (new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 6) % 7;
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return Array.from({ length: Math.ceil((lead + days) / 7) * 7 }, (_, index) => {
    const day = new Date(Date.UTC(year, month - 1, 1 - lead + index));
    return { key: dayKey(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate()), inMonth: day.getUTCMonth() === month - 1 };
  });
}

export function shortDateLabel(value: string | null): string {
  if (!value) {
    return "未定";
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) {
    return value;
  }
  return `${Number(match[2])}月${Number(match[3])}日`;
}
