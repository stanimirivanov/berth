import { type SetupAccessBindings, setupOwner } from "../edge/setup-access.js";

/** Authorize the owner before serving the Angular shell for a direct Setup link. */
export async function onRequest(
  {
    request,
    env,
  }: {
    request: Request;
    env: SetupAccessBindings & {
      ASSETS: { fetch(request: Request): Promise<Response> };
    };
  },
  upstream?: typeof fetch,
): Promise<Response> {
  const access = await setupOwner(request, env, upstream);
  if (access !== "owner") {
    return new Response(
      access === "unauthorized"
        ? "Owner sign-in required."
        : "Setup is unavailable.",
      {
        status: access === "unauthorized" ? 401 : 503,
        headers: {
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
      },
    );
  }
  const asset = await env.ASSETS.fetch(
    new Request(request.url, { method: request.method }),
  );
  const response = new Response(asset.body, asset);
  response.headers.set("cache-control", "no-store");
  return response;
}
