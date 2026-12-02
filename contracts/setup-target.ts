/** Private managed-host endpoint that publishes a verified Setup revision. */
export const setupTargetPath = "/api/setup-target";

/** Each provider can reconnect or change its selected resource independently. */
export type SetupTargetProvider = "neon" | "oci";

const activationKinds = [
  "activated",
  "active-operation",
  "unresolved-write",
  "setup-changed",
] as const;

/** Activation either commits the exact revision or keeps the existing configuration. */
export type SetupTargetActivationKind = (typeof activationKinds)[number];

/** Publish this immutable revision only while its observed predecessor is active. */
export interface SetupTargetActivation {
  authority: string;
  provider: SetupTargetProvider;
  previous: string | null;
  revision: string;
}

/** Select one of the two server-owned Setup target slots. */
export function isSetupTargetProvider(
  value: unknown,
): value is SetupTargetProvider {
  return value === "neon" || value === "oci";
}

/** Validate the stable coordinator fingerprint for one ledger and managed tenancy. */
export function isSetupTargetAuthority(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

/** Accept only the opaque revision format produced by crypto.randomUUID. */
export function isSetupTargetRevision(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      value,
    )
  );
}

/** Keep arbitrary backend diagnostics outside the Setup wire contract. */
export function isSetupTargetActivationKind(
  value: unknown,
): value is SetupTargetActivationKind {
  return activationKinds.some((kind) => kind === value);
}
