export { validTimestamp } from "../../contracts/history-fields.js";

/** Return the first whole millisecond at or after a validated timestamp. */
export function timestampCeilingMillis(value: string): number {
  const hasSubmillisecond = /\.\d{3}\d*[1-9]/.test(value);
  return Date.parse(value) + (hasSubmillisecond ? 1 : 0);
}
