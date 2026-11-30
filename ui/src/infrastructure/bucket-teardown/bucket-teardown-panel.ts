import { DatePipe } from "@angular/common";
import {
  ChangeDetectionStrategy,
  Component,
  inject,
  input,
  ViewEncapsulation,
} from "@angular/core";
import { MatButtonModule } from "@angular/material/button";
import { RouterLink } from "@angular/router";
import { bucketRequestLimits } from "../../../contracts/bucket-review";
import type { InventoryInstance } from "../inventory-model";
import { BucketTeardownStore } from "./bucket-teardown-store";

/** Wire the selected Inventory row to its separate teardown workflow. */
@Component({
  selector: "berth-bucket-teardown-panel",
  imports: [DatePipe, MatButtonModule, RouterLink],
  providers: [BucketTeardownStore],
  templateUrl: "./bucket-teardown-panel.html",
  styleUrl: "./bucket-teardown-panel.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
  encapsulation: ViewEncapsulation.None,
})
export class BucketTeardownPanel {
  protected readonly store = inject(BucketTeardownStore);
  readonly instance = input.required<InventoryInstance>();
  protected readonly protectedCleanupLimit = bucketRequestLimits.cleanup;
}
