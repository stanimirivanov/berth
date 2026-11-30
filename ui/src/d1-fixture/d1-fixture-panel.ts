import {
  ChangeDetectionStrategy,
  Component,
  input,
  ViewEncapsulation,
} from "@angular/core";

/** The normal build has no D1 fixture controls or route. */
@Component({
  selector: "berth-d1-fixture-panel",
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: "./d1-fixture-panel.html",
  styleUrl: "./d1-fixture-panel.css",
  encapsulation: ViewEncapsulation.None,
})
export class D1FixturePanel {
  readonly mode = input.required<"inventory" | "history">();
}
