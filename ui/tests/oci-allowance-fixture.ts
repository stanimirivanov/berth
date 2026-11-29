import type { StorageSnapshot } from "../contracts/oci-storage";

/** A single current outbound zone with a reported subtotal and no certified cutoff. */
export const reportedOutboundSnapshot = {
  attemptedAt: "2026-11-28T14:10:00.000Z",
  gap: "oci-unavailable",
  reading: null,
  monthly: {
    requests: { gap: "usage-coverage-unverified", reading: null },
    outbound: {
      gap: "accounting-cutoff-unverified",
      reading: {
        sku: "B93455",
        used: 9_876_543,
        source: "OCI Usage API",
        coverage: "partial",
        periodStart: "2026-11-01T00:00:00.000Z",
        periodEnd: "2026-12-01T00:00:00.000Z",
        observedAt: "2026-11-28T14:10:03.000Z",
        respondedAt: "2026-11-28T14:10:02.000Z",
        reportedThrough: "2026-11-27T00:00:00.000Z",
        accountingCutoff: null,
        expiresAt: "2026-11-28T16:10:02.000Z",
      },
    },
  },
} satisfies StorageSnapshot;
