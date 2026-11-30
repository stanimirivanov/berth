# Neon D1 schedule package

Issue #255 packages the managed D1 fixture as a standalone Neon Function.
Its Node 24 descriptor uses the slug `berthd1schedule255`. The separate
`berth-d1-schedule` trigger targets `POST /scheduled` on that slug and starts
disabled. The local build writes `dist/d1-schedule.zip` and reports its byte count
and SHA-256. It makes no provider requests.

## Local verification

From the repository root, build the archive and run the lifecycle suite against
a fresh disposable PostgreSQL fixture. Set `DISPOSABLE_POSTGRES_PORT` to
its loopback port.

```bash
pnpm run build:d1-schedule
BERTH_TEST_POSTGRES_PORT="$DISPOSABLE_POSTGRES_PORT" pnpm run test:d1-lifecycle-db
pnpm check:fast
pnpm check
```

The lifecycle suite builds the archive through the same command implementation,
checks its reported hash and imports the exact `index.mjs` from the ZIP. It
installs the D1 schema and scheduler grants and opens a fresh scheduler login
with a generated fixture password. The loopback HTTP recorder observes the
D1 inventory and CREATE wire requests and the final inventory read after a
committed DELETE acknowledgment. PostgreSQL retains the receipt digest, fixed
operation ID, scheduled time, and request evidence. The test checks the
scheduler session identity, redacted failure on invalid login, and the approved
scope of the resumed read. It also checks missing or invalid bindings, a wrong
route and trigger, a caller-supplied operation ID, stale delivery, replay across
worker instances, and zero connection attempts to the off-loopback redirect.

The fixture supplies these runtime environment variables.

| Setting | Fixture value |
| --- | --- |
| `BERTH_D1_OPERATION_ID` | UUID of the preapproved D1 operation |
| `BERTH_D1_TRIGGER_ID` | Exact native trigger ID in `trigger-<uuid>` form |
| `BERTH_D1_FIXTURE_POSTGRES_PORT` | Disposable PostgreSQL loopback port |
| `BERTH_D1_FIXTURE_POSTGRES_PASSWORD` | Generated 32-byte scheduler password encoded as unpadded base64url |
| `BERTH_D1_FIXTURE_HTTP_PORT` | Local D1 recorder port |

The worker pins PostgreSQL to `127.0.0.1`, database `neondb` and role
`berth_d1_scheduler`. It pins the PostgreSQL startup settings and ignores
injected owner database URLs. The worker takes the D1 account and database name
from the approved operation claim, including when a fresh occurrence resumes
verification after DELETE. The D1 transport sends only to the loopback recorder,
with no bearer or redirect handling. The descriptor contains no environment
values.

Local public requests simulate the Neon gateway by stripping incoming
`X-Neon-*` headers before calling the worker. The separate Neon proof records
what the actual gateway did with unsigned and forged public requests.
[Neon native D1 schedule proof](d1-neon-schedule-evidence.md)

## Hosted prerequisites

A hosted lifecycle needs separate owner approval for the exact artifact,
restricted PostgreSQL installation and runtime login, real provider binding,
fixed operation and trigger, account eligibility, execution budget and cleanup
evidence. The owner must confirm the disabled trigger and authenticate native
delivery on the target Function before authorizing activation. Any real D1
mutation also needs qualified write exclusion and independent cleanup.
This fixture package has no real D1 write binding. The partial/no-go verdict
and OCI #210 hold remain in force.

The separate [Neon replay qualification](d1-neon-qualification.md) uses the
same ledger with synthetic in-process inventory and a dedicated TLS test.
