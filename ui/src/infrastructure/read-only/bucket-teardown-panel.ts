import { ChangeDetectionStrategy, Component, input } from "@angular/core";
import type { InventoryInstance } from "../inventory-model";

/** Read-only builds retain the component contract without owner action controls. */
@Component({
  selector: "berth-bucket-teardown-panel",
  templateUrl: "./bucket-teardown-panel.html",
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class BucketTeardownPanel {
  readonly instance = input.required<InventoryInstance>();
}
