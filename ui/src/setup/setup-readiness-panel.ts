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

/** Pair each creation state with the owner step that can move it forward. */
const guidance: Record<
  SetupCreationReadiness,
  { message: string; link: { href: string; text: string } }
> = {
  "check-required": {
    message: "Check the saved provider targets before reviewing a new bucket.",
    link: {
      href: "/setup#help-operation-readiness",
      text: "Help checking operation readiness",
    },
  },
  "neon-target-required": {
    message: "Select and save a Neon branch in Setup.",
    link: {
      href: "/setup#help-select-neon",
      text: "Help choosing a Neon target",
    },
  },
  "oci-target-required": {
    message: "Select and save an OCI compartment in Setup.",
    link: {
      href: "/setup#help-select-oci",
      text: "Help choosing an OCI target",
    },
  },
  "neon-access-unverified": {
    message:
      "Reconnect to the saved Neon branch and verify its read-write compute endpoint.",
    link: {
      href: "/setup#help-reconnect-neon",
      text: "Help reconnecting to the saved Neon branch",
    },
  },
  "managed-target-mismatch": {
    message:
      "Configure the managed runtime for the saved Neon branch and OCI compartment, then check again.",
    link: {
      href: "/setup#help-operation-readiness",
      text: "Help matching the managed runtime",
    },
  },
  "managed-unavailable": {
    message:
      "Could not verify the managed runtime. Check its Setup connection and try again.",
    link: {
      href: "/setup#help-operation-readiness",
      text: "Help checking the managed runtime connection",
    },
  },
  "review-available": {
    message:
      "The managed runtime matches the saved targets. Open a bucket review to check OCI name and allowance evidence and see approval and execution timing.",
    link: {
      href: "/setup#help-operation-readiness",
      text: "Help with bucket review and timing",
    },
  },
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
    return state ? guidance[state.creation].message : "";
  });
  protected readonly help = computed(() => {
    const state =
      this.error() || this.checkDisabled() ? null : this.readiness();
    return guidance[state?.creation ?? "check-required"].link;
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
