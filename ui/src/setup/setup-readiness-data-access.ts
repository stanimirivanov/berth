import { decodeSetupReadiness } from "../../contracts/setup-readiness";

/** Report denied owner access without retaining provider or transport details. */
export class SetupReadinessDenied extends Error {}

/** Read History navigation or check the current managed targets under owner access. */
export async function readSetupReadiness(method: "GET" | "POST") {
  const response = await fetch("/api/setup/readiness", {
    method,
    credentials: "same-origin",
    cache: "no-store",
    redirect: "manual",
  });
  if (
    response.status === 401 ||
    response.status === 403 ||
    response.type === "opaqueredirect"
  ) {
    throw new SetupReadinessDenied();
  }
  if (!response.ok) {
    throw new Error("Unavailable operation readiness");
  }
  const readiness = decodeSetupReadiness(await response.json());
  if (method === "GET" && readiness.creation !== "check-required") {
    throw new Error("Invalid readiness navigation");
  }
  return readiness;
}
