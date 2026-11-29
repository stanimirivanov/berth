import {
  ChangeDetectionStrategy,
  Component,
  input,
  output,
  ViewEncapsulation,
} from "@angular/core";
import type { InventoryInstance } from "../inventory-model";

/** The read-only build leaves the review slot empty. */
@Component({
  selector: "berth-bucket-review-panel",
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: "./bucket-review-panel.html",
  styleUrl: "./bucket-review-panel.css",
  encapsulation: ViewEncapsulation.None,
})
export class BucketReviewPanel {
  readonly currentMatch = input.required<InventoryInstance | null>();
  readonly matchedInstance = output<InventoryInstance | null>();
}
