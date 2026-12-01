import { DatePipe } from "@angular/common";
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  ViewEncapsulation,
} from "@angular/core";
import { MatButtonModule } from "@angular/material/button";
import type { NameRefreshGap } from "../../../contracts/bucket-name-refresh";
import { BucketNameRefreshStore } from "./bucket-name-refresh-store";

const reasonMessage: Record<NameRefreshGap, string> = {
  "invalid-request": "Berth could not accept this refresh request.",
  "account-unverified": "Always Free-only eligibility could not be verified.",
  "headroom-unknown": "Monthly OCI request headroom is unknown.",
  "headroom-stale": "Monthly OCI request evidence is stale.",
  "insufficient-headroom": "Monthly OCI request headroom is insufficient.",
  "diagnostic-headroom-known":
    "Monthly OCI request headroom is known. Use Refresh name evidence.",
  "cleanup-unverified":
    "Berth could not verify the absence of an active cleanup reserve.",
  "cleanup-reserve-active": "A protected cleanup reserve is active.",
  "diagnostic-limit-reached": "This month's diagnostic refresh has been used.",
  "evidence-unavailable": "Saved account or request evidence is unavailable.",
  expired: "The refresh deadline passed before coverage was complete.",
  "period-ended": "The UTC billing month ended before coverage was complete.",
  "provider-timeout": "An OCI request did not complete before its deadline.",
  "provider-failed": "OCI did not return a successful response.",
  "invalid-reply": "An OCI response was invalid.",
  "wrong-scope": "An OCI response did not match the configured scope.",
  paginated: "OCI returned a paginated response. Coverage is incomplete.",
  "partial-coverage": "OCI did not confirm full coverage.",
  "compartment-lifecycle-unverified":
    "A compartment's lifecycle state could not be verified.",
  "listing-limit-exceeded":
    "Coverage requires more than seven compartment listings.",
};

/** Present the durable refresh and its bounded diagnostics in the managed owner panel. */
@Component({
  selector: "berth-bucket-name-refresh-panel",
  imports: [DatePipe, MatButtonModule],
  providers: [BucketNameRefreshStore],
  templateUrl: "./bucket-name-refresh-panel.html",
  styleUrl: "./bucket-name-refresh-panel.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
  encapsulation: ViewEncapsulation.None,
})
export class BucketNameRefreshPanel {
  protected readonly store = inject(BucketNameRefreshStore);
  protected readonly reasonMessage = reasonMessage;
  protected readonly phase = computed(() => {
    const attempt = this.store.status()?.attempt;
    if (!attempt) {
      return "No refresh recorded";
    }
    if (attempt.phase === "pending") {
      return attempt.dispatches === 0 ? "Queued" : "Running";
    }
    return attempt.phase === "complete" ? "Complete" : "Incomplete";
  });
}
