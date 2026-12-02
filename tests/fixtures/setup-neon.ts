import assert from "node:assert/strict";
import { setupAccessBindings, setupPublicKeys } from "./setup.ts";

/** Synthetic credentials and named targets for the Neon Setup journeys. */
export const neonFixture = {
  initial: "synthetic-fixture-key",
  writerHost: "ep-fixture.us-east-2.aws.neon.tech",
  replacement: "synthetic-replacement-key",
  wrongProject: "synthetic-other-project-key",
  rejected: "synthetic-rejected-key",
  project: { id: "violet-hill-123", name: "Berth project" },
  branch: { id: "br-calm-brook-456", name: "Trial branch" },
  main: { id: "br-sunny-grove-789", name: "Main branch" },
  otherProject: { id: "quiet-field-987", name: "Other project" },
};

/** Generate a separate, ephemeral key for each local owner's store. */
export function setupCredentialKey() {
  return btoa(
    String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))),
  );
}

/** Serve only the expected synthetic Access and Neon endpoints. */
export function setupNeonProvider() {
  const {
    initial,
    replacement,
    wrongProject,
    project,
    branch,
    main,
    otherProject,
  } = neonFixture;
  const projectPath = `/api/v2/projects/${project.id}`;
  const branchPath = `${projectPath}/branches/${branch.id}`;
  const requests: { path: string; credential: string }[] = [];
  const fixture = {
    revoked: false,
    branchAvailable: true,
    branchName: branch.name,
    requests,
    listProjects: undefined as
      | ((cursor: string | null) => Response)
      | undefined,
    pauseBranch: undefined as (() => Promise<void>) | undefined,
    fetch: (async (target, options): Promise<Response> => {
      const url = new URL(String(target));
      if (url.origin === setupAccessBindings.BERTH_SETUP_ACCESS_ISSUER) {
        return setupPublicKeys(target);
      }
      assert.equal(url.origin, "https://console.neon.tech");
      assert.equal(options?.method, "GET");
      assert.equal(options?.cache, "no-store");
      assert.equal(options?.redirect, "manual");
      assert.equal(url.searchParams.has("org_id"), false);
      const authorized = new Headers(options?.headers).get("authorization");
      assert.match(authorized ?? "", /^Bearer /);
      const credential = authorized?.slice(7) ?? "";
      requests.push({ path: `${url.pathname}${url.search}`, credential });
      if (credential === wrongProject) {
        return url.pathname === "/api/v2/projects"
          ? Response.json({ projects: [otherProject] })
          : Response.json({ diagnostic: credential }, { status: 404 });
      }
      if (
        (fixture.revoked || credential !== initial) &&
        credential !== replacement
      ) {
        return Response.json({ diagnostic: credential }, { status: 401 });
      }
      switch (url.pathname) {
        case "/api/v2/projects":
          return (
            fixture.listProjects?.(url.searchParams.get("cursor")) ??
            Response.json({ projects: [{ ...project, internal: credential }] })
          );
        case projectPath:
          return Response.json({ project });
        case `${projectPath}/branches`:
          return url.searchParams.has("cursor")
            ? Response.json({
                branches: [
                  {
                    ...branch,
                    name: fixture.branchName,
                    project_id: project.id,
                  },
                ],
              })
            : Response.json({
                branches: [{ ...main, project_id: project.id }],
                pagination: { next: "next+page=" },
              });
        case `${projectPath}/branches/${main.id}`:
          return Response.json({ branch: { ...main, project_id: project.id } });
        case `${branchPath}/endpoints`:
          return Response.json({
            endpoints: [
              {
                host: neonFixture.writerHost,
                project_id: project.id,
                branch_id: branch.id,
                type: "read_write",
                disabled: false,
              },
            ],
          });
        case branchPath:
          await fixture.pauseBranch?.();
          return fixture.branchAvailable
            ? Response.json({
                branch: {
                  ...branch,
                  name: fixture.branchName,
                  project_id: project.id,
                },
              })
            : Response.json({ diagnostic: credential }, { status: 404 });
        default:
          throw new Error("Unexpected Neon read");
      }
    }) satisfies typeof fetch,
  };
  return fixture;
}
