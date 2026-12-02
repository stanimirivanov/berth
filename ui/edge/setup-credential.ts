const encoder = new TextEncoder();
const nonceBytes = 12;

/** Open AES-256-GCM credential custody using the separate Pages secret. */
export async function setupCredentialVault(
  binding: string | undefined,
  provider: "neon" | "oci",
) {
  const context = encoder.encode(`berth/setup/${provider}/v1`);
  if (!binding || !/^[A-Za-z0-9+/]{43}=$/.test(binding)) {
    throw new Error("Setup credential custody unavailable");
  }
  const key = await crypto.subtle.importKey(
    "raw",
    Uint8Array.from(atob(binding), (char) => char.charCodeAt(0)),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  );
  return {
    /** Seal the credential with a fresh nonce and authenticated context. */
    async seal(credential: string) {
      const nonce = crypto.getRandomValues(new Uint8Array(nonceBytes));
      const sealed = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: nonce, additionalData: context },
        key,
        encoder.encode(credential),
      );
      return btoa(String.fromCharCode(...nonce, ...new Uint8Array(sealed)));
    },
    /** Open the credential only for a server-side provider request. */
    async open(ciphertext: string) {
      const bytes = Uint8Array.from(atob(ciphertext), (char) =>
        char.charCodeAt(0),
      );
      const clear = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: bytes.subarray(0, nonceBytes),
          additionalData: context,
        },
        key,
        bytes.subarray(nonceBytes),
      );
      return new TextDecoder("utf-8", { fatal: true }).decode(clear);
    },
  };
}
