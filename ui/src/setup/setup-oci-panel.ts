import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  type OnInit,
  output,
} from "@angular/core";
import { MatButton } from "@angular/material/button";
import { ociSetupErrorMessage, SetupOciStore } from "./setup-oci-store";

/** Connect OCI and select the managed compartment independently of Neon. */
@Component({
  selector: "berth-setup-oci-panel",
  imports: [MatButton],
  providers: [SetupOciStore],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: "./setup-oci-panel.html",
})
export class SetupOciPanel implements OnInit {
  protected readonly store = inject(SetupOciStore);
  readonly targetWrite = output<boolean>();

  protected readonly target = computed(() => {
    const connection = this.store.connection();
    return connection && "target" in connection ? connection.target : null;
  });

  private readonly custodyUnavailable = computed(() => {
    const connection = this.store.connection();
    return (
      connection?.state === "unavailable" &&
      connection.reason === "custody-unavailable"
    );
  });

  protected readonly showTargetActions = computed(
    () => this.target() !== null && !this.custodyUnavailable(),
  );

  protected readonly showCredentialForm = computed(() => {
    const connection = this.store.connection();
    return (
      connection !== null &&
      !this.custodyUnavailable() &&
      (connection.state !== "connected" || this.store.mode() !== "current")
    );
  });

  protected readonly credentialTarget = computed(() =>
    this.store.mode() === "change" ? null : this.target(),
  );

  protected readonly ociCredentialHelp = computed(() =>
    this.credentialTarget()
      ? "/setup#help-reconnect-oci"
      : "/setup#help-connect-oci",
  );

  protected readonly scope = computed(() => {
    const connection = this.store.connection();
    return connection?.state === "choose" ? connection.scope : this.target();
  });

  protected readonly verificationMessage = computed(() => {
    const connection = this.store.connection();
    return connection && "reason" in connection
      ? ociSetupErrorMessage(connection.reason)
      : "";
  });

  private readonly choices = computed(
    () => this.store.candidate() ?? this.store.connection(),
  );

  protected readonly showCompartmentSearch = computed(() => {
    const selection = this.choices();
    return (
      selection?.state === "choose" &&
      (selection.moreCompartments || this.store.searchName() !== "")
    );
  });

  protected readonly compartments = computed(() => {
    const connection = this.choices();
    if (connection?.state !== "choose") {
      return [];
    }
    const counts = new Map<string, number>();
    for (const { name } of connection.compartments) {
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return connection.compartments.map(({ id, name }) => ({
      id,
      label: counts.get(name) === 1 ? name : `${name} (${id})`,
    }));
  });

  protected readonly showReload = computed(
    () =>
      this.store.error() !== null ||
      this.store.connection()?.state === "unavailable",
  );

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

  /** Verify the current OCI scope when the panel opens. */
  ngOnInit() {
    void this.store.load();
  }

  /** Search the authenticated OCI listing without submitting the credential form. */
  protected searchCompartments(event: Event, name: string) {
    event.preventDefault();
    void this.store.search(name.trim());
  }

  /** Read the selected PEM once and clear the file field before sending it. */
  protected async submitCredential(
    event: Event,
    tenancy: HTMLInputElement,
    region: HTMLInputElement,
    user: HTMLInputElement,
    fingerprint: HTMLInputElement,
    key: HTMLInputElement,
  ) {
    event.preventDefault();
    const file = key.files?.[0];
    key.value = "";
    if (!file) {
      return;
    }
    await this.write(() =>
      this.store.connect(async () => ({
        tenancyId: tenancy.value.trim(),
        region: region.value.trim(),
        userId: user.value.trim(),
        fingerprint: fingerprint.value.trim(),
        privateKey: file.size <= 8192 ? await file.text().catch(() => "") : "",
      })),
    );
  }
}
