import type { D1Management } from "../application/d1/contract.ts";
import { d1Lifecycle } from "../application/d1/lifecycle.ts";
import {
  type D1ScheduleBinding,
  d1Schedule,
} from "../application/d1/scheduled.ts";
import { postgresD1Ledger } from "../storage/postgres/d1-lifecycle.ts";

/** Compose the native handler with a caller-owned SQL connection and intercepted provider. */
export function hostedD1Schedule(
  binding: D1ScheduleBinding,
  sql: Parameters<typeof postgresD1Ledger>[0],
  provider: D1Management,
) {
  return d1Schedule(binding, d1Lifecycle(postgresD1Ledger(sql), provider));
}
