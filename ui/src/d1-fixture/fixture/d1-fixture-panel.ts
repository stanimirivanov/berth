import { DatePipe } from "@angular/common";
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  untracked,
  ViewEncapsulation,
} from "@angular/core";
import { toSignal } from "@angular/core/rxjs-interop";
import { MatButtonModule } from "@angular/material/button";
import { MatCard } from "@angular/material/card";
import { ActivatedRoute, RouterLink } from "@angular/router";
import { OWNER_SESSION } from "../../owner-access/owner-session";
import { D1FixtureStore } from "./d1-fixture-store";

/** Show only the permitted review and evidence for the exact selected fixture instance. */
@Component({
  selector: "berth-d1-fixture-panel",
  imports: [DatePipe, MatButtonModule, MatCard, RouterLink],
  providers: [D1FixtureStore],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: "./d1-fixture-panel.html",
  styleUrl: "./d1-fixture-panel.css",
  encapsulation: ViewEncapsulation.None,
})
export class D1FixturePanel {
  private readonly owner = inject(OWNER_SESSION);
  protected readonly store = inject(D1FixtureStore);
  private readonly query = toSignal(inject(ActivatedRoute).queryParamMap);
  private readonly selected = computed(() => this.query()?.get("d1") ?? null);
  readonly mode = input.required<"inventory" | "history">();

  constructor() {
    effect(() => {
      const mode = this.mode();
      const verified = this.owner.status() === "verified";
      const selected = mode === "history" ? this.selected() : null;
      untracked(() => this.store.select(verified ? mode : null, selected));
    });
  }
}
