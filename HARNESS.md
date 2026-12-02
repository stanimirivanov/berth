# Berth verification reference

Start at [AGENTS.md](AGENTS.md) for workflow and scoped guides. This reference
explains the backend, Angular and CI verification gates.

```text
AGENTS.md                      agent skills and technical contracts
CONSTRAINTS.md                 written quality floor
HARNESS.md                     ownership and verification gates
src/trial/AGENTS.md            hosted runtime and synthetic state boundaries
scripts/AGENTS.md              administrator/private-file effects
tests/AGENTS.md                independent fixtures and evidence
tools/AGENTS.md               sensor authoring and CI trust
tools/harness.mjs             AST documentation/import/quality and private-path checks
tools/floor.mjs               baseline test/command retention
tools/secrets.mjs             pinned, redacted scanner adapter
tsconfig.harness.json         strict checkJs for tools and sensor tests
tsconfig.effect.json          standalone Effect diagnostics for the backend project
knip.js                        dependency and cycle checks across the two packages
ui/knip.json                   shared UI scope for dependency and manifest checks
.githooks/pre-commit            optional index-consistent fast gate
.github/workflows/ci.yml        read-only verification and disposable PostgreSQL
.github/CODEOWNERS              requested review ownership
.github/pull_request_template.md acceptance and verification evidence
ui/                            Angular build and browser verification
docs/comment-quality.md       declaration contract standard
docs/harness-failures.md       sanitized failures and controls
```

## Source style

