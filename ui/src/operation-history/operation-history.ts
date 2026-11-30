import { DatePipe } from "@angular/common";
import {
  afterRenderEffect,
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  ElementRef,
  effect,
  inject,
  signal,
  untracked,
  ViewEncapsulation,
  viewChild,
  viewChildren,
} from "@angular/core";
import { toSignal } from "@angular/core/rxjs-interop";
import { MatButtonModule } from "@angular/material/button";
import { MatCard } from "@angular/material/card";
import { MatFormFieldModule } from "@angular/material/form-field";
import { MatInputModule } from "@angular/material/input";
import {
  MatListItem,
  MatListItemLine,
  MatListItemTitle,
  MatNavList,
} from "@angular/material/list";
import { MatProgressBarModule } from "@angular/material/progress-bar";
import { ActivatedRoute, RouterLink } from "@angular/router";
import { bucketTeardownLimit } from "../../contracts/bucket-teardown";
import type { BucketProvisioningState } from "../../contracts/history-fields";
import { D1FixturePanel } from "../d1-fixture/d1-fixture-panel";
import { timestampCeilingMillis } from "../observation-time";
import { isOperationId } from "../operation-id";
import { OWNER_SESSION } from "../owner-access/owner-session";
import { activeExpiry, attentionReasons, ownerProcedures } from "./attention";
import { CancelProvisioningButton } from "./components/cancel-provisioning-button";
import type { Operation } from "./history-reader";
import { HistoryStore } from "./history-store";
import { RetryPanel } from "./retry/retry-panel";

