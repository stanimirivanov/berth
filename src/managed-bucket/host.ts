import { bucketNameRefreshPath } from "../../contracts/bucket-name-refresh.ts";
import {
  bucketApprovalPath,
  bucketCancellationPath,
  bucketReviewPath,
  bucketVerificationPath,
} from "../../contracts/bucket-review-path.ts";
import {
  bucketTeardownApprovalPath,
  bucketTeardownReviewPath,
} from "../../contracts/bucket-teardown.ts";
import { setupOciVerificationPath } from "../../contracts/setup-oci-verification.ts";
import { setupRuntimeReadinessPath } from "../../contracts/setup-readiness.ts";
import { setupTargetPath } from "../../contracts/setup-target.ts";
import { bucketNameRefresh } from "../application/bucket-name-refresh/refresh.ts";
import { bucketProvisioning } from "../application/bucket-provisioning/provisioning.ts";
import { bucketRetryActions } from "../application/bucket-provisioning/retry.ts";
import { bucketProvisioningSchedule } from "../application/bucket-provisioning/scheduled.ts";
import { verifyBucket } from "../application/bucket-provisioning/verification.ts";
import { bucketReviewApi } from "../application/bucket-review/api.ts";
import { historyApi } from "../application/history/api.ts";
import { inventoryApi } from "../application/inventory/api.ts";
import type { hostedPostgresClient } from "../application/retained-trial-ledger/hosted-postgres.ts";
import { retryApi } from "../application/retry/api.ts";
import { ociBucketNameRefresh } from "../providers/oci/bucket-name-refresh.ts";
import { boundedObjectSdk } from "../providers/oci/client.ts";
import { managedBucketProvider } from "../providers/oci/managed-bucket.ts";
import { managedBucketTeardown } from "../providers/oci/managed-teardown.ts";
import { storageEvidenceSigner } from "../providers/oci/storage-evidence.ts";
import { postgresBucketProvisioning } from "../storage/postgres/bucket-provisioning.ts";
import {
  managedBucketAllowanceSnapshot,
  managedBucketConnection,
  managedBucketDatabaseConfig,
} from "../storage/postgres/managed-bucket-database.ts";
import { postgresSetupOciVerification } from "../storage/postgres/setup-oci-verification.ts";
import { postgresSetupTarget } from "../storage/postgres/setup-target.ts";
import { managedBucketScope } from "./bindings.ts";
import { managedBucketEvidence } from "./evidence.ts";
import { setupRuntime, setupTargetApi } from "./setup-target.ts";

/** Tests may intercept the real driver's destination and the already-signed OCI request. */
interface ManagedBucketTransports {
  database?: typeof hostedPostgresClient;
  oci?: typeof fetch;
}

/** The stable HTTP interface used by Neon and the local loopback host. */
interface ManagedHandler {
  fetch(request: Request): Promise<Response>;
}

const bucketRoutes = new Set([
  bucketNameRefreshPath,
  bucketReviewPath,
  bucketApprovalPath,
  bucketCancellationPath,
  bucketVerificationPath,
  bucketTeardownReviewPath,
  bucketTeardownApprovalPath,
]);

/** This public surface cannot acquire the independent owner removal connection. */
async function unavailableOwnerConnection(): Promise<never> {
  throw Error("Owner intake is separate");
}

