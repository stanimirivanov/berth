/** Identify the owner action that produced a Setup failure. */
export type SetupProviderAction = "connection" | "selection" | "activation";

/** Keep public error text and its Help destination together. */
export interface SetupProviderError {
  message: string;
  help: SetupProviderAction | "custody";
}

/** Route failed provider requests to the Help step that can unblock the owner. */
export function setupErrorHelp(
  action: SetupProviderAction,
  reason: unknown,
): SetupProviderError["help"] {
  switch (reason) {
    case "unauthorized":
    case "credential-rejected":
    case "credential-unavailable":
    case "organization-required":
      return "connection";
    case "custody-unavailable":
      return "custody";
    default:
      return action === "activation" &&
        reason !== "setup-changed" &&
        !setupTargetMessage(reason)
        ? "selection"
        : action;
  }
}

/** Explain why a different verified target could not become active. */
export function setupTargetMessage(reason: unknown): string | undefined {
  switch (reason) {
    case "active-operation":
      return "An operation is still active. Keep or reconnect the current target until it finishes.";
    case "unresolved-write":
      return "A provider write still needs reconciliation. Keep or reconnect the current target until it is reconciled.";
    case "activation-unavailable":
      return "Setup could not verify the operation state. Reload Setup to check the active target before trying again.";
    default:
      return undefined;
  }
}
