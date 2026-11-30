# Local administrator and build commands

Scripts own private-file access, explicit CLI parameters, provider management calls,
redacted diagnostics, journals and operator reconciliation. They are not runtime
code. Imports may compose other scripts, neon.ts and the deployment environment
allowlist. Do not import hosted entrypoints or tests. Type-only admin/recovery
references are permitted; runtime import cycles are not.

Preserve existing fail-closed file ownership, permissions, request bounds and
intent-before-write behavior. Never add an automatic retry to uncertain mutations.
Keep credentials outside the checkout and command-line arguments. Cloud verification
requires the task's explicit scope; `pnpm check` must remain cloud-independent.

Run the relevant existing setup/doctor tests; CI also runs the disposable loopback
PostgreSQL integration suite without any Neon or OCI secrets.

`history-server.ts` is the narrow loopback-only preview exception: it may compose
`src/application/history/api.ts` and `src/application/history/runtime.ts`, never the live executor or an OCI port.
It serves the built UI and private read API at one origin; no credential-file reads.
The opt-in bucket review preview may also compose the application review and
Inventory HTTP adapters with in-memory synthetic data. The fixture mode uses
only the public synthetic bearer and opens no cloud or database connections.

`hosting-usage.ts` is the owner-only hosting allowance collector. It makes a
bounded Neon project read and accepts private Console inputs. It may import
the dependency-free versioned usage contract under Infrastructure. Only validated
summaries are exported for browser import. See
[Hosting usage and Free-plan headroom](../docs/trial/hosting-usage.md).

`managed-bucket-owner-receipt.ts` is a standalone administrator command. It alone
may import `src/managed-bucket/owner-intake.ts` to construct intake with the
private owner database login. Production modules may not import the command.
