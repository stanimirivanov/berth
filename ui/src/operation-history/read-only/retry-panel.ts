import { ChangeDetectionStrategy, Component, input } from "@angular/core";

/** History's inactive Retry slot in the read-only build. */
@Component({
  selector: "berth-retry-panel",
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: "./retry-panel.html",
})
export class RetryPanel {
  static readonly enabled = false;
  static readonly accessLabel = null;
  readonly operation = input.required<string>();
  readonly managed = input(false);
  readonly originalExpired = input.required<boolean>();
  readonly originalCleanup = input.required<boolean>();
}
