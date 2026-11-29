import {
  type OwnerEvidenceContext,
  ownerEvidenceProxy,
} from "../../edge/owner-evidence-proxy.js";

/** Cloudflare Pages entry point for the owner's allowance evidence submission. */
export function onRequest(
  context: OwnerEvidenceContext,
  upstream?: typeof fetch,
) {
  return ownerEvidenceProxy(context, upstream);
}
