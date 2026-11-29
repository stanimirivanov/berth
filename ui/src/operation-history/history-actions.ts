import { InjectionToken } from "@angular/core";
import type { OwnerRead } from "../owner-access/owner-session";

/** Confirm withdrawal of an exact provisioning operation through the owner action session. */
export interface HistoryActions {
  cancelProvisioning(
    operation: string,
    isCurrent: () => boolean,
  ): Promise<OwnerRead<{ kind: "cancelled" | "rejected" }>>;
}

/** The shell supplies the build's fixed same-origin History actions. */
export const HISTORY_ACTIONS = new InjectionToken<HistoryActions>(
  "History actions",
);
