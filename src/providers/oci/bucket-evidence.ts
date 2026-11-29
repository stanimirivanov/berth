import * as Schema from "effect/Schema";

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

/** OCI may omit optional settings or return null. Required safe settings must be explicit. */
const decodeConfiguration = Schema.decodeUnknownSync(
  Schema.Struct({
    publicAccessType: Schema.optionalKey(Schema.NullOr(Schema.String)),
    storageTier: Schema.optionalKey(Schema.NullOr(Schema.String)),
    versioning: Schema.optionalKey(Schema.NullOr(Schema.String)),
    autoTiering: Schema.optionalKey(Schema.NullOr(Schema.String)),
    objectEventsEnabled: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
    replicationEnabled: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
    isReadOnly: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
    kmsKeyId: Schema.optionalKey(Schema.NullOr(Schema.String)),
    isBucketKeyEnabled: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
    objectLifecyclePolicyEtag: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);

/** Separate malformed data from typed configuration drift, even after SDK deserialization. */
export function bucketConfiguration(value: unknown) {
  let bucket: ReturnType<typeof decodeConfiguration>;
  try {
    bucket = decodeConfiguration(value);
  } catch {
    return "invalid";
  }
  return bucket.publicAccessType === "NoPublicAccess" &&
    bucket.storageTier === "Standard" &&
    bucket.versioning === "Disabled" &&
    bucket.autoTiering === "Disabled" &&
    bucket.objectEventsEnabled === false &&
    bucket.replicationEnabled === false &&
    bucket.isReadOnly === false &&
    bucket.kmsKeyId == null &&
    bucket.isBucketKeyEnabled !== true &&
    bucket.objectLifecyclePolicyEtag == null
    ? "matches"
    : "drift";
}
