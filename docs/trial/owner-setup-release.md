# Owner Setup release

Publishing a GitHub Release tagged `vMAJOR.MINOR.PATCH` starts
`Berth owner release`. The workflow checks out the release event's commit,
checks the peeled tag against that commit and requires the commit to be reachable
from `origin/main`. It builds the separate owner Setup Pages artifact and
serializes production rollouts. Pull requests and pushes to `main` run
`Berth verification`, including the staged owner Pages compile and synthetic
failure and recovery tests. [GitHub release events](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#release)

## Configure once

1. In GitHub, create an active tag ruleset for `v*`. Enable **Restrict
   creations**, **Restrict updates** and **Restrict deletions**. Keep bypass
   access limited to the authorized publishing owner or administrator. GitHub
   runs the workflow from the tagged revision, so the ruleset controls who can
   choose code that can run with production credentials. Review existing `v*`
   tags and ensure each points to a verified `main` commit before allowing the
   environment to deploy it. [GitHub tag rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets#restrict-creations)
2. Set up a dedicated Direct Upload Pages project with production branch
   `main`, compatibility date `2024-11-11`, and Pages Functions set to fail
   closed. Keep the existing read-only Pages project in the same account. The
   workflow reads that project's production ID before and after deployment.
   [Pages Direct Upload](https://developers.cloudflare.com/pages/get-started/direct-upload/)
3. Configure Cloudflare Access for the owner production origin with an Allow
   policy limited to the owner's identity. Protect any other hostnames that
   reach the project, including the production `pages.dev` hostname and preview
   URLs. Set `BERTH_SETUP_ACCESS_ISSUER`, `BERTH_SETUP_ACCESS_AUDIENCE` and
   `BERTH_SETUP_OWNER_EMAIL` in the owner project's production settings. Add
   the plain-text production variables `BERTH_SETUP_PAGES_ACCOUNT_ID` and
   `BERTH_SETUP_PAGES_ORIGIN`, matching `CLOUDFLARE_ACCOUNT_ID` and
   `BERTH_OWNER_ORIGIN` below. The release verifies both against the pinned
   production destination, and Setup reads them from those bindings.
   [Pages Access settings](https://developers.cloudflare.com/pages/platform/known-issues/#enable-access-on-your-pagesdev-domain)
4. Create a dedicated D1 database once, apply the
   [Setup draft schema](../../sql/setup-draft.sql),
   [Neon Setup migration](../../sql/setup-neon.sql) and
   [OCI Setup migration](../../sql/setup-oci.sql) and
   [target activation migration](../../sql/setup-target.sql), and bind it as
   `BERTH_SETUP_DB` in production. Apply new Setup migrations to the existing
   database before publishing a release that uses them. These SQL
   files can be applied again and preserve existing rows. Keep the database ID and
   binding across releases and rollbacks. The release checks that binding and
   reads the saved draft through the authenticated Setup API. The release
   credentials only need Pages access.
   [Pages D1 bindings](https://developers.cloudflare.com/pages/functions/bindings/#d1-databases)
5. In the owner project's production settings, add an encrypted Pages secret
   named `BERTH_SETUP_CREDENTIAL_KEY` containing a base64-encoded random 32-byte
   key. Generate it once, save a copy in the owner's private secret manager and
   keep the same key across deployments. Berth uses AES-256-GCM with separate
   Neon and OCI contexts and keeps credential ciphertext on the server. If the encryption key is lost, install a new one and
   reconnect each provider with a valid credential for the saved scope.
   [Pages secrets](https://developers.cloudflare.com/pages/functions/bindings/#secrets)
6. Set **Deployment branches and tags** to **Selected branches and tags** for
   the GitHub environment `owner-setup-production`. Add one **Tag** rule with
   pattern `v*` and leave branch rules empty. Publishing an approved version
   is the deployment authorization. Add the environment variables and secrets
   below. [GitHub deployment environments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)

| Environment setting | Value |
| --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | Account containing the two Pages projects |
| `BERTH_OWNER_PAGES_PROJECT` | Dedicated owner project |
| `BERTH_READ_ONLY_PAGES_PROJECT` | Existing read-only project |
| `BERTH_OWNER_ORIGIN` | HTTPS owner production origin with no path or trailing slash |
| `BERTH_SETUP_ACCESS_ISSUER` | The owner's Access team origin, matching the Pages binding |
| `BERTH_SETUP_D1_ID` | UUID of the persistent owner Setup database |
| Secret `CLOUDFLARE_API_TOKEN` | Account-scoped Pages Write API token |
| Secret `BERTH_OWNER_ACCESS_SESSION` | Fresh application's `CF_Authorization` cookie value from the actual owner sign-in |

Use an authorized D1 administrator session to apply the SQL to the dedicated
Setup database. Substitute its name for `OWNER_SETUP_DATABASE`.

```bash
pnpm dlx wrangler@4.168.0 d1 execute OWNER_SETUP_DATABASE --remote --file=sql/setup-draft.sql
pnpm dlx wrangler@4.168.0 d1 execute OWNER_SETUP_DATABASE --remote --file=sql/setup-neon.sql
pnpm dlx wrangler@4.168.0 d1 execute OWNER_SETUP_DATABASE --remote --file=sql/setup-oci.sql
pnpm dlx wrangler@4.168.0 d1 execute OWNER_SETUP_DATABASE --remote --file=sql/setup-target.sql
```

To allow changing an existing target, configure the [managed operation ledger
bridge](managed-bucket-hosting.md#setup-target-activation) first. Set the Pages
production variable `BERTH_SETUP_TARGET_ORIGIN` to that managed Neon Function's
canonical HTTPS origin and set `BERTH_SETUP_TARGET_TOKEN` as a secret matching
the managed Function binding. Keep the origin and ledger identity across releases.
The first selection enrolls a target in Setup independently of the managed
runtime. Current-target reconnect works without the bridge before a ledger is
bound. When bound, Setup uses the ledger to find the active target on every
request and fails closed if the ledger is unavailable or changes identity.

Use **Change Neon target** or **Change OCI target** to verify separate credentials
and select a replacement. If an operation is active or a provider write still
needs reconciliation, the current target stays available for reconnect or key
rotation. Retry activation after the work settles. On an uncertain activation
response, reload Setup to see which target the ledger published. Keep both stores
when rolling back. After publishing a target revision, use a rollback release
that can resolve the ledger's revision pointer.

Setup checks the target displayed in the submitting tab before verifying a
reconnect, key rotation, or replacement. Reload the provider connection if
another tab has changed the target.

D1 keeps one editable draft per provider. The first activation attempt stages
one encrypted revision for that draft and selection. Retry the same selection
to reuse the staged revision. To select a different target after staging, open
a new draft. Successful activation, a reload that finds the revision published,
or a verified same-target rotation removes the exact draft used.

Staged revisions survive blocked and uncertain responses because a concurrent
request may still publish the same revision. Keep active and retained provider
configuration available to the releases and recovery procedures that reference
it. Treat D1 exports and backups as sensitive credential material and keep them
with the matching ledger state. Remove a staged revision only when publication
is ruled out and retained operations and rollback procedures no longer need it.

### Operation readiness

Set `BERTH_SETUP_OPERATIONS_ORIGIN` to the canonical HTTPS origin of the
managed Pages artifact. Configure the managed host with
`BERTH_SETUP_OPERATION_READINESS=required` and the readiness ledger migration.
The operations link opens retained History independently of provider readiness.
For new provisioning, use **Check operation readiness** in Setup after choosing
both targets. The check looks up the direct read-write compute endpoint of the
saved Neon branch and uses the exact OCI scope verified when the selection was
saved. The managed host matches these to its actual database and signer scope,
then confirms the current revision pair for 15 minutes. A changed target needs
a new check. Open the bucket review to check retained OCI name and allowance
evidence and see the approval and execution deadlines. [Neon branch endpoints](https://neon.com/docs/reference/api/branches/list-project-branch-endpoints)

In the Neon Console, open the organization that owns the project. Under
**Settings > API keys**, create a project-scoped API key for the project. Neon
grants the key Editor access to that project. Berth uses read-only Management
API requests to verify the resources the supplied key can reach. Neon requires
an organization ID to list an organization's projects with a personal key.
Berth Setup expects a key whose organization Neon can infer.
[Create project-scoped Neon API keys](https://neon.com/docs/manage/api-keys#create-project-scoped-organization-api-keys)

In Setup, connect with the project-scoped key, then select and save the project
and branch by name. When access is revoked or the key is replaced, reconnect
using a key that can access the saved project and branch. Berth verifies both
saved IDs before replacing the key.

In Setup, enter the OCI tenancy and user OCIDs, the tenancy's home region and
the signing key fingerprint. Choose the unencrypted RSA PEM for the registered
API key in the commercial OCI realm. Setup verifies tenancy and region
subscriptions through Identity, reads the signing tenancy's Object Storage
namespace and lists accessible compartments. Select and save the intended
existing compartment by name. If Setup reaches its list limit, search by exact
compartment name. Saving and reconnecting verify the exact active
compartment and a read-only bucket list scoped to it. The signing identity
needs access to inspect the tenancy, the compartment and its buckets.
[OCI signing keys](https://docs.oracle.com/en-us/iaas/Content/API/Concepts/apisigningkey.htm)

If OCI cannot authenticate the request, check the signing key details and
confirm the tenancy's home region. If Setup reports that credential storage
is unavailable, restore the original `BERTH_SETUP_CREDENTIAL_KEY` in Pages and
reload Setup. [OCI API error guidance](https://docs.oracle.com/en-us/iaas/Content/API/References/apierrors.htm#NotAuthenticated)

## Setup Help

The owner can open **Setup Help** at `/setup#setup-help` before starting a draft.
Links beside fields and blocked actions open the matching step in the same page.
The steps cover connecting Neon and OCI, choosing resources, reconnecting,
changing targets and checking operation readiness. The owner Setup artifact
includes both redacted examples.

## Publish and verify

1. Check that the release commit passed verification on `main`. Sign in to
   the owner production origin through Access and store the application cookie
   value privately in the deployment environment before publishing the release.
   Use the cookie issued to the owner origin. The team SSO cookie represents a
   different session. Renew the application cookie before each rollout and remove
   the secret after the run. [Cloudflare Access authorization cookies](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/)
2. Publish the release from the reviewed tag. If the owner project is empty,
   the workflow installs and verifies a maintenance deployment with no Setup or
   storage access. This gives the first rollout a production rollback target.
   Later rollouts verify the current owner deployment before uploading.
3. Check that the run verified the exact deployment ID and tagged revision,
   including the direct Setup shell, its same-origin JavaScript module and the
   saved draft read. At the first hosted rollout,
   sign in as the owner, open `/setup` directly and confirm the draft loads.
   Open `/setup` in a signed-out browser and confirm Access denies it. Confirm
   History and Inventory still load from their existing read-only site.
4. On the first hosted rollout with Neon Setup, confirm the owner sees the
   Neon API key field. Connect with the project-scoped key, choose the intended
   project and branch, and save. Reload `/setup` and confirm that the same names
   appear with verified access. This exercises the Neon migration and
   credential encryption configured above. Record only the outcome without
   copying the key into the release notes or logs.

The Actions deployment step logs an `upload-intent` before each upload. It records
the release revision, a unique attempt marker and the verified rollback
deployment ID when one exists. After Wrangler returns a deployment ID, the step
logs an `upload-receipt` and polls that exact deployment until it succeeds and
becomes canonical. Both records contain only IDs and release metadata.

When verification fails and that exact candidate is still canonical, the
workflow rolls back to the recorded anchor and verifies it again. The D1 binding
and rows persist because recovery changes the deployment only. If the run
reports an uncertain outcome or is interrupted, reconcile before publishing
again. Compare canonical production with the anchor and candidate IDs in the
step log. If the receipt is missing, find the attempt marker from
`upload-intent` in the Pages deployment's commit message and establish its
deployment ID and status. Wait for any pending upload to settle. If the
candidate is active and recovery is needed, use the recorded verified anchor in
the Pages rollback console. If a different deployment is active, review it
separately. Perform manual Pages deployments and rollbacks outside the workflow
run so they cannot race production changes.
[Cloudflare Pages rollbacks](https://developers.cloudflare.com/pages/configuration/rollbacks/)

From a local shell with `cloudflared` and `gh`, you can pass the application
token directly to GitHub without displaying it. Substitute the owner origin
and run this from the Berth checkout.

```bash
set -o pipefail
cloudflared access token -app=https://owner.example.com | tr -d '\n' |
  gh secret set BERTH_OWNER_ACCESS_SESSION --env owner-setup-production
```

[Cloudflare Access CLI](https://developers.cloudflare.com/cloudflare-one/tutorials/cli/) · [GitHub CLI secrets](https://cli.github.com/manual/gh_secret_set)

## Verify locally

Run `node --test tests/owner-release.test.mjs tests/workflows.test.mjs`,
`node scripts/package-owner-release.mjs fixture`, and `pnpm test:setup-browser`
with frozen dependencies and Chromium installed. These checks use synthetic
sessions and local fixtures. The staged browser suite follows Help links by
keyboard, reloads a Help step, checks that opening Help preserves selections,
and confirms that the examples load at mobile width.

When updating Help screenshots, use the staged Setup browser with the local
synthetic provider fixtures. Crop to the relevant form and use opaque masks
over every value field or selector. Inspect the exported images at full size.
The Neon example masks both resource names. The OCI example masks the tenancy
and user OCIDs, home region, fingerprint and file picker. Its crop excludes the
Pages origin, account ID and saved provider details.
