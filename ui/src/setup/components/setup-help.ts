import {
  ChangeDetectionStrategy,
  Component,
  input,
  ViewEncapsulation,
} from "@angular/core";

/** Render the owner Setup steps at stable, focusable fragment destinations. */
@Component({
  selector: "berth-setup-help",
  templateUrl: "./setup-help.html",
  styleUrl: "./setup-help.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
  encapsulation: ViewEncapsulation.None,
})
export class SetupHelp {
  readonly draftSaved = input.required<boolean>();
}
