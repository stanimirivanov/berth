import { ChangeDetectionStrategy, Component, input } from "@angular/core";

/** The normal build has no D1 fixture controls or route. */
@Component({
  selector: "berth-d1-fixture-panel",
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: "./d1-fixture-panel.html",
})
export class D1FixturePanel {
  readonly mode = input.required<"inventory" | "history">();
}
