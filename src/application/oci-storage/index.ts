import {
  ociStorageEvidence,
  storageEvidenceSigner,
} from "../../providers/oci/storage-evidence.ts";
import {
  ownerEvidenceWriter,
  storageRepository,
} from "../../storage/postgres/oci-storage.ts";
import { ociStorageApi } from "./api.ts";
import {
  eligibilityExpiry,
  isStorageTarget,
  missingMonthlyEvidence,
  type StorageEvidence,
} from "./contract.ts";

const env = process.env;
const tenancy = env.BERTH_OCI_TENANCY ?? "";
const region = env.BERTH_OCI_REGION ?? "";
const target = { tenancy, region };

/** Parse the server-owned plan proof without loading signing material. */
function readEligibility(): unknown {
  try {
    const planEvidence = env.BERTH_OCI_FREE_PLAN_EVIDENCE ?? "";
    if (planEvidence.length > 1024) throw Error();
    return JSON.parse(planEvidence);
  } catch {
    return null;
  }
}

/** Resolve the scoped signing key only for a claimed schedule delivery. */
async function collect(): Promise<StorageEvidence> {
  const eligibility = readEligibility();
  const now = Date.now();
  if (eligibilityExpiry(eligibility, target, now) <= now) {
    return {
      gap: "account-unverified",
      reading: null,
      monthly: missingMonthlyEvidence("account-unverified"),
    };
  }
  const user = env.BERTH_OCI_USER ?? "";
  const pem = env.BERTH_OCI_KEY ?? "";
  try {
    const signer = storageEvidenceSigner(
      tenancy,
      user,
      pem,
      env.BERTH_OCI_FINGERPRINT,
    );
    return await ociStorageEvidence(target, eligibility, signer)();
  } catch {
    return {
      gap: "oci-unavailable",
      reading: null,
      monthly: missingMonthlyEvidence("oci-unavailable"),
    };
  }
}

/** Dedicated read and scheduled collector entry point. Inventory's SQL and credentials stay separate. */
export default ociStorageApi(
  env.BERTH_OCI_STORAGE_TOKEN ?? "",
  storageRepository(tenancy, env),
  collect,
  env.BERTH_OCI_STORAGE_TRIGGER_ID ?? "",
  Date.now,
  env.BERTH_OCI_EVIDENCE_DATABASE_URL &&
    env.BERTH_OCI_EVIDENCE_TOKEN &&
    isStorageTarget(target)
    ? {
        tenancy,
        token: env.BERTH_OCI_EVIDENCE_TOKEN,
        accountUntil: (now) =>
          eligibilityExpiry(readEligibility(), target, now),
        save: ownerEvidenceWriter(tenancy, env),
      }
    : undefined,
);
