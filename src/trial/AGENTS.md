# Hosted trial boundary

`index.ts` is the composition root: runtime environment, restricted DB connection,
actual Alchemy call and local OCI signing. `runtime-probe.ts` owns HTTP admission,
expiry, bounded input and instance-local receipt observations; it receives work by
injection and must not import SDKs or the engine. `synthetic-lifecycle.ts` owns its
isolated Alchemy state/provider. `deployment.ts` assembles an environment allowlist
for local deployment tooling; it reads no files and is not imported by the handler.

The runtime import allowlists in tools/harness.mjs enforce these owners. Register
new modules and edges explicitly with positive/negative fixtures. Never import
administrator scripts, private-file readers, shell tools or tests into hosted code.
Preserve the Neon gateway prerequisite for scheduler attestation. Receipt maps are
not durable deduplication.

For changes to the runtime probe, run `pnpm run test:runtime-probe`.

`state-probe.ts` owns the ephemeral Cloudflare qualification handler and native
Alchemy HTTP StateService adapter. Its fixed synthetic routes admit no caller
payloads, administrator credentials or local module imports. It has no production
lease/fencing contract: see docs/trial/cloudflare-state-evidence.md before reuse.

`fenced-state.ts` owns the narrow synthetic Postgres StateService. It receives a
parameterized SQL port and immutable execution claim; it imports only Alchemy and
Effect. Owner bootstrap is `sql/fenced-state.sql`; never run it from hosted code.
See docs/trial/fenced-postgres.md for limits, uncertainty and ownership recovery.

`checkpoint-index.ts` is the separate fenced-state checkpoint composition root.
`checkpoint-handler.ts` owns fixed-route admission, `checkpoint-run.ts` the two-step
qualification and `fenced-lifecycle.ts` its real synthetic Alchemy lifecycle. Only
that orchestrator may reach the adapter/lifecycle; the handler has no DB/engine
imports. SQL proof receipts preserve unfinished intents for inspection; they are
not the later OCI workflow implementation. See docs/trial/feasibility-decision.md.

`ledger.ts` owns only the parameterized operation-ledger interface; it has no package
or local imports. `migrations/001_trial.sql` owns atomic intent, lease, attempt and
budget rules under the separate owner role. Preserve unresolved intents
independently of lease expiry. See
`docs/trial/operation-ledger.md` before adding a consumer.

`api.ts` owns fixed private admission routes and signed previews.
`admission-request.ts` validates bounded JSON envelopes shared with live ingress.
`preflight.ts` owns pure evidence/configuration checks and the common four-hour
window projection. The handler may import admission input, preflight and ledger types. SDKs and admin tooling stay outside admission. Preview has no persistence; accepted submission atomically
records the signed previewed intent. Cleanup admission skips creation headroom but
requires a durable owned-operation port. See docs/trial/admission-api.md.

`scheduled.ts` admits gateway-attested deliveries before any DB connection.
It shares native envelope validation with the qualification handlers through
`schedule-envelope.ts`.
`executor.ts` owns bounded phases/reconciliation; `executor-store.ts` exposes only
owner-installed guarded SQL; `executor-resources.ts` adapts the real bucket provider
to Alchemy state under the ledger fence. `executor-api.ts` composes admission with
that ledger and durable cleanup flags. The synthetic hosted root and service are
qualification-only and must not gain OCI credentials. Read
`docs/trial/scheduled-execution.md` before changing deadlines, budgets or recovery;
run `test:executor-db` against a fresh disposable database and `build:executor`.

`warnings.ts` owns hourly admission, normalized observation persistence and the app
threshold contract. `providers/oci/usage.ts` owns only fixed Monitoring queries,
strict response validation and the single-send signed transport. The executor
reserves every Monitoring request separately, stops collection at cleanup, and
never waits for metrics before required teardown. Install owner migration 003 after
001/002; runtime cannot install it. Read `docs/trial/usage-observation.md`, and run
`test:usage-db` plus collector/API fixtures when changing these boundaries.

`live-index.ts` is the separate real OCI composition root; `live-hosted.ts` owns
fixed-route admission, `live-environment.ts` validates explicit trial credentials,
and `live-runtime.ts` owns restricted SQL plus real signed transports. Both
executors use the shared
[PostgreSQL runtime access policy](../storage/postgres/runtime-access.ts).
The live root accepts only a pre-admitted operation and exact SQL target/window;
never add an admission bypass or import administrator/synthetic tooling here.
See docs/trial/live-executor.md and docs/trial/hosted-admission.md.
`live-admission.ts` owns prepared identity, metered checks and signed admission;
`providers/oci/readiness.ts` owns only the two fixed read-only requests. Migration
004 protects mutation admission, HTTP receipts and cleanup capacity. Preview may
persist reservations; never call it persistence-free in the live contract.
Build with `build:live-executor` and run `test:admission-db` on disposable Postgres.

History, Inventory and Retry are application capabilities. See the
[application guide](../application/AGENTS.md). The retained trial ledger is
available through its named adapter. Keep trial execution and qualification
outside application code.
