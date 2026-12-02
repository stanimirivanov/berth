import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  output,
  ViewEncapsulation,
} from "@angular/core";
import { MatButton } from "@angular/material/button";
import type {
  SetupCreationReadiness,
  SetupReadiness,
} from "../../contracts/setup-readiness";

/** Owner-facing next steps for new creation without gating History on provider evidence. */
const messages: Record<SetupCreationReadiness, string> = {
  "check-required":
    "Check the saved provider targets before reviewing a new bucket.",
  "neon-target-required": "Select and save a Neon branch in Setup.",
  "oci-target-required": "Select and save an OCI compartment in Setup.",
  "neon-access-unverified":
    "Reconnect to the saved Neon branch and verify its read-write compute endpoint.",
  "managed-target-mismatch":
    "Configure the managed runtime for the saved Neon branch and OCI compartment, then check again.",
  "managed-unavailable":
    "Could not verify the managed runtime. Check its Setup connection and try again.",
  "review-available":
    "The managed runtime matches the saved targets. Open a bucket review to check OCI name and allowance evidence and see approval and execution timing.",
};

/** Display retained History access and the exact-target check as separate actions. */
@Component({
  selector: "berth-setup-readiness-panel",
  imports: [MatButton],
  templateUrl: "./setup-readiness-panel.html",
  styleUrl: "./setup-readiness-panel.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
  encapsulation: ViewEncapsulation.None,
})
export class SetupReadinessPanel {
  readonly readiness = input.required<SetupReadiness | null>();
  readonly pending = input.required<boolean>();
  readonly checkDisabled = input.required<boolean>();
  readonly error = input.required<string>();
  readonly check = output<void>();
  protected readonly message = computed(() => {
    const state = this.readiness();
    return state ? messages[state.creation] : "";
  });
  protected readonly historyUrl = computed(() => {
    const origin = this.readiness()?.operationsOrigin;
    return origin ? new URL("/operations", origin).href : null;
  });
  protected readonly reviewUrl = computed(() => {
    const state = this.readiness();
    return state?.operationsOrigin && state.creation === "review-available"
      ? new URL("/#bucket-review-title", state.operationsOrigin).href
      : null;
  });
}
