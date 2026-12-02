# Owner Setup release

Publishing a GitHub Release tagged `vMAJOR.MINOR.PATCH` starts
`Berth owner release`. The workflow checks out the release event's commit,
checks the peeled tag against that commit and requires the commit to be reachable
from `origin/main`. It builds the separate owner Setup Pages artifact and
serializes production rollouts. Pull requests and pushes to `main` run
`Berth verification`, including the staged owner Pages compile and synthetic
failure and recovery tests. [GitHub release events](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#release)

## Configure once

1. Set up a dedicated Direct Upload Pages project with production branch
   `main`, compatibility date `2024-11-11`, and Pages Functions set to fail
   closed. Keep the existing read-only Pages project in the same account. The
   workflow reads that project's production ID before and after deployment.
   [Pages Direct Upload](https://developers.cloudflare.com/pages/get-started/direct-upload/)
2. Configure Cloudflare Access for the owner production origin with an Allow
   policy limited to the owner's identity. Protect any other hostnames that
   reach the project, including the production `pages.dev` hostname and preview
   URLs. Set `BERTH_SETUP_ACCESS_ISSUER`, `BERTH_SETUP_ACCESS_AUDIENCE` and
   `BERTH_SETUP_OWNER_EMAIL` in the owner project's production settings.
   [Pages Access settings](https://developers.cloudflare.com/pages/platform/known-issues/#enable-access-on-your-pagesdev-domain)
3. Create a dedicated D1 database once, apply the
   [idempotent Setup schema](../../sql/setup-draft.sql), and bind it as
   `BERTH_SETUP_DB` in production. Keep its ID and binding across releases and
   rollbacks. The release checks that binding and reads the saved draft through
   the authenticated Setup API. The release credentials only need Pages access.
   [Pages D1 bindings](https://developers.cloudflare.com/pages/functions/bindings/#d1-databases)
4. Configure the GitHub environment `owner-setup-production` for `v*` tags.
   Add the environment variables and
   secrets below. [GitHub deployment environments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)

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
3. Check that the run verified the tagged revision. At the first hosted rollout,
   sign in as the owner, open `/setup` directly and confirm the draft loads.
   Open `/setup` in a signed-out browser and confirm Access denies it. Confirm
   History and Inventory still load from their existing read-only site.

If a candidate check fails, the workflow reports the failing check and
returns production to the verified deployment ID. The D1 binding and rows
persist because recovery changes the deployment only. If the job reports an
uncertain upload, fails to verify rollback, or stops mid-rollout, inspect the
owner project's active production deployment before rerunning. Use the
previous verified production deployment in the Pages rollback console if needed.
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
sessions and local fixtures.
