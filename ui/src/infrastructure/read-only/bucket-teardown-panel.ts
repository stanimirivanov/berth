import {
  ChangeDetectionStrategy,
  Component,
  input,
  ViewEncapsulation,
} from "@angular/core";
import type { InventoryInstance } from "../inventory-model";

/** Read-only builds retain the component contract without owner action controls. */
@Component({
  selector: "berth-bucket-teardown-panel",
  templateUrl: "./bucket-teardown-panel.html",
  styleUrl: "./bucket-teardown-panel.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
  encapsulation: ViewEncapsulation.None,
})
export class BucketTeardownPanel {
  readonly instance = input.required<InventoryInstance>();
}
