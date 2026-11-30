import { DatePipe } from "@angular/common";
import {
  ChangeDetectionStrategy,
  Component,
  effect,
  inject,
  input,
  signal,
  untracked,
  ViewEncapsulation,
} from "@angular/core";
import { toSignal } from "@angular/core/rxjs-interop";
import { MatButtonModule } from "@angular/material/button";
import { MatCard } from "@angular/material/card";
import { ActivatedRoute, RouterLink } from "@angular/router";
import {
  type D1FixtureHistory,
  type D1FixtureInstance,
  type D1FixturePlan,
  type D1FixtureRequest,
  d1FixtureResult,
} from "../../../contracts/d1-fixture";
import { isOperationId } from "../../../contracts/history-fields";
import { OWNER_SESSION } from "../../owner-access/owner-session";

/** Show only the permitted review and evidence for the exact selected fixture instance. */
@Component({
  selector: "berth-d1-fixture-panel",
  imports: [DatePipe, MatButtonModule, MatCard, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: "./d1-fixture-panel.html",
  styleUrl: "./d1-fixture-panel.css",
  encapsulation: ViewEncapsulation.None,
})
export class D1FixturePanel {
  private readonly owner = inject(OWNER_SESSION);
  private readonly query = toSignal(inject(ActivatedRoute).queryParamMap);
  readonly mode = input.required<"inventory" | "history">();
  private sequence = 0;
  protected readonly inventory = signal<D1FixtureInstance | null | undefined>(
    undefined,
  );
  protected readonly history = signal<D1FixtureHistory | null>(null);
  protected readonly plan = signal<D1FixturePlan | null>(null);
  protected readonly approved = signal<D1FixturePlan | null>(null);
  protected readonly busy = signal(false);
  protected readonly notice = signal("");
  protected readonly visible = signal(false);

  constructor() {
    effect(() => {
      const mode = this.mode();
      const selected = mode === "history" ? this.query()?.get("d1") : null;
      const verified = this.owner.status() === "verified";
      untracked(() => {
        this.sequence++;
        this.clear();
        this.visible.set(
          verified && (mode === "inventory" || selected != null),
        );
        if (!this.visible()) {
          return;
        }
        if (mode === "inventory") {
          this.refresh();
        } else if (isOperationId(selected)) {
          void this.run({ action: "history", id: selected });
        } else {
          this.notice.set("Invalid D1 operation link.");
        }
      });
    });
  }

  /** Reset displayed evidence on navigation, account disconnect or obsolete response. */
  private clear() {
    this.inventory.set(undefined);
    this.history.set(null);
    this.plan.set(null);
    this.approved.set(null);
    this.notice.set("");
    this.busy.set(false);
  }

  /** Read the current fixture Inventory without using provider or owner-evidence credentials. */
  protected refresh() {
    void this.run({ action: "inventory" });
  }

  /** Request a server-authored review for CREATE or the exact visible teardown instance. */
  protected review(instance?: D1FixtureInstance) {
    this.plan.set(null);
    void this.run(
      instance
        ? { action: "review-delete", id: instance.id }
        : { action: "review-create" },
    );
  }

  /** Send only the identifier displayed in the current review. */
  protected approve(plan: D1FixturePlan) {
    void this.run({ action: "approve", id: plan.id });
  }

  /** Keep one request in flight, applying only the current session and view's result. */
  private async run(command: D1FixtureRequest) {
    if (this.busy()) {
      return;
    }
    const sequence = ++this.sequence;
    this.busy.set(true);
    this.notice.set("");
    const id = command.action === "history" ? command.id : null;
    const body =
      command.action === "history" || command.action === "inventory"
        ? undefined
        : JSON.stringify(command);
    const result = await this.owner.runD1Fixture(
      id,
      body,
      (value) => d1FixtureResult(value, command),
      () => this.sequence === sequence,
    );
    if (this.sequence !== sequence) {
      return;
    }
    this.busy.set(false);
    if (result.kind === "discarded") {
      return;
    }
    if (result.kind !== "success") {
      this.notice.set(
        result.kind === "missing"
          ? "D1 operation not found."
          : "D1 fixture unavailable.",
      );
      return;
    }
    switch (result.value.kind) {
      case "inventory":
        this.inventory.set(result.value.entry);
        break;
      case "history":
        this.history.set(result.value);
        break;
      case "plan":
        this.plan.set(result.value);
        break;
      case "approved":
        this.approved.set(this.plan());
        this.plan.set(null);
        break;
      case "rejected":
        this.notice.set("D1 fixture request rejected.");
        break;
    }
  }
}
