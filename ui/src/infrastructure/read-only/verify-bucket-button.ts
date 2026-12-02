import {
  ChangeDetectionStrategy,
  Component,
  input,
  output,
} from "@angular/core";

/** Omit the owner verification control from the staged read-only artifact. */
@Component({
  selector: "berth-verify-bucket-button",
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: "./verify-bucket-button.html",
})
export class VerifyBucketButton {
  readonly name = input.required<string>();
  readonly disabled = input.required<boolean>();
  readonly requested = output<void>();
}
