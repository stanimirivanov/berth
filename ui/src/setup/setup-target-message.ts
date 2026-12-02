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
