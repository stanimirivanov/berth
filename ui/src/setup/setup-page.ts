import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  type OnInit,
  ViewEncapsulation,
} from "@angular/core";
import { MatButton } from "@angular/material/button";
import { SetupNeonPanel } from "./setup-neon-panel";
import { SetupOciPanel } from "./setup-oci-panel";
import { SetupReadinessPanel } from "./setup-readiness-panel";
import { SetupReadinessStore } from "./setup-readiness-store";
import { SetupStore } from "./setup-store";

/** Start or resume the owner's Setup draft and connect its providers. */
@Component({
  selector: "berth-setup-page",
  imports: [MatButton, SetupNeonPanel, SetupOciPanel, SetupReadinessPanel],
  providers: [SetupStore, SetupReadinessStore],
  changeDetection: ChangeDetectionStrategy.OnPush,
  encapsulation: ViewEncapsulation.None,
  templateUrl: "./setup-page.html",
  styleUrl: "./setup-page.css",
})
export class SetupPage implements OnInit {
  protected readonly store = inject(SetupStore);
  protected readonly readiness = inject(SetupReadinessStore);

  protected readonly showStartSetup = computed(() => {
    const status = this.store.status();
    return (
      status === "empty" || status === "saving" || status === "save-failed"
    );
  });

  /** Restore the saved checkpoint on each entry before offering to start Setup. */
  ngOnInit() {
    void this.store.loadDraft();
    void this.readiness.loadNavigation();
  }
}
