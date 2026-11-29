/** Require the commercial realm, an empty or populated region slot, and a unique bucket ID. */
export function isBucketId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= "ocid1.bucket.".length + 200 &&
    /^ocid1\.bucket\.oc1\.(?:[a-z0-9]+(?:-[a-z0-9]+)*)?\.[A-Za-z0-9][A-Za-z0-9_-]*$/.test(
      value,
    )
  );
}
