import {
  ChangeDetectionStrategy,
  Component,
  input,
  output,
  ViewEncapsulation,
} from "@angular/core";

/** Omit the History cancellation control from the read-only artifact. */
@Component({
  selector: "berth-cancel-provisioning-button",
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: "./cancel-provisioning-button.html",
  styleUrl: "./cancel-provisioning-button.css",
  encapsulation: ViewEncapsulation.None,
})
export class CancelProvisioningButton {
  readonly disabled = input.required<boolean>();
  readonly requested = output<void>();
}
