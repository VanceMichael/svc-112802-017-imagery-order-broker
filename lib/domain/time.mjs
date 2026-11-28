// 时间值对象：统一解析来源资料中的时刻字符串（UTC 或带本地偏移）。
export const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000;

export function parseTime(value) {
  if (value instanceof Date) {
    return new Date(value.getTime());
  }
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError('时刻必须是非空字符串：' + String(value));
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new TypeError('无法解析的时刻：' + value);
  }
  return new Date(ms);
}

export function toTime(value) {
  return value instanceof Date ? value : parseTime(value);
}

export function isBeforeOrEqual(a, b) {
  return toTime(a).getTime() <= toTime(b).getTime();
}

export function withinTwelveHours(a, b) {
  return Math.abs(toTime(a).getTime() - toTime(b).getTime()) <= TWELVE_HOURS_MS;
}
