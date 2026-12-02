import { setupDraft } from "../../contracts/setup";

/** Read or start the draft through the Cloudflare Access-protected endpoint. */
export async function requestSetupDraft(save: boolean) {
  const response = await fetch("/api/setup", {
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    ...(save
      ? {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ stage: "started" }),
        }
      : {}),
  });
  if (response.status === 401) {
    return "denied";
  }
  if (!response.ok) {
    throw Error("Setup unavailable");
  }
  const value: unknown = await response.json();
  if (value && typeof value === "object" && "draft" in value) {
    if (setupDraft(value.draft)) {
      return "saved";
    }
    if (!save && value.draft === null) {
      return "empty";
    }
  }
  throw Error("Invalid Setup response");
}
