import { DatePipe, DecimalPipe } from "@angular/common";
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
  signal,
  ViewEncapsulation,
} from "@angular/core";
import { MatButtonModule } from "@angular/material/button";
import { MatCard } from "@angular/material/card";
import { MatFormFieldModule } from "@angular/material/form-field";
import { MatInputModule } from "@angular/material/input";
import { RouterLink } from "@angular/router";
import type { BucketReviewBlocker } from "../../../contracts/bucket-review";
import { isBucketName } from "../../../contracts/bucket-review-path";
import {
  monthlyAllowance,
  storageAllowance,
} from "../../../contracts/oci-storage";
import { bucketNameRefreshPath } from "../../owner-access/bucket-name-refresh-path";
import { bucketApprovalPath } from "../../owner-access/bucket-review-path";
import type { InventoryInstance } from "../inventory-model";
import { warningMessage, warningThreshold } from "../oci-allowance-model";
import { BucketNameRefreshPanel } from "./bucket-name-refresh-panel";
import { BucketNameRefreshStore } from "./bucket-name-refresh-store";
import { BucketReviewStore } from "./bucket-review-store";

const refreshEnabled = bucketNameRefreshPath !== null;
const evidenceStatus = { unknown: "Unknown", stale: "Stale" } as const;

const blockerMessage: Record<BucketReviewBlocker, string> = {
  "name-unverified":
    "Availability and ownership of this name could not be verified.",
  "account-unverified": "Always Free-only eligibility could not be verified.",
  "storage-unverified":
    "Verified shared storage headroom is unavailable. Refresh the saved storage reading and review again.",
  "storage-exhausted":
    "Shared storage allowance is exhausted. Review again when sufficient storage is available.",
  "requests-unverified":
    "Verified monthly OCI request headroom is unavailable. Refresh request evidence and review again.",
  "request-accounting-unverified":
    "Berth could not account for all recent dispatches and active reserves. Check Operation history for unresolved work.",
  "requests-insufficient":
    "Insufficient monthly requests for the operation and protected cleanup reserve. Review again when requests are available.",
  "setup-target-unready":
    "The managed runtime has not been verified for the saved provider targets. Open the owner Setup site to check readiness.",
  "execution-start-unavailable":
    "The requested start falls outside this review’s valid window. Choose a future start within the current window or leave the scheduled start blank.",
};

/** Present the owner review and available approval action in Infrastructure. */
@Component({
  selector: "berth-bucket-review-panel",
  imports: [
    BucketNameRefreshPanel,
    DatePipe,
    DecimalPipe,
    MatButtonModule,
    MatCard,
    MatFormFieldModule,
    MatInputModule,
    RouterLink,
  ],
  providers: [BucketReviewStore, BucketNameRefreshStore],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: "./bucket-review-panel.html",
  styleUrl: "./bucket-review-panel.css",
  encapsulation: ViewEncapsulation.None,
})
export class BucketReviewPanel {
  protected readonly store = inject(BucketReviewStore);
  protected readonly refreshPending = refreshEnabled
    ? inject(BucketNameRefreshStore).pending
    : () => false;
  protected readonly refreshEnabled = refreshEnabled;
  protected readonly scheduleAvailable = signal(false);
  protected readonly name = signal("");
  protected readonly start = signal("");
  protected readonly invalidName = signal(false);
  protected readonly blockerMessage = blockerMessage;
  protected readonly evidenceStatus = evidenceStatus;
  protected readonly warnings = computed(() => {
    const result = this.store.display();
    if (result?.kind !== "plan") {
      return [];
    }
    const alerts: string[] = [];
    for (const [label, meter, limit] of [
      ["Storage", result.storage, storageAllowance],
      ["Monthly API requests", result.requests, monthlyAllowance.requests],
      ["Outbound transfer", result.outbound, monthlyAllowance.outbound],
    ] as const) {
      if (meter.status === "current") {
        const threshold = warningThreshold(meter.used, limit);
        if (threshold !== null) {
          alerts.push(`${label} · ${warningMessage[threshold]}`);
        }
      }
    }
    return alerts;
  });

  readonly currentMatch = input.required<InventoryInstance | null>();
  readonly matchedInstance = output<InventoryInstance | null>();

  /** Invalidate a plan when the exact entered name changes. */
  protected update(value: string) {
    this.name.set(value);
    this.start.set("");
    this.scheduleAvailable.set(false);
    this.invalidName.set(false);
    this.store.reset();
    this.matchedInstance.emit(null);
  }

  /** A change to the requested time needs its own review and approval ID. */
  protected updateStart(value: string) {
    this.start.set(value);
    this.store.reset();
    this.matchedInstance.emit(null);
  }

  /** Send the exact OCI name and, if entered, interpret the displayed time as UTC. */
  protected async review(event: Event) {
    event.preventDefault();
    const name = this.name();
    this.invalidName.set(!isBucketName(name));
    if (!this.invalidName()) {
      this.matchedInstance.emit(null);
      const start = this.start();
      const scheduled = start ? new Date(`${start}Z`) : null;
      if (scheduled && !Number.isFinite(scheduled.getTime())) {
        return;
      }
      const result = await this.store.review(name, scheduled?.toISOString());
      if (result && this.store.result() === result) {
        const displayed = this.store.display();
        if (
          bucketApprovalPath !== null &&
          displayed?.kind === "plan" &&
          displayed.approval &&
          !displayed.expired
        ) {
          this.scheduleAvailable.set(true);
        }
        this.matchedInstance.emit(
          result.kind === "inventory" ? result.instance : null,
        );
      }
    }
  }

  /** Defer approval while the latest saved name refresh is still pending. */
  protected approve() {
    if (!this.refreshPending()) {
      void this.store.approve();
    }
  }
}
