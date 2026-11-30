import { DatePipe } from "@angular/common";
import {
  ChangeDetectionStrategy,
  Component,
  effect,
  inject,
  signal,
  untracked,
  ViewEncapsulation,
} from "@angular/core";
import { toSignal } from "@angular/core/rxjs-interop";
import { MatButtonModule } from "@angular/material/button";
import { MatCard } from "@angular/material/card";
import { MatFormFieldModule } from "@angular/material/form-field";
import { MatInputModule } from "@angular/material/input";
import { MatProgressBarModule } from "@angular/material/progress-bar";
import { ActivatedRoute, RouterLink } from "@angular/router";
import { isInventoryCursor } from "../../contracts/inventory";
import { D1FixturePanel } from "../d1-fixture/d1-fixture-panel";
import { OWNER_SESSION } from "../owner-access/owner-session";
import { BucketReviewPanel } from "./bucket-review/bucket-review-panel";
import { BucketTeardownPanel } from "./bucket-teardown/bucket-teardown-panel";
import { offerings } from "./catalog";
import { HostingUsage } from "./components/hosting-usage/hosting-usage";
import { InventoryInstance } from "./components/inventory-instance/inventory-instance";
import { OciStorageAllowance } from "./components/oci-storage-allowance/oci-storage-allowance";
import { VerifyBucketButton } from "./components/verify-bucket-button";
import { InventoryStore } from "./inventory-store";
import { OciStorageStore } from "./oci-storage-store";
import { UsageStore } from "./usage-store";

/** Present the public catalog and coordinate protected reads for the landing page. */
@Component({
  selector: "berth-infrastructure",
  imports: [
    D1FixturePanel,
    BucketReviewPanel,
    BucketTeardownPanel,
    DatePipe,
    HostingUsage,
    InventoryInstance,
    MatButtonModule,
    MatCard,
    MatFormFieldModule,
    MatInputModule,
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
  private readonly route = inject(ActivatedRoute);
  protected readonly offerings = offerings;
  protected readonly token = signal("");
  private readonly query = toSignal(this.route.queryParamMap);
  constructor() {
    effect(() => {
      if (this.owner.canRead()) {
        untracked(() => {
          void this.storage.refresh();
        });
      }
    });
    effect(() => {
      const instance = this.query()?.get("instance");
      if (this.owner.canRead()) {
        untracked(() => {
          if (isInventoryCursor(instance)) {
            this.store.refreshInstance(instance);
          } else {
            this.store.open();
          }
        });
      }
    });
  }

  /** Clear the form value after passing it to the tab-memory owner session. */
  protected connect(event: Event) {
    event.preventDefault();
    this.owner.connect(this.token());
    this.token.set("");
  }
}
