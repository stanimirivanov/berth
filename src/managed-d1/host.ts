import type { D1Management } from "../application/d1/contract.ts";
import {
  type D1ManagementForScope,
  d1Delivery,
} from "../application/d1/lifecycle.ts";
import {
  type D1ScheduleBinding,
  d1Schedule,
} from "../application/d1/scheduled.ts";
import { postgresD1ScheduleLedger } from "../storage/postgres/d1-lifecycle.ts";

/** Compose the native handler with a caller-owned scheduler login and intercepted provider. */
export function hostedD1Schedule(
  binding: D1ScheduleBinding,
  sql: Parameters<typeof postgresD1ScheduleLedger>[0],
  provider: D1Management | D1ManagementForScope,
) {
  return d1Schedule(
    binding,
    d1Delivery(postgresD1ScheduleLedger(sql), provider),
  );
}