Use the [Google TypeScript style guide](https://google.github.io/styleguide/tsguide.html)
for TypeScript changes. Use ES modules, mark type-only imports and exports,
prefer `const`, and keep one variable per declaration. Berth's Biome formatter
uses double quotes for TypeScript strings and imports, and also governs
indentation and wrapping. Follow the [declaration documentation contract](docs/comment-quality.md)
for useful comments on exported declarations and nontrivial helpers.

Use explicit `.ts` extensions in relative imports and re-exports of backend
TypeScript source, including scripts and tests. The compiler rewrites them to
`.js` in Node ESM output. The repository scan enforces this spelling while
the architecture analyzer resolves legacy `.js` fixture imports to their
TypeScript source paths.

For `ui/src/`, also follow the [Angular style guide](https://angular.dev/style-guide).
Group related files by feature. Keep bootstrap in `main.ts` and keep each
component's TypeScript, HTML template and CSS together as matching hyphenated
basenames. Match the class name to the basename and reference the HTML with
`templateUrl: "./name.html"`. Put injected dependencies and Angular fields
above methods. Mark signal inputs, outputs, models and queries `readonly`, use
`protected` for template-only members, and move complex template conditions
into named presentation state.

Prefer the pinned [Angular CLI generator](https://angular.dev/cli/generate)
when creating components, services, directives, pipes, guards and other Angular
artifacts with a matching schematic. Run `pnpm --dir ui exec ng generate` from
the repository root and use `--path` to target the owning feature. Preview the
scaffold with `--dry-run`, for example:

```bash
pnpm --dir ui exec ng generate component usage-summary --path src/infrastructure --dry-run
```

Review the scaffold's location and basename. Remove the generated `styleUrl`
and include the CSS through the static stylesheet entry for the relevant build.

Scope component CSS selectors to the owning host element. Angular bundles
app-owned component CSS into same-origin stylesheets through the entries in
`ui/angular.json`. Keep the colocated CSS sibling even when a component has
no rules. `ui/src/styles.css` imports the app shell and defines shared tokens
and defaults. History and Infrastructure share `history-infrastructure.css`.
Action-enabled builds also load `owner-actions.css`. The dedicated Setup and
D1 fixture builds load their own feature CSS. Add new styles to the entry for
the builds that render the component.

The published Pages `style-src` allows the same-origin bundles. Angular
Material still inserts its own runtime styles. `pnpm build:ui` extracts their
CSS from the pinned Angular AOT browser chunks, including lazy chunks, applies
Angular's default CSS variable substitution and adds the hashes to `_headers`.
The build rejects unsupported recognized style definitions and a header line
beyond the Pages limit. Review and test that extraction when updating Angular.
The preview reads the generated policy. Chromium verifies that approved styles
apply and the browser blocks unlisted inline styles.
[Angular CSP guidance](https://angular.dev/best-practices/security#configure-styles-for-static-hosting)
· [Pages header rules](https://developers.cloudflare.com/pages/configuration/headers/)

Use the pinned Angular Material components for the history access form and
loading indicators. Keep the theme in the same-origin build stylesheet and
Material motion disabled through `MATERIAL_ANIMATIONS`. CDK's default motion
probe injects a style element outside the generated policy. Verify any new
Material control in the production build before relying on it.
[Material qualification](docs/research/angular-material-pages-csp.md)

| Check | Scope and enforced rules |
| --- | --- |
| Biome through `pnpm lint` | Formats and lints the TypeScript inputs in the backend, UI, Pages and contracts. TypeScript uses ES modules, type-only imports and exports, and `const` for bindings that do not change. Biome rejects `var`, namespaces and `const enum`. |
| ESLint through `pnpm lint:ui` | Requires braces, one variable per declaration, and strict equality in `ui/src`, UI tests, and top-level UI TypeScript. Literal `null` comparisons may check for both `null` and `undefined`. |
| Angular ESLint through `pnpm lint:angular` | Checks `ui/src` for Berth component and directive selectors, `inject()` and injection placement, standalone and OnPush components, host and signal APIs, readonly signal inputs, outputs, models and queries, and lifecycle interfaces and hooks. Templates use modern control flow, direct class and style bindings, and strict equality. `$any()` is rejected. |
| Berth rules through `pnpm lint:angular` | Checks matching class and colocated TypeScript, HTML and CSS basenames, and a literal relative `templateUrl`. Rejects `template`, `styles`, `styleUrl`, and `styleUrls` component metadata. Component and directive fields precede methods and accessors. `bootstrapApplication` is imported in `ui/src/main.ts`. |

Angular CLI 22.3.0, Angular ESLint 22.8.0, and the template parser are pinned
in `ui/` with TypeScript 6.0.3. The root TypeScript 7.0.2 compiler and existing
Babel-based ESLint parser also run independently. `pnpm lint` runs these checks
and CI enforces them through `pnpm check`. `tests/angular-style.test.mjs`
exercises passing and failing examples through the configured linters.

Review feature ownership and component responsibilities, the choice and
placement of CLI scaffolds, template complexity, meaningful names, and narrow
public APIs. Check that template-only members are `protected`, Angular values
are `readonly`, and the owning host scopes CSS included in the static build.
Review assertions against runtime validation and check that JSDoc explains
behavior, boundaries, or units the types do not convey.

## Application architecture

- **Backend.** Follow [Ports and Adapters](docs/adr/0011-adopt-ports-and-adapters-for-the-application-backend.md).
  Use cases own their ports. Wire concrete HTTP, PostgreSQL and OCI adapters
  at entry points. The existing backend import allowlist runs in CI. Review
  dependency direction against the ADR as the recorded follow-ups land.
- **Angular.** Follow the [feature architecture](docs/adr/0012-organize-angular-around-feature-owned-state-and-data-access.md).
  Keep each feature's signal store and data-access adapter private. Page
  containers coordinate the feature and presentational components render from
  inputs and emit events. Share Owner access through its session interface.
- **Angular feature layers.** The harness checks resolved relative imports
  under `ui/src/`. A feature is a top-level directory there. Keep private
  modules in `state/` or `data-access/` within the feature, or use names such
  as `history-store.ts`, `history-reader.ts` and `history-data-access.ts`.
  Files named `store.ts`, `reader.ts` or `data-access.ts` are also private.
  Only the owning feature and the app and bootstrap composition roots can
  import these modules. Private barrels can re-export private modules.
  Public barrels must keep private bindings out of direct re-exports and
  export aliases. Review wrappers that expose private dependencies indirectly.
- **Presentational components.** Place these in the feature's `components/`
  directory. The harness rejects their dependencies on private state, reader
  or data-access modules, including type imports. Put types used for inputs
  and outputs in a presentation model or a pure contract outside the private
  modules. Page containers may compose the store and presentation.

## Ownership and effects

| Owner | Owned state/effects | Allowed dependencies |
| --- | --- | --- |
| runtime-probe.ts | HTTP admission, expiry, instance-local receipt observations | Node crypto/timers, shared empty-control and native schedule readers, injected protected operation |
| synthetic-lifecycle.ts | Per-invocation synthetic provider and Alchemy state | Alchemy and Effect |
| index.ts | Runtime credential checks, DB/SDK client lifetime, composition | Handler, synthetic engine, Node crypto, pg, OCI SDK |
| deployment.ts | Closed environment map; no file or cloud access | No imports |
| scripts/ | Private inputs, admin/setup requests, journals and CLI output | Other scripts, neon.ts, deployment allowlist; installed SDKs/Node |
| tools/ | Offline source analysis, Git inventory and verification | Pinned parser, Node APIs, pinned scanner |

The AST gate covers imports/re-exports, type imports and literal dynamic imports.
Declaration-level `import type` and `export type` obey ownership boundaries and
are erased from the runtime graph. The root compiler preserves inline-only
`{ type T }` edges under `verbatimModuleSyntax`, including Pages modules loaded
by the proxy tests. The Angular compiler erases these bindings in browser code.

History and Retry composition imports their retained adapters for typed
operations. The package allowlist grants the PostgreSQL driver to the adapters.
They own credentials, role checks and connection lifetimes.
The standalone `scripts/managed-bucket-owner-receipt.ts` command alone may import
`src/managed-bucket/owner-intake.ts` to construct the independent owner capability.
The import gate rejects production imports of the command itself.

The web graph covers `ui/src/`, `ui/edge/` and `ui/functions/`. The harness
prefers an exact source file, then uses TypeScript's bundler rules, including
Angular extensionless imports and Pages `.js` specifiers for TypeScript.
Browser imports of Pages code, backend code and server tooling fail the
boundary check even for types. Pages routes may import the same-origin proxy.
The backend, Pages and browser share the Inventory and OCI storage projections
in `contracts/`. Inventory reuses the neutral History ID and timestamp rules.
The web re-exports resolve to the shared sources in development. Read-only staging
copies the contracts into the standalone Pages root.
The graph uses the repository source inventory for local relative imports and
explicit type syntax to distinguish erased edges. The inventory follows an
unstaged move to its new path and rejects symlinks. Builds still verify
package resolution and bundling.

New src owners fail until registered. This is not proof of purity: ambient fetch,
indirect loader aliases and behavior inside dependencies require tests/review.
The scanner checks real comment tokens, not fixture strings. Test skip/focus
detection and baseline retention cover conventional static node:test
declarations, not arbitrary test factories or assertion semantics. Keep that
limitation visible when extending tests.

## Commands and failure handling

| Point | Command | Response to failure |
| --- | --- | --- |
| Focused edit | Existing slice test or `pnpm test:harness` | Run checks for the affected boundary |
| Fast verification / hook | `pnpm check:fast` | Fix floor, style, type, contract or import failure |
| Dependency audit / pre-push hook | `pnpm check:audit` | Check both lockfiles for high or critical advisories before pushing |
| Pre-PR / CI | `pnpm check` | Application and browser tests, bundles, secret scan and dependency audits |
| Dependency graph | `pnpm check:dependencies` | Check package ownership and cycles after installing both frozen lockfiles |
| Seeded backend coverage | `pnpm test:coverage` | Replay seed 211 and inspect the compiled backend source report |
| DB boundary | `BERTH_TEST_POSTGRES_PORT=<loopback-port> pnpm test:setup-db` | Use a fresh disposable DB; never substitute a remote URL |

`pnpm typecheck:pages` checks every Pages handler and edge module with Worker
types. `pnpm typecheck:playwright` checks the Playwright configuration, tests
and fixtures with Node and DOM types. Both are no-emit projects in the fast gate.
The Angular, Pages and Playwright configurations share
`exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `noImplicitOverride`,
`noImplicitReturns` and `verbatimModuleSyntax`. The full gate checks Angular
templates through the AOT build. Full production Chromium verification also checks
connected Infrastructure for zero axe violations after rendering an Inventory row
and an OCI storage allowance reading, using the same WCAG tags as History.

`pnpm check:effect` runs [Effect-tsgo 0.74.1](https://github.com/Effect-TS/tsgo/blob/e638160/README.md)
in standalone diagnostics mode with `tsconfig.effect.json`. The release supports
TypeScript 7.0.2, and the project inherits the backend compiler's file set and
type options. The fast gate runs the command in strict mode, so every reported
Effect warning and error blocks verification. A harness test runs the same gate
in an isolated project. It checks that the HTTP client Layer passes in its
owning file, that the same usage outside that file causes a failing exit, and
that the production checker rejects a floating Effect or a service whose members
all expose an implementation requirement. Add `--list-files` to see the files
checked. The existing `pnpm typecheck` runs the native compilers independently.

The Effect diagnostics control introduced in #219 permits exactly the four
unstable export and file pairs below. The `unstableApiUsage` diagnostic applies
to those exports in every other file and to other unstable exports in these
files. Review the export and owner pairs and their uses when updating `effect`
or `@effect/sql-pg` from 4.1.4, Alchemy from 2.0.0-beta.86, or the diagnostics
tool.

| Export | Owner and use |
| --- | --- |
| `effect/http/FetchHttpClient#layer` | `src/trial/state-probe.ts` builds the HTTP client required by Alchemy's synthetic HTTP state adapter. |
| `effect/http/FetchHttpClient#Fetch` | `src/trial/state-probe.ts` injects the per-phase transport that pins the origin, rejects redirects, and bounds dispatches and time. |
| `@effect/sql-pg/PgClient#make` | `tests/integration/state-contract.test.ts` opens independent scoped pools for the native Alchemy state candidate on disposable PostgreSQL. |
| `effect/reactivity/Reactivity#layer` | `tests/integration/state-contract.test.ts` supplies the SQL client's required reactivity service within the pool scope. |

`pnpm test:coverage` builds and runs the ordinary backend Node suite with seed 211.
The `verify` job prints the report for `dist/src/**/*.js`. The initial snapshot
on base `b6cbccb` with Node 24.22.3 was 314 passing tests, with 85.42% lines,
85.25% branches and 80.74% functions. Coverage is informational and test failures
still fail the step. [Node test runner](https://nodejs.org/download/release/v24.22.3/docs/api/test.html#collecting-code-coverage)

`pnpm check:dependencies` runs Knip 6.49.0 with blocking dependency and cycle
diagnostics across both packages. The combined pass in `knip.js` follows root
scripts and tests into UI files, including the Angular ESLint configuration
invoked by the root lint script. A second pass roots Knip in `ui/` and checks
unlisted imports against the UI manifest. Both passes use `ui/knip.json` for the
read-only, Pages and test inputs, and the Angular CLI plugin discovers the
browser bootstrap. The existing architecture import and cycle checks run through
`pnpm check`. The signed upload test imports
`fflate` directly for ZIP inspection. CI gets Playwright from the UI
installation, Gitleaks from its verified release and OpenSSL from the runner.
[Knip severity rules](https://knip.dev/features/rules-and-filters) and
[directory option](https://knip.dev/reference/cli#--directory-dir)

Isolated removal checks on `b6cbccb` used fresh installs and the existing compiler
and local bundle commands:

| Candidate | Result |
| --- | --- |
| `@alchemy.run/cloudflare` | Retained. Removal prevented the documented [Worker build](docs/trial/cloudflare-state-evidence.md#reproduce-the-qualification) from resolving its imports. |
| `@types/node-fetch` | Retained. Removal caused TS7016 in the OCI SDK's declaration for the X.509 certificate supplier. |
| `@types/react` | Direct dependency removed after compiler, bundle and focused tests passed. Alchemy still resolves 19.3.0 through `@alchemy.run/sigil` in the frozen lockfile. |

`pnpm lint:spacing` adds ESLint Stylistic's
[`padding-line-between-statements`](https://eslint.style/rules/padding-line-between-statements)
to the existing Biome checks. Require a blank line before and after function
declarations (plain, async, named exports and default exports), including before
the next declaration's leading JSDoc. Arrow expressions, class methods and overload
signatures are outside this declaration-spacing rule. Biome remains the formatter.
The pinned Babel parser reads TypeScript syntax without depending on the native
TypeScript build compiler's AST API. No Babel transforms or emitted code are used.
The gate covers `src`, `scripts`, `tests`, `tools`, `neon.ts` and its own config;
`pnpm lint` includes it, so the existing hook and CI enforce it automatically.
To fix violations, run `pnpm lint:spacing --fix`, then `pnpm check:fast`.
Synthetic controls in `tests/spacing.test.mjs` exercise rejection, correct spacing,
comment attachment, exported declarations and preservation of fixture strings.

Use the package.json Node/pnpm pins and run `pnpm install --frozen-lockfile`,
`pnpm ui:install` and `pnpm --dir ui exec playwright install chromium`. `pnpm check` needs **Gitleaks 8.30.1** on PATH. Use the checksum-verified
Linux x64 installation commands in .github/workflows/ci.yml; do not use an unverified
binary or silently skip the scanner. Other operating systems need their own verified
release artifact. Checks fail if the tool, registry, Git ancestor or input is missing.

Local floor checks use the merge base of HEAD and fetched origin/main. Fetch main
before qualification; `node tools/floor.mjs <full-ancestor-SHA>` reproduces a baseline.
PR CI runs the base revision's floor implementation, with a one-time bootstrap
restricted to PR #28's merge SHA. The floor permits an unchanged command followed
by ` && pnpm run namespace:check` when that additional script exists. It blocks
removing/renaming literal baseline tests or replacing an existing verification command.

The local hooks are opt-in. Inspect
`git config --get core.hooksPath`; if unused, enable with:

```bash
git config --local core.hooksPath .githooks
```

The pre-commit hook requires tracked and unignored worktree inputs to match
the index. The pre-push hook checks both lockfiles from each branch or tag
commit being pushed, including when those lockfiles are unchanged. GitHub CI
still runs its own audits. Neither hook stages or changes repository files.

## Local bucket provisioning

Set `BERTH_TEST_POSTGRES_PORT` to the disposable loopback PostgreSQL service
and run `pnpm test:bucket-provisioning-db`, `pnpm test:managed-bucket-db`
and `pnpm test:bucket-provisioning-browser`. The managed hosting suite installs
the restricted login migration and intercepts requests from the signed OCI SDK.
See the [managed hosting guide](docs/trial/managed-bucket-hosting.md).
The browser suite closes the signed-in context, delivers the native schedule
envelopes from the test process, then signs in again to read Infrastructure and
History. The staged read-only release has no bucket approval route or controls.

Each local approval offer shows its scope, approval deadline and fixed execution
deadline 15 minutes from review. The owner can request a future start within
that window, while the reviewed evidence is current. The plan binds the chosen
start and must be approved before it. Earlier deliveries spend no provider
requests on that plan. An older approval retains its original deadline when the
fixture ledger is upgraded. The scheduled handler checks current saved
evidence for the same private Standard plan before it reserves a create request.
It records waiting when name or allowance evidence cannot qualify, and retries the
local evidence check at most 30 times including the initial check, with at least
30 seconds after each recorded wait. Local evidence checks spend no OCI requests.
A materially changed or expired plan requires fresh approval.

The loopback owner action can cancel from History until the create reservation
commits. Both transactions use the same tenancy lock. A committed reservation
stays available for reconciliation even when the provider reply or claim is lost.
Successful buckets stay present past expiry, with 40 requests protected for
separately authorized cleanup until verified removal evidence is recorded.
The staged read-only release publishes no cancellation route or control.

The local owner can verify an eligible bucket row using its saved managed
instance ID. The ledger requires one current monthly request beyond existing
charges and holds, including the protected cleanup reserve. It reserves a
single read for up to two seconds and throttles repeats for that instance for
five seconds. Shared accounting includes committed Verify reads separately from
the preserved provisioning tally. A complete, authoritative observation must
match the saved target and ownership marker within the read window. The latest qualifying
presence remains dated when a later check is uncertain. If Verify confirms an
unresolved create, the linked History detail shows its dated evidence and
retains the original operation outcome. The tenancy slot reopens, and prior
dispatches with unknown charges remain in shared request accounting. Only the
separate trusted removal evidence adapter can clear a row. The staged read-only
release omits the Verify control and route.

## Enforcement limits

- The TypeScript AST parser is developer tooling. Backend compilation uses its own
  pinned TypeScript compiler. The Angular compiler is pinned separately in `ui/`.
- Legacy scripts still need documentation backfill before the documentation gate
  can expand.
- Changes to assertions under preserved titles and changes to the sensors need
  review. The floor checks commands and test inventory, not assertion semantics.
- CI reports the stable `Berth verification / check` result. A GitHub ruleset is
  needed to require it and enforce code-owner approvals.
- Verification uses disposable PostgreSQL and synthetic provider fixtures. Live
  work follows the separately authorized scope and evidence requirements in SPEC.md.

## Local TLS fixture setup

Put the OpenSSL 3 CLI on PATH before running `pnpm test` or `pnpm check`.
The PostgreSQL authentication tests generate a temporary certificate and key
for their loopback TLS server.

## Local scanner setup (Linux x64)

These are installation commands, not a step run on every check. Choose a persistent
user-owned tools directory and add it to PATH; the repository does not change shell
startup files or require a global privileged install.

```bash
BERTH_TOOLS_DIR="$HOME/.local/share/berth-tools"
mkdir -p "$BERTH_TOOLS_DIR"
curl --fail --silent --show-error --location \
  --output "$BERTH_TOOLS_DIR/gitleaks.tar.gz" \
  https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz
printf '%s  %s\n' \
  551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb \
  "$BERTH_TOOLS_DIR/gitleaks.tar.gz" | sha256sum --check && \
  tar -xzf "$BERTH_TOOLS_DIR/gitleaks.tar.gz" -C "$BERTH_TOOLS_DIR" gitleaks
export PATH="$BERTH_TOOLS_DIR:$PATH"
gitleaks version
```

Expected version: `8.30.1`. A mismatch fails `pnpm secrets`. Review and update the
scanner constant, CI checksum/version and these installation instructions together.

The fenced-state SQL sensor runs as `pnpm run test:fenced-db` after
`test:setup-db` against the disposable loopback PostgreSQL fixture. It exercises
actual transactions, permissions, takeover and backend termination. CI invokes it
explicitly; ordinary `pnpm test` runs only the adapter's deterministic unit tests.
Live Neon proof remains opt-in; see docs/trial/fenced-postgres.md.

`build:checkpoint` packages the independent hosted fenced-state proof. CI runs
`test:checkpoint-db` after the disposable DB bootstrap and adapter tests. Its
HTTP/credential tests are included in `pnpm test`; cloud deployment and schedules
are explicit operator actions outside all verification gates.

`pnpm test:ledger-db` exercises the owner-installed operation ledger against the
same disposable loopback PostgreSQL fixture, after `test:setup-db`. CI runs its
concurrency, protected-budget and actual backend-termination tests without cloud
credentials. `pnpm test` includes the ledger boundary's deterministic unit tests.

## Recovery CI partitions

Issue #51 separates ordinary verification (`verify`) from four `recovery` jobs.
Every job retains its 15-minute deadline. Each recovery job starts its own pinned
PostgreSQL service and bootstraps it before running the unchanged
`pnpm run test:recovery-db` command. `fail-fast: false` lets the other shards finish
if one fails; it does not turn failures into success. The stable `check` job runs
after both job groups and requires each result to be `success`, including when a
dependency failed, was canceled or skipped. Branch protection should require this
`check` result; external protection settings are not changed by the repository.

The crash suite discovers the same seven baseline trajectories on each shard,
sorts unique semantic labels and assigns label index modulo four. All assertions,
seeds, process kills, SQL fixtures, action/request budgets and test timeouts remain.
Each shard also runs the other recovery and security tests in full. This duplicates
some setup/work to reduce wall-clock runtime; it is not a reduction in coverage.
Unit tests prove deterministic, balanced, disjoint, complete partitioning and reject
invalid/empty shards. Workflow tests require all four matrix entries and exercise
the actual final shell gate against success/failure/cancellation/skipping outcomes.

Local reproduction, after `test:setup-db` on a fresh loopback database:

```bash
BERTH_TEST_POSTGRES_PORT=your_port BERTH_RECOVERY_SHARD=1/4 pnpm run test:recovery-db
```

Repeat with `2/4`, `3/4`, `4/4`; parallel runs need separate databases/ports.
Omit `BERTH_RECOVERY_SHARD` to retain the complete original local run. The existing
`BERTH_RECOVERY_POINT` diagnostic filter is local-only and cannot be combined with
a shard; CI rejects it. Diagnostic output records discovered and selected counts.
A canceled shard is incomplete and cannot establish checkpoint success.

GitHub semantics: [job dependencies and always()](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-jobs).

Local validation for #51 (2026-11-15): four fresh PostgreSQL 17 containers, each
bootstrapped with the real permission suite. All shards passed 47 tests each,
including repeated non-matrix recovery/security cases, with no skips/cancellations.
Their 34-label sets formed a disjoint union of all 136 discovered crash sites;
observed labels matched the selector's assignment. Full shard times were 147.3,
158.9, 151.1 and 155.0 seconds. Shard 1's main matrix accounted for 112.9 seconds.
These timings include shared local CPU contention, not hosted-runner setup; the
new PR's hosted CI must still confirm its runtime margin. No timeout was increased.
The full local check passed 146 application and 25 harness tests. A mutated selector
assigning every shard the same slice failed the completeness test as intended.