/** Present recorded History and pre-create provisioning controls when available. */
@Component({
  selector: "berth-operation-history",
  imports: [
    D1FixturePanel,
    DatePipe,
    RouterLink,
    MatButtonModule,
    MatCard,
    MatFormFieldModule,
    MatInputModule,
    MatListItem,
    MatListItemLine,
    MatListItemTitle,
    MatNavList,
    MatProgressBarModule,
    RetryPanel,
    CancelProvisioningButton,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: "./operation-history.html",
  styleUrl: "./operation-history.css",
  encapsulation: ViewEncapsulation.None,
})
export class OperationHistory {
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly store = inject(HistoryStore);
  protected readonly owner = inject(OWNER_SESSION);
  private readonly segments = toSignal(this.route.url, { requireSync: true });
  protected readonly operation = computed(
    () => this.segments()[1]?.path ?? null,
  );
  protected readonly invalidOperation = computed(() => {
    const operation = this.operation();
    return (
      operation !== null &&
      (!isOperationId(operation) ||
        this.segments().some(
          (segment) => Object.keys(segment.parameters).length > 0,
        ))
    );
  });
  protected readonly emptyListMessage = "No recorded operations.";
  protected readonly emptyList = computed(
    () => this.store.list()?.items.length === 0,
  );
  protected readonly listStatus = computed(() => {
    if (this.store.listLoading()) {
      return "Loading operation history…";
    }
    if (!this.store.listReadSucceeded()) {
      return "";
    }
    return this.emptyList()
      ? this.emptyListMessage
      : "Operation history updated.";
  });
  protected readonly listError = computed(() => {
    if (!this.store.listFailure()) {
      return "";
    }
    const message =
      "History is unavailable. Retry when the read service is available.";
    return this.store.list()
      ? `${message} Displayed data may be out of date.`
      : message;
  });
  protected readonly showDetail = computed(() => this.operation() !== null);
  private readonly invalidHeading =
    viewChild<ElementRef<HTMLElement>>("invalidHeading");
  private readonly inboxHeading =
    viewChild<ElementRef<HTMLElement>>("inboxHeading");
  private readonly detailHeading =
    viewChild<ElementRef<HTMLElement>>("detailHeading");
  private readonly rows = viewChildren("operationRow", {
    read: ElementRef<HTMLAnchorElement>,
  });
  private previousFocusRoute: string | null | undefined;
  private restoredRow: HTMLAnchorElement | undefined;
  private readonly now = signal(Date.now());
  private readonly expiryTick = signal(0);

  protected readonly groups = computed(() => {
    const attention: Operation[] = [];
    const other: Operation[] = [];
    for (const operation of this.store.list()?.items ?? []) {
      const group = attentionReasons(operation, this.now()).length
        ? attention
        : other;
      group.push(operation);
    }
    return [
      { label: "Needs attention", items: attention },
      { label: "Other operations", items: other },
    ];
  });

  protected readonly detailLoading = computed(
    () =>
      this.store.operation() !== this.operation() || this.store.detailLoading(),
  );
  protected readonly detailFailure = computed(() =>
    this.store.operation() === this.operation()
      ? this.store.detailFailure()
      : null,
  );
  protected readonly detail = computed(() => {
    const result = this.store.detail();
    return result?.record.operation === this.operation() ? result : null;
  });
  protected readonly confirmedCancellation = computed(() => {
    const operation = this.operation();
    return (
      operation !== null && this.store.confirmedCancellations().has(operation)
    );
  });
  protected readonly detailLoadingMessage = "Loading operation details…";
  private readonly detailLoadingReadyFor = signal<string | null>(null);
  protected readonly detailStatus = computed(() => {
    if (!this.showDetail() || !this.owner.canRead()) {
      return "";
    }
    if (this.confirmedCancellation()) {
      return `${this.provisioningLabels.cancelled}.`;
    }
    if (this.detailLoading()) {
      return this.detailLoadingReadyFor() === this.operation()
        ? this.detailLoadingMessage
        : "";
    }
    return this.detail() && !this.detailFailure()
      ? "Operation details updated."
      : "";
  });
  protected readonly detailError = computed(() => {
    const failure = this.detailFailure();
    if (failure === "missing") {
      return "Operation not found.";
    }
    if (failure === "unavailable") {
      const message = "Operation details are unavailable.";
      return this.detail()
        ? `${message} Displayed data may be out of date.`
        : message;
    }
    return "";
  });
  protected readonly reasons = computed(() => {
    const detail = this.detail();
    return detail ? attentionReasons(detail.record, this.now()) : [];
  });

  protected readonly provisioningLabels: Record<
    BucketProvisioningState,
    string
  > = {
    queued: "Provisioning queued",
    waiting: "Waiting for verified OCI headroom",
    cancelled: "Provisioning cancelled before create",
    expired: "Provisioning approval expired",
    changed: "The approved bucket plan changed",
  };
  protected readonly selectedProvisioningState = computed(() => {
    if (this.confirmedCancellation()) {
      return "cancelled";
    }
    const record = this.detail()?.record;
    return record ? this.provisioningState(record) : undefined;
  });
  protected readonly showCancellation = computed(() => {
    const state = this.selectedProvisioningState();
    return (
      this.owner.canCancelBucket() &&
      (state === "queued" || state === "waiting")
    );
  });

  protected readonly teardownLimit = bucketTeardownLimit;
  protected readonly teardownLabels = {
    queued: "Teardown queued",
    checking: "Checking bucket identity and contents",
    deleting: "Conditional deletion requested",
    verifying: "Verifying removal",
    removed: "Bucket removal verified",
    "objects-present":
      "Teardown blocked by current objects. Clear the objects in OCI and approve a fresh review.",
    "versions-present":
      "Teardown blocked by retained versions or delete markers. Clear the retained versions in OCI and approve a fresh review.",
    "uploads-present":
      "Teardown blocked by unfinished multipart uploads. Resolve the uploads in OCI and approve a fresh review.",
    "inspection-inconclusive":
      "The bucket checks could not finish. Resolve access or listing coverage and approve a fresh review.",
    "identity-changed":
      "The bucket identity or revision changed. Verify the saved instance and approve a fresh review.",
    "provider-rejected":
      "OCI rejected deletion. Review any remaining contents or provider restrictions in OCI and approve a fresh review.",
    "removal-unconfirmed":
      "Bucket removal remains unconfirmed. Use independent owner cleanup to resolve the outcome.",
    expired:
      "Teardown approval expired. Review the bucket again to authorize teardown.",
  } as const;

  protected readonly retryAccessLabel = RetryPanel.accessLabel;
  private readonly retryOriginalDeadline = computed(() => {
    const detail = this.detail();
    return detail && RetryPanel.enabled
      ? timestampCeilingMillis(detail.record.expiresAt)
      : null;
  });
  protected readonly retryOriginalExpired = computed(() => {
    const deadline = this.retryOriginalDeadline();
    return deadline !== null && deadline <= this.now();
  });

  protected readonly recoveryLinks = computed(() => {
    const procedures = new Set(
      this.reasons().map((reason) => reason.procedure),
    );
    return Array.from(procedures, (procedure) => ownerProcedures[procedure]);
  });

  protected token = "";
  protected readonly meters = [
    { key: "normal", label: "Normal Object Storage" },
    { key: "cleanup", label: "Cleanup Object Storage" },
    { key: "monitoring", label: "Monitoring" },
    { key: "neon", label: "Neon application" },
  ] as const;

  /** React to route changes without reopening the view when read state changes. */
  constructor() {
    this.destroyRef.onDestroy(() => this.store.leave());
    effect(() => {
      const operation = this.operation();
      const valid = !this.invalidOperation();
      untracked(() => {
        if (valid) {
          this.store.open(operation);
        } else {
          this.store.leave();
          this.store.select(null);
        }
      });
    });
    // Only record changes or the expiry timer reschedule the local clock.
    effect((onCleanup) => {
      this.expiryTick();
      const now = Date.now();
      const operations = this.store.list()?.items ?? [];
      const selected = this.store.detail()?.record;
      const visible = selected ? [...operations, selected] : operations;
      const deadlines = [
        ...visible.map(activeExpiry),
        this.retryOriginalDeadline(),
      ].filter((expiry): expiry is number => expiry !== null && expiry > now);
      this.now.set(now);
      if (deadlines.length) {
        // Recheck locally at the next expiry. Do not refresh the history API.
        const delay = Math.min(2_147_483_647, Math.min(...deadlines) - now);
        const timer = setTimeout(
          () => this.expiryTick.update((tick) => tick + 1),
          delay,
        );
        onCleanup(() => clearTimeout(timer));
      }
    });
    afterRenderEffect(() => this.restoreFocus());
    afterRenderEffect((onCleanup) => {
      const operation = this.operation();
      if (!operation || !this.detailHeading()) {
        this.detailLoadingReadyFor.set(null);
        return;
      }
      if (this.store.operation() !== operation) {
        return;
      }
      if (!this.store.detailLoading()) {
        this.detailLoadingReadyFor.set(operation);
        return;
      }
      if (untracked(this.detailLoadingReadyFor) === operation) {
        return;
      }
      this.detailLoadingReadyFor.set(null);
      // Let assistive technology process heading focus before announcing loading.
      const timer = setTimeout(() => {
        if (
          this.operation() === operation &&
          this.store.operation() === operation &&
          this.store.detailLoading() &&
          this.owner.canRead() &&
          !this.invalidOperation()
        ) {
          this.detailLoadingReadyFor.set(operation);
        }
      }, 100);
      onCleanup(() => clearTimeout(timer));
    });
  }

  /** Derive the current status from owner confirmation, authority expiry and the recorded state. */
  private provisioningState(
    record: Operation,
  ): BucketProvisioningState | undefined {
    if (this.store.confirmedCancellations().has(record.operation)) {
      return "cancelled";
    }
    const state = record.provisioning?.state;
    if (
      (state === "queued" || state === "waiting") &&
      Date.parse(record.expiresAt) <= this.now()
    ) {
      return "expired";
    }
    return state;
  }

  /** Use the same provisioning status as the selected detail. */
  protected inboxStatus(record: Operation): string {
    const state = this.provisioningState(record);
    return state ? this.provisioningLabels[state] : record.outcome;
  }

  /** Restore focus after route and pane state agree, including a regrouped row. */
  private restoreFocus() {
    if (this.invalidOperation() || !this.owner.canRead()) {
      this.previousFocusRoute = undefined;
      this.restoredRow = undefined;
      this.invalidHeading()?.nativeElement.focus();
      return;
    }
    const operation = this.operation();
    if (operation !== this.store.operation()) {
      return;
    }
    const rows = this.rows().map((row) => row.nativeElement);
    if (operation === this.previousFocusRoute) {
      const previousRow = this.restoredRow;
      if (
        previousRow &&
        !previousRow.isConnected &&
        previousRow.ownerDocument.activeElement ===
          previousRow.ownerDocument.body
      ) {
        this.restoredRow = rows.find((row) => row.id === previousRow.id);
        (this.restoredRow ?? this.inboxHeading()?.nativeElement)?.focus();
      }
      return;
    }
    const previous = this.previousFocusRoute;
    this.restoredRow = operation
      ? undefined
      : rows.find((row) => row.id === previous);
    const target = operation
      ? this.detailHeading()?.nativeElement
      : (this.restoredRow ?? this.inboxHeading()?.nativeElement);
    if (target) {
      this.previousFocusRoute = operation;
      target.focus();
    }
  }

  /** Submit a valid owner token and open the requested History view. */
  protected connect(event: Event) {
    event.preventDefault();
    if (this.owner.connect(this.token)) {
      this.store.open(this.operation());
    }
    this.token = "";
  }
  /** Clear the shared owner session and its protected feature data. */
  protected disconnect() {
    this.token = "";
    this.owner.disconnect();
  }
}
