import {
  ChangeDetectionStrategy,
  Component,
  input,
  output,
  ViewEncapsulation,
} from "@angular/core";
import { MatButtonModule } from "@angular/material/button";

/** Request a read for this managed row with a distinct accessible name. */
@Component({
  selector: "berth-verify-bucket-button",
  imports: [MatButtonModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: "./verify-bucket-button.html",
  styleUrl: "./verify-bucket-button.css",
  encapsulation: ViewEncapsulation.None,
})
export class VerifyBucketButton {
  readonly name = input.required<string>();
  readonly disabled = input.required<boolean>();
  readonly requested = output<void>();
}
