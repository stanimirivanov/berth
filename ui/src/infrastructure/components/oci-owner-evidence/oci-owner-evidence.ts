import { DatePipe, DecimalPipe } from "@angular/common";
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  output,
  ViewEncapsulation,
} from "@angular/core";
import {
  monthlyAllowance,
  type OwnerMeter,
  type OwnerSubmission,
  storageAllowance,
  usagePeriod,
} from "../../../../contracts/oci-storage";
import {
  type OwnerEvidenceView,
  warningMessage,
  warningThreshold,
} from "../../oci-allowance-model";

const rejectionMessage = {
  "invalid-evidence": "Check that every required evidence field is present.",
  "scope-unverified":
    "Verify that the reading covers the complete meter for the configured tenancy.",
  "quantity-unverified":
    "Enter a conservative whole count in the requested unit. Confirm an explicit zero only if OCI reports zero for the complete scope.",
  "source-unverified":
    "Choose the OCI source that establishes the count and accounting cutoff.",
  "period-unverified":
    "Use a period-to-date reading for the current UTC billing month.",
  "time-unverified":
    "Use current evidence and enter the original observation time and accounting cutoff as UTC timestamps.",
  "account-unverified":
    "Refresh the server's verified Always Free-only account evidence before saving the reading.",
  "evidence-conflict":
    "Refresh the saved readings. A different observation needs a newer accounting cutoff and a current observation time.",
  unavailable:
    "The save could not be confirmed. Refresh OCI allowances before retrying.",
};

const staleMessage = {
  "account-unverified":
    "Always Free account eligibility could not be verified.",
  unavailable: "Saved owner evidence could not be read.",
  "previous-period": "Previous billing period.",
  expired: "The saved owner reading has expired.",
  "awaiting-observation": "The saved owner observation time has not arrived.",
};

/** Show a dated owner fallback and collect an observation only for a missing required meter. */
@Component({
  selector: "berth-oci-owner-evidence",
  imports: [DatePipe, DecimalPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: "./oci-owner-evidence.html",
  styleUrl: "./oci-owner-evidence.css",
  encapsulation: ViewEncapsulation.None,
})
export class OciOwnerEvidence {
  readonly meter = input.required<OwnerMeter>();
  readonly view = input.required<OwnerEvidenceView>();
  readonly save = output<OwnerSubmission>();

  protected readonly size = computed(() =>
    this.meter() === "storage"
      ? {
          divisor: 1_000_000_000,
          unit: "GB",
          limit: storageAllowance,
          inputLabel: "Used bytes",
        }
      : {
          divisor: 1,
          unit: "requests",
          limit: monthlyAllowance.requests,
          inputLabel: "Used requests",
        },
  );
  protected readonly used = computed(() =>
    Number(this.view().reading?.amount ?? "0"),
  );
  protected readonly remaining = computed(
    () => Math.max(0, this.size().limit - this.used()) / this.size().divisor,
  );
  protected readonly warning = computed(() => {
    const threshold = this.view().current
      ? warningThreshold(this.used(), this.size().limit)
      : null;
    return threshold === null ? null : warningMessage[threshold];
  });
  protected readonly stale = computed(() => {
    const reason = this.view().staleReason;
    return reason === null ? null : staleMessage[reason];
  });
  protected readonly error = computed(() => {
    const reason = this.view().error;
    return reason === null ? null : rejectionMessage[reason];
  });

  /** The source must substantiate the stated scope, dates and conservative count. */
  protected submit(
    event: Event,
    amount: string,
    source: string,
    observedAt: string,
    accountingCutoff: string,
    complete: boolean,
    zeroVerified: boolean,
  ) {
    event.preventDefault();
    const { target, period } = this.view();
    if (
      !target ||
      !complete ||
      (source !== "oci-console" && source !== "oci-usage-report")
    ) {
      return;
    }
    const evidence = {
      tenancy: target,
      amount,
      zeroVerified,
      evidenceSource: source,
      observedAt,
      accountingCutoff,
      coverage: "complete",
    } as const;
    if (this.meter() === "storage") {
      this.save.emit({ ...evidence, meter: "storage", unit: "bytes" });
      return;
    }
    const observation = Date.parse(observedAt);
    this.save.emit({
      ...evidence,
      meter: "requests",
      unit: "requests",
      ...(Number.isFinite(observation) ? usagePeriod(observation) : period),
    });
  }
}
