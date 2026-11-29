import {
  ChangeDetectionStrategy,
  Component,
  input,
  output,
  ViewEncapsulation,
} from "@angular/core";
import { MatButtonModule } from "@angular/material/button";

/** Emit one owner cancellation request from the local History action. */
@Component({
  selector: "berth-cancel-provisioning-button",
  imports: [MatButtonModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: "./cancel-provisioning-button.html",
  styleUrl: "./cancel-provisioning-button.css",
  encapsulation: ViewEncapsulation.None,
})
export class CancelProvisioningButton {
  readonly disabled = input.required<boolean>();
  readonly requested = output<void>();
}
