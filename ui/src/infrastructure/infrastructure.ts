import { DatePipe } from "@angular/common";
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  signal,
  untracked,
  ViewEncapsulation,
} from "@angular/core";
import { MatButtonModule } from "@angular/material/button";
import { MatCard } from "@angular/material/card";
import { MatFormFieldModule } from "@angular/material/form-field";
import { MatInputModule } from "@angular/material/input";
import { MatListModule } from "@angular/material/list";
import { MatProgressBarModule } from "@angular/material/progress-bar";
import { RouterLink } from "@angular/router";
import { OWNER_SESSION } from "../owner-access/owner-session";
import { BucketReviewPanel } from "./bucket-review/bucket-review-panel";
import { offerings } from "./catalog";
import { HostingUsage } from "./components/hosting-usage/hosting-usage";
import { InventoryInstance } from "./components/inventory-instance/inventory-instance";
import { OciStorageAllowance } from "./components/oci-storage-allowance/oci-storage-allowance";
import { VerifyBucketButton } from "./components/verify-bucket-button";
import type { InventoryInstance as ManagedInstance } from "./inventory-model";
import { InventoryStore } from "./inventory-store";
import { OciStorageStore } from "./oci-storage-store";
import { UsageStore } from "./usage-store";

/** Present the public catalog and coordinate protected reads for the landing page. */
@Component({
  selector: "berth-infrastructure",
  imports: [
    BucketReviewPanel,
    DatePipe,
    HostingUsage,
    InventoryInstance,
    MatButtonModule,
    MatCard,
    MatFormFieldModule,
    MatInputModule,
    MatListModule,
    MatProgressBarModule,
    OciStorageAllowance,
    RouterLink,
    VerifyBucketButton,
  ],
  providers: [OciStorageStore],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: "./infrastructure.html",
  styleUrl: "./infrastructure.css",
  encapsulation: ViewEncapsulation.None,
})
export class Infrastructure {
  protected readonly owner = inject(OWNER_SESSION);
  protected readonly store = inject(InventoryStore);
  protected readonly usage = inject(UsageStore);
  protected readonly storage = inject(OciStorageStore);
  protected readonly offerings = offerings;
  protected readonly token = signal("");
  protected readonly matchedInstance = signal<ManagedInstance | null>(null);
  protected readonly inventoryRows = computed(() => {
    const matched = this.matchedInstance();
    const rows = this.store.rows();
    // A review match remains available even when the inventory list has further pages.
    return matched && !rows.some((row) => row.instance === matched.instance)
      ? [...rows, matched]
      : rows;
  });

  constructor() {
    const unsubscribe = this.owner.onClear(() =>
      this.matchedInstance.set(null),
    );
    inject(DestroyRef).onDestroy(unsubscribe);
    effect(() => {
      if (this.owner.canRead()) {
        untracked(() => {
          this.store.open();
          void this.storage.refresh();
        });
      }
    });
  }

  /** Also refresh a review match that sits beyond the loaded Inventory pages. */
  protected async verifyBucket(row: ManagedInstance) {
    const updated = await this.store.verify(row);
    if (
      updated &&
      this.owner.canVerifyBucket() &&
      this.matchedInstance()?.instance === updated.instance
    ) {
      this.matchedInstance.set(updated);
    }
  }

  /** Clear the form value after passing it to the tab-memory owner session. */
  protected connect(event: Event) {
    event.preventDefault();
    this.owner.connect(this.token());
    this.token.set("");
  }
}
