import {
  type D1FixtureRequest,
  d1FixtureResult,
} from "../../../contracts/d1-fixture";
import type { createOwnerSession } from "../../owner-access/owner-session";

/** Send a bounded fixture command through Owner access and decode its matching wire result. */
export function requestD1Fixture(
  owner: ReturnType<typeof createOwnerSession>,
  command: D1FixtureRequest,
  isCurrent: () => boolean,
) {
  const id = command.action === "history" ? command.id : null;
  const body =
    command.action === "history" || command.action === "inventory"
      ? undefined
      : JSON.stringify(command);
  return owner.runD1Fixture(
    id,
    body,
    (value) => d1FixtureResult(value, command),
    isCurrent,
  );
}
