import {
  ChangeDetectionStrategy,
  Component,
  computed,
  type OnInit,
  signal,
  ViewEncapsulation,
} from "@angular/core";
import { MatButton } from "@angular/material/button";
import {
  decodeSetupReadiness,
  type SetupCreationReadiness,
  type SetupReadiness,
} from "../../contracts/setup-readiness";

/** Owner-facing next steps for new creation without gating History on provider evidence. */
const messages: Record<SetupCreationReadiness, string> = {
  "check-required":
    "Check the saved provider targets before reviewing a new bucket.",
  "neon-target-required": "Select and save a Neon branch in Setup.",
  "oci-target-required": "Select and save an OCI compartment in Setup.",
  "neon-access-unverified":
    "Reconnect to the saved Neon branch and verify its read-write compute endpoint.",
  "oci-access-unverified":
    "Reconnect to the saved OCI compartment and check Object Storage access.",
  "managed-target-mismatch":
    "Configure the managed runtime for the saved Neon branch and OCI compartment, then check again.",
  "managed-unavailable":
    "Could not verify the managed runtime. Check its Setup connection and try again.",
  "review-available":
    "The managed runtime matches the saved targets. Open a bucket review to check fresh OCI evidence and choose an execution window.",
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
export class SetupReadinessPanel implements OnInit {
  protected readonly readiness = signal<SetupReadiness | null>(null);
  protected readonly pending = signal(false);
  protected readonly error = signal("");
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

  /** Load navigation before running any provider checks. */
  ngOnInit() {
    void this.load("GET");
  }

  /** Check only on owner submission. Keep History usable during independent failures. */
  protected async load(method: "GET" | "POST") {
    if (this.pending()) {
      return;
    }
    this.pending.set(true);
    this.error.set("");
    const previous = this.readiness();
    if (previous && method === "POST") {
      this.readiness.set({ ...previous, creation: "check-required" });
    }
    try {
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
        this.readiness.set(null);
        this.error.set(
          "Owner sign-in required. Reload Setup to sign in again.",
        );
        return;
      }
      if (!response.ok) {
        throw new Error("Unavailable operation readiness");
      }
      this.readiness.set(decodeSetupReadiness(await response.json()));
    } catch {
      this.error.set("Could not check operation readiness. Try again.");
    } finally {
      this.pending.set(false);
    }
  }
}
