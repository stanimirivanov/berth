import {
  ChangeDetectionStrategy,
  Component,
  input,
  output,
} from "@angular/core";
import { MatButtonModule } from "@angular/material/button";

/** Emit one owner cancellation request from the local History action. */
@Component({
  selector: "berth-cancel-provisioning-button",
  imports: [MatButtonModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: "./cancel-provisioning-button.html",
})
export class CancelProvisioningButton {
  readonly disabled = input.required<boolean>();
  readonly requested = output<void>();
}
