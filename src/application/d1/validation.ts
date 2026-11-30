/** Cloudflare account IDs use canonical lowercase hexadecimal path segments. */
export function isD1AccountId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
}

/** Names are compared as received. Exclude empty, oversized and control data. */
export function isD1Name(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 128 &&
    value.trim() === value &&
    value.length > 0 &&
    Array.from(value).every(
      (character) => character >= " " && character !== "\x7f",
    )
  );
}

/** Validate canonical IDs before invoking any provider or persistence port. */
export function isD1Uuid(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)
  );
}

/** Fixture observations and approval dates use canonical UTC milliseconds. */
export function isD1FixtureTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}
