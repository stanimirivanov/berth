import {
  ChangeDetectionStrategy,
  Component,
  inject,
  type OnInit,
  ViewEncapsulation,
} from "@angular/core";
import { MatButton } from "@angular/material/button";
import { SetupNeonStore } from "./setup-neon-store";

/** Connect Neon and save a verified project and branch in owner Setup. */
@Component({
  selector: "berth-setup-neon-panel",
  imports: [MatButton],
  providers: [SetupNeonStore],
  changeDetection: ChangeDetectionStrategy.OnPush,
  encapsulation: ViewEncapsulation.None,
  templateUrl: "./setup-neon-panel.html",
  styleUrl: "./setup-neon-panel.css",
})
export class SetupNeonPanel implements OnInit {
  protected readonly store = inject(SetupNeonStore);

  /** Verify the current Neon connection when the panel opens. */
  ngOnInit() {
    void this.store.load();
  }

  /** Clear the form field as soon as the credential is submitted. */
  protected submitCredential(event: Event, field: HTMLInputElement) {
    event.preventDefault();
    const credential = field.value.trim();
    field.value = "";
    if (credential) {
      void this.store.connect(credential);
    }
  }
}