/** Keep an absent or invalid Setup binding isolated from existing managed operations. */
function setupActivation(
  env: Record<string, string | undefined>,
  expectedHost: string | undefined,
  tenancy: string,
  runtime: ReturnType<typeof setupRuntime>,
  database: ManagedBucketTransports["database"],
) {
  const token = env.BERTH_SETUP_TARGET_TOKEN ?? "";
  if (
    !/^[A-Za-z0-9_-]{32,128}$/.test(token) ||
    token === env.BERTH_MANAGED_READ_TOKEN ||
    token === env.BERTH_MANAGED_ACTION_TOKEN
  ) {
    return undefined;
  }
  try {
    const config = managedBucketDatabaseConfig(
      "activation",
      env.BERTH_SETUP_TARGET_DATABASE_URL,
    );
    if (config.host !== expectedHost) {
      return undefined;
    }
    const publish = managedBucketConnection("activation", config, database);
    const store = postgresSetupTarget(publish, tenancy);
    const verifyOci = setupVerification(
      env,
      expectedHost,
      tenancy,
      database,
      publish,
    );
    return setupTargetApi(token, {
      ...store,
      ...(verifyOci && { verifyOci }),
      /** Compare actual managed bindings before marking the current selections ready. */
      async confirm(evidence) {
        if (!runtime.matches(evidence)) {
          return "target-mismatch";
        }
        return (await store.confirm(evidence, runtime.binding))
          ? "confirmed"
          : "setup-changed";
      },
    });
  } catch {
    return undefined;
  }
}

/** Verify on the same pinned host through an independently restricted login. */
function setupVerification(
  env: Record<string, string | undefined>,
  expectedHost: string | undefined,
  tenancy: string,
  database: ManagedBucketTransports["database"],
  publish: ReturnType<typeof managedBucketConnection>,
) {
  try {
    const config = managedBucketDatabaseConfig(
      "setupVerification",
      env.BERTH_SETUP_VERIFICATION_DATABASE_URL,
    );
    if (config.host !== expectedHost) return undefined;
    return postgresSetupOciVerification(
      managedBucketConnection("setupVerification", config, database),
      publish,
      tenancy,
    );
  } catch {
    return undefined;
  }
}

