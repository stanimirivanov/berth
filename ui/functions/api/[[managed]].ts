import {
  type ManagedPagesContext,
  managedProxy,
} from "../../edge/managed-proxy.js";

/** Use only in the separately staged managed Pages artifact. */
export function onRequest(
  context: ManagedPagesContext,
  upstream?: typeof fetch,
) {
  return managedProxy(context, upstream);
}
