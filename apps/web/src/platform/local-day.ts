/** 今天，按这台电脑的时区。 */
export function localToday(): { year: number; month: number; key: string } {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  return { year, month, key: dayKey(year, month, now.getDate()) };
}

/** 自然日的统一写法：2026-01-09。 */
export function dayKey(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}