/** Validate server bindings before composing the exact application and schedule handlers. */
function compose(
  env: Record<string, string | undefined>,
  transports: ManagedBucketTransports,
) {
  const scope = managedBucketScope(env);
  const readToken = env.BERTH_MANAGED_READ_TOKEN ?? "";
  const actionToken = env.BERTH_MANAGED_ACTION_TOKEN ?? "";
  const retryToken = env.BERTH_MANAGED_RETRY_OWNER_CREDENTIAL ?? "";
  const trigger = env.BERTH_MANAGED_TRIGGER_ID ?? "";
  if (
    !/^[A-Za-z0-9_-]{32,128}$/.test(readToken) ||
    !/^[A-Za-z0-9_-]{32,128}$/.test(actionToken) ||
    readToken === actionToken ||
    !/^berth-retry-owner-v1\.[A-Za-z0-9_-]{43,86}$/.test(retryToken) ||
    !/^[A-Za-z0-9_-]{1,256}$/.test(trigger)
  )
    throw Error("Invalid managed bucket credentials or trigger");
  const writerUrl = env.BERTH_MANAGED_WRITE_DATABASE_URL;
  if (
    [env.DATABASE_URL, env.DATABASE_URL_UNPOOLED].some(
      (url) => url && url !== writerUrl,
    )
  ) {
    throw Error("Unexpected injected database binding");
  }
  const read = managedBucketDatabaseConfig(
    "read",
    env.BERTH_MANAGED_READ_DATABASE_URL,
  );
  const write = managedBucketDatabaseConfig("write", writerUrl);
  const settlement = managedBucketDatabaseConfig(
    "settlement",
    env.BERTH_MANAGED_SETTLEMENT_DATABASE_URL,
  );
  const allowance = managedBucketDatabaseConfig(
    "allowance",
    env.BERTH_MANAGED_ALLOWANCE_DATABASE_URL,
  );
  if (
    [read, settlement, allowance].some((config) => config.host !== write.host)
  ) {
    throw Error("The managed database bindings must share one direct endpoint");
  }
  if (!write.host) {
    throw new Error("Missing direct managed writer");
  }
  const setup = setupRuntime(scope, write.host);
  const signer = storageEvidenceSigner(
    scope.tenancy,
    env.BERTH_OCI_USER ?? "",
    env.BERTH_OCI_KEY ?? "",
    env.BERTH_OCI_FINGERPRINT,
  );
  /** Pass the same monotonic dispatch cutoff through signing and transmission. */
  const sdk = (signal: AbortSignal, creationDeadline = 0) =>
    boundedObjectSdk(signer, signal, transports.oci, 5000, {
      creationDeadline,
      now: () => performance.now(),
    });
  const settle = managedBucketConnection(
    "settlement",
    settlement,
    transports.database,
  );
  const store = postgresBucketProvisioning(
    {
      read: managedBucketConnection("read", read, transports.database),
      write: managedBucketConnection("write", write, transports.database),
      settlement: settle,
      removal: unavailableOwnerConnection,
    },
    scope,
    undefined,
    {
      nameRefresh: true,
      requestActivity: true,
      setupReadiness: {
        binding: setup.binding,
        required: env.BERTH_SETUP_OPERATION_READINESS === "required",
      },
    },
  );
  const allowances = managedBucketConnection(
    "allowance",
    allowance,
    transports.database,
  );
  const evidence = managedBucketEvidence(
    scope,
    env,
    () => managedBucketAllowanceSnapshot(allowances, scope.tenancy),
    store.nameRefresh.observe,
  );
  const refresh = bucketNameRefresh(
    scope,
    evidence.readRefresh,
    store.nameRefresh,
    ociBucketNameRefresh(scope, signer, transports.oci),
  );
  const workflow = bucketProvisioning(scope, evidence.bucketReview, store);
  const { provider, verification } = managedBucketProvider(scope, sdk);
  const actions = bucketReviewApi(
    actionToken,
    workflow.review,
    workflow.approve,
    store.cancel,
    verifyBucket(
      store.verification,
      verification,
      workflow.qualifiesVerification,
    ),
    store.teardown,
    refresh,
  );
  const retry = retryApi(
    retryToken,
    bucketRetryActions(store.retry, provider, workflow.qualifies),
    Date.now,
    (operation, proposal, session) =>
      store.retry.continuation(
        operation,
        proposal,
        session,
        workflow.qualifies,
      ),
  );
  const teardown = managedBucketTeardown(scope, sdk);
  const schedule = bucketProvisioningSchedule(
    trigger,
    {
      ...store,
      teardown: {
        ...store.teardown,
        /** Check the settlement login before a scheduled claim can spend any provider requests. */
        async claim(delivery) {
          await settle(async () => undefined);
          return store.teardown.claim(delivery);
        },
      },
    },
    provider,
    workflow.qualifies,
    teardown,
    refresh,
  );
  return {
    actions,
    retry,
    schedule,
    activation: setupActivation(
      env,
      write.host,
      scope.tenancy,
      setup,
      transports.database,
    ),
    history: historyApi(readToken, store.history),
    inventory: inventoryApi(readToken, store.inventory),
  };
}

/** Compose the managed Neon Function without opening a connection or sending a provider request. */
export function managedBucketHost(
  env: Record<string, string | undefined>,
  transports: ManagedBucketTransports = {},
): ManagedHandler {
  let handlers: ReturnType<typeof compose> | undefined;
  try {
    handlers = compose(env, transports);
  } catch {
    // Keep deployment configuration and credentials out of public diagnostics.
  }
  return {
    /** Dispatch only the approved managed capability routes and the fixed native schedule. */
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const key = bucketRoutes.has(path)
        ? "actions"
        : path === "/api/inventory"
          ? "inventory"
          : path === "/api/history" || /^\/api\/history\/[^/]+$/.test(path)
            ? "history"
            : path.startsWith("/api/retry/")
              ? "retry"
              : path === "/scheduled"
                ? "schedule"
                : path === setupTargetPath ||
                    path === setupRuntimeReadinessPath ||
                    path === setupOciVerificationPath
                  ? "activation"
                  : null;
      if (key === null) return new Response(null, { status: 404 });
      const handler = handlers?.[key];
      if (!handler)
        return Response.json(
          { error: "managed-bucket-unavailable" },
          {
            status: 503,
            headers: {
              "cache-control": "no-store",
              "x-content-type-options": "nosniff",
            },
          },
        );
      return handler.fetch(request);
    },
  };
}
