import { DatePipe } from "@angular/common";
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  inject,
  input,
  signal,
  ViewEncapsulation,
} from "@angular/core";
import { MatButtonModule } from "@angular/material/button";
import { RouterLink } from "@angular/router";
import {
  bucketRequestLimits,
  decodeBucketApproval,
} from "../../../contracts/bucket-review";
import {
  type BucketTeardownPlan,
  decodeBucketTeardownPlan,
} from "../../../contracts/bucket-teardown";
import { OWNER_SESSION } from "../../owner-access/owner-session";
import type { InventoryInstance } from "../inventory-model";

/** Review and approve a fixed teardown for the instance represented by this row. */
@Component({
  selector: "berth-bucket-teardown-panel",
  imports: [DatePipe, MatButtonModule, RouterLink],
  templateUrl: "./bucket-teardown-panel.html",
  styleUrl: "./bucket-teardown-panel.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
  encapsulation: ViewEncapsulation.None,
})
export class BucketTeardownPanel {
  private readonly owner = inject(OWNER_SESSION);
  private readonly life = inject(DestroyRef);
  readonly instance = input.required<InventoryInstance>();
  protected readonly protectedCleanupLimit = bucketRequestLimits.cleanup;
  protected readonly plan = signal<BucketTeardownPlan | null>(null);
  protected readonly operation = signal<string | null>(null);
  protected readonly pending = signal<"review" | "approve" | null>(null);
  protected readonly notice = signal("");

  /** Load this row's exact offer without issuing any provider request. */
  protected async review() {
    if (this.pending() || this.plan()) {
      return;
    }
    const row = this.instance();
    this.pending.set("review");
    this.notice.set("");
    const result = await this.owner.reviewTeardown(
      row.instance,
      (body) => {
        if (
          body &&
          typeof body === "object" &&
          "kind" in body &&
          body.kind === "rejected"
        ) {
          return null;
        }
        const plan = decodeBucketTeardownPlan(body, row.instance);
        if (
          plan.name !== row.displayName ||
          plan.namespace !== row.namespace ||
          plan.region !== row.region
        ) {
          throw Error("Teardown target changed");
        }
        return plan;
      },
      () => !this.life.destroyed,
    );
    if (result.kind === "discarded" || this.life.destroyed) {
      return;
    }
    this.pending.set(null);
    if (result.kind === "success" && result.value) {
      this.plan.set(result.value);
      this.notice.set("Bucket teardown review ready.");
    } else {
      this.notice.set(
        "A teardown review could not be prepared. Refresh Inventory to check the latest state and cleanup capacity.",
      );
    }
  }

  /** Submit only the saved plan ID so the server can recheck authority and cleanup capacity. */
  protected async approve(plan: BucketTeardownPlan) {
    if (this.pending() || plan !== this.plan() || this.operation()) {
      return;
    }
    this.pending.set("approve");
    this.notice.set("");
    const result = await this.owner.approveTeardown(
      plan.id,
      decodeBucketApproval,
      () => !this.life.destroyed,
    );
    if (result.kind === "discarded" || this.life.destroyed) {
      return;
    }
    this.pending.set(null);
    if (result.kind === "success" && result.value.kind === "approved") {
      this.operation.set(result.value.operation);
      this.notice.set("Bucket teardown approved.");
    } else if (result.kind === "success") {
      this.plan.set(null);
      this.notice.set(
        "Teardown approval was rejected. Request a fresh review before trying again.",
      );
    } else {
      this.notice.set(
        "Teardown approval could not be confirmed. Retrying this approval opens any operation already recorded for it.",
      );
    }
  }

  /** Return to the review trigger and release the unsubmitted plan from view. */
  protected close() {
    this.plan.set(null);
    this.notice.set("");
  }
}
