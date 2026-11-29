import { DatePipe } from "@angular/common";
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  ViewEncapsulation,
} from "@angular/core";
import { MatListModule } from "@angular/material/list";
import { RouterLink } from "@angular/router";
import type { InventoryInstance as RetainedInstance } from "../../inventory-model";

/** Present the last retained evidence and link to the operation that recorded it. */
@Component({
  selector: "berth-inventory-instance",
  imports: [DatePipe, MatListModule, RouterLink],
  templateUrl: "./inventory-instance.html",
  styleUrl: "./inventory-instance.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
  encapsulation: ViewEncapsulation.None,
})
export class InventoryInstance {
  readonly instance = input.required<RetainedInstance>();
  protected readonly uncertaintyReason = computed(() => {
    const { uncertainty } = this.instance();
    return uncertainty === null
      ? null
      : {
          "create-unresolved": "Creation remains unresolved.",
          "delete-unresolved": "Deletion remains unresolved.",
          "verification-inconclusive":
            "The provider response could not establish presence.",
          "verification-mismatch":
            "The provider response did not match the saved bucket identity and configuration.",
          "verification-stale":
            "The provider observation did not match the current verification window.",
          "verification-unavailable": "The provider check did not complete.",
        }[uncertainty];
  });
  protected readonly consoleUrl = computed(() => {
    const row = this.instance();
    return row.presence === "verified-present" && row.namespace
      ? `https://cloud.oracle.com/object-storage/buckets/${encodeURIComponent(row.namespace)}/${encodeURIComponent(row.displayName)}/objects?region=${encodeURIComponent(row.region)}`
      : null;
  });
}
