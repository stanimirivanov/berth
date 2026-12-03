import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  type OnInit,
  output,
} from "@angular/core";
import { MatButton } from "@angular/material/button";
import { SetupOciStore } from "./setup-oci-store";

/** Show saved OCI custody independently of the current held verification workflow. */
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

  protected readonly draft = computed(() => this.store.connection()?.draft);
  protected readonly credentialMode = computed(() => {
    const connection = this.store.connection();
    const mode = this.store.mode();
    if (mode && mode !== "saved-target") {
      return mode;
    }
    return connection && !connection.target && !connection.draft
      ? "first-selection"
      : null;
  });
  protected readonly credentialTarget = computed(
    () => this.store.connection()?.target ?? null,
  );
  protected readonly ociCredentialHelp = computed(() =>
    this.credentialTarget()
      ? "/setup#help-reconnect-oci"
      : "/setup#help-connect-oci",
  );
  private readonly openDraft = computed(() => {
    const draft = this.draft();
    return draft?.window?.state === "open" ? draft : null;
  });
  private readonly selectsCompartment = computed(() => {
    const intent = this.openDraft()?.intent;
    return intent === "first-selection" || intent === "replace-target";
  });
  protected readonly canDiscover = computed(
    () =>
      this.selectsCompartment() &&
      this.openDraft()?.window?.reads["discovery-namespace"] === undefined,
  );
  protected readonly showCompartmentSelection = computed(
    () => this.selectsCompartment() && !!this.openDraft()?.scope,
  );
  protected readonly canSearch = computed(() => {
    const draft = this.openDraft();
    return (
      this.showCompartmentSelection() &&
      !!draft?.moreCompartments &&
      draft.window?.reads["search-namespace"] === undefined
    );
  });
  protected readonly canVerify = computed(() => {
    const draft = this.openDraft();
    return !!draft && draft.window?.reads["verify-namespace"] === undefined;
  });
  protected readonly canVerifyKey = computed(
    () => this.canVerify() && !this.selectsCompartment(),
  );
  protected readonly canSeal = computed(() => !!this.openDraft());
  protected readonly canActivate = computed(
    () => this.draft()?.window?.state === "ready" && !this.canRetrySavedProof(),
  );
  protected readonly canRetrySavedProof = computed(() => {
    const draft = this.draft();
    return (
      draft?.intent === "saved-target" &&
      (draft.window?.state === "verified" || draft.window?.state === "ready")
    );
  });
  protected readonly windowMessage = computed(() => {
    const window = this.draft()?.window;
    switch (window?.state) {
      case "open":
        if (window.reads["verify-namespace"] !== undefined) {
          return "OCI verification started. Refresh to check its outcome or seal the window to end this attempt.";
        }
        return "Verification window open.";
      case "verified":
        return "Verified. Complete owner drain and re-attestation before activation.";
      case "ready":
        return "Verified and ready to activate.";
      case "expired":
        return "Verification window or proof expired.";
      case "sealed": {
        const reads = Object.values(window.reads);
        if (reads.includes("unknown") || reads.includes(null)) {
          return "An OCI read has an unknown outcome. Reconcile the possible request before reopening managed activity.";
        }
        if (reads.includes("failed")) {
          return "An OCI verification step failed. Authorize a fresh held window to try again.";
        }
        return "Verification window sealed without successful proof.";
      }
      case "activated":
        return "Verification applied to the saved OCI connection.";
      default:
        return "Awaiting an owner-authorized held window.";
    }
  });

  /** Load stored status before the owner can start OCI verification. */
  ngOnInit() {
    void this.store.load();
  }

  /** Invalidate an existing runtime check when activation may replace its OCI target. */
  protected async activate() {
    const draft = this.draft();
    const changesTarget =
      draft?.verifiedTarget &&
      draft.verifiedTarget.compartment.id !==
        this.credentialTarget()?.compartment.id;
    if (changesTarget) {
      this.targetWrite.emit(true);
    }
    try {
      await this.store.act("activate");
    } finally {
      if (changesTarget) {
        this.targetWrite.emit(false);
      }
    }
  }

  /** Search once within the same held attempt as initial discovery. */
  protected searchCompartments(event: Event, name: string) {
    event.preventDefault();
    void this.store.act("search", { name: name.trim() });
  }

  /** Read the selected PEM once and clear the file field before sending it. */
  protected submitCredential(
    event: Event,
    tenancy: HTMLInputElement,
    region: HTMLInputElement,
    user: HTMLInputElement,
    fingerprint: HTMLInputElement,
    key: HTMLInputElement,
  ) {
    event.preventDefault();
    const mode = this.credentialMode();
    const file = key.files?.[0];
    key.value = "";
    if (!mode || !file) {
      return;
    }
    return this.store.prepare(mode, async () => ({
      tenancyId: tenancy.value.trim(),
      region: region.value.trim(),
      userId: user.value.trim(),
      fingerprint: fingerprint.value.trim(),
      privateKey: file.size <= 8192 ? await file.text().catch(() => "") : "",
    }));
  }
}
