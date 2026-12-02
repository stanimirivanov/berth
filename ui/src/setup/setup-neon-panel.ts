import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  type OnInit,
  output,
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

  protected readonly target = computed(() => {
    const connection = this.store.connection();
    return connection && "target" in connection ? connection.target : null;
  });

  protected readonly projects = computed(() => {
    const choices = this.store.candidate() ?? this.store.connection();
    return choices?.state === "choose" ? choices.projects : [];
  });

  protected readonly neonCredentialHelp = computed(() =>
    this.target() && !this.store.changing()
      ? "/setup#help-reconnect-neon"
      : "/setup#help-connect-neon",
  );

  protected readonly saveDisabled = computed(
    () => this.store.pending() || !this.store.branchId(),
  );

  protected readonly showEmptyBranches = computed(
    () =>
      this.store.projectId() !== "" &&
      !this.store.pending() &&
      this.store.error() === null,
  );

  protected readonly showReload = computed(
    () =>
      this.store.error() !== null ||
      this.store.connection()?.state === "unavailable",
  );

  readonly targetWrite = output<boolean>();

  /** Retire an earlier readiness check while a saved provider target may change. */
  private async write(action: () => Promise<void>) {
    if (this.store.pending()) {
      return;
    }
    this.targetWrite.emit(true);
    try {
      await action();
    } finally {
      this.targetWrite.emit(false);
    }
  }

  /** Save a verified provider selection. */
  protected save() {
    return this.write(() => this.store.save());
  }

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
      void this.write(() => this.store.connect(credential));
    }
  }
}
