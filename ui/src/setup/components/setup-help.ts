import { ChangeDetectionStrategy, Component, input } from "@angular/core";

/** Render the owner Setup steps at stable, focusable fragment destinations. */
@Component({
  selector: "berth-setup-help",
  templateUrl: "./setup-help.html",
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SetupHelp {
  readonly draftSaved = input.required<boolean>();
}
