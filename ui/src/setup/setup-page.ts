import { DOCUMENT } from "@angular/common";
import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  type OnInit,
} from "@angular/core";
import { MatButton } from "@angular/material/button";
import { SetupHelp } from "./components/setup-help";
import { SetupReadinessPanel } from "./components/setup-readiness-panel";
import { SetupNeonPanel } from "./setup-neon-panel";
import { SetupOciPanel } from "./setup-oci-panel";
import { SetupReadinessStore } from "./setup-readiness-store";
import { SetupStore } from "./setup-store";

/** Start or resume the owner's Setup draft and connect its providers. */
@Component({
  selector: "berth-setup-page",
  imports: [
    MatButton,
    SetupHelp,
    SetupNeonPanel,
    SetupOciPanel,
    SetupReadinessPanel,
  ],
  providers: [SetupStore, SetupReadinessStore],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: "./setup-page.html",
})
export class SetupPage implements OnInit {
  private readonly document = inject(DOCUMENT);
  protected readonly store = inject(SetupStore);
  protected readonly readiness = inject(SetupReadinessStore);

  protected readonly showStartSetup = computed(() => {
    const status = this.store.status();
    return (
      status === "empty" || status === "saving" || status === "save-failed"
    );
  });

  constructor() {
    // The lazy component is rendered after the browser first looks for its fragment.
    afterNextRender(() => {
      const fragment = this.document.location.hash.slice(1);
      if (fragment === "setup-help" || fragment.startsWith("help-")) {
        this.document.getElementById(fragment)?.focus();
      }
    });
  }

  /** Restore the saved checkpoint on each entry before offering to start Setup. */
  ngOnInit() {
    void this.store.loadDraft();
    void this.readiness.loadNavigation();
  }
}
