import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const issuer = "https://berth-test.cloudflareaccess.com";
const email = "owner@example.test";
const audience = "a".repeat(64);
const signer = generateKeyPairSync("rsa", { modulusLength: 2048 });
const keyId = "fixture-key";
const key = {
  ...signer.publicKey.export({ format: "jwk" }),
  kid: keyId,
  alg: "RS256",
  use: "sig",
};

/** Override trusted bindings with the synthetic Cloudflare Access application. */
export const setupAccessBindings = {
  BERTH_SETUP_ACCESS_ISSUER: issuer,
  BERTH_SETUP_ACCESS_AUDIENCE: audience,
  BERTH_SETUP_OWNER_EMAIL: email,
};

/** Sign a synthetic Access assertion with an ephemeral test key. */
export function setupAssertion(claims: Record<string, unknown> = {}) {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const content = `${encode({ alg: "RS256", kid: keyId })}.${encode({
    iss: issuer,
    aud: [audience],
    email,
    sub: "synthetic-owner",
    type: "app",
    exp: Math.floor(Date.now() / 1000) + 60,
    ...claims,
  })}`;
  return `${content}.${sign("RSA-SHA256", Buffer.from(content), signer.privateKey).toString("base64url")}`;
}

/** Serve the configured synthetic Access public keys without any network requests. */
export const setupPublicKeys: typeof fetch = async (target) => {
  assert.equal(String(target), `${issuer}/cdn-cgi/access/certs`);
  return Response.json({ keys: [key] });
};

/** Run Setup's prepared statements and migration against real local SQLite. */
export function setupDatabase(path: string, migration?: string) {
  const db = new DatabaseSync(path);
  if (migration) db.exec(migration);
  return {
    db,
    binding: {
      prepare(query: string) {
        const statement = db.prepare(query);
        return {
          async first<T>(): Promise<T | null> {
            return (statement.get() as T | undefined) ?? null;
          },
          async run() {
            statement.run();
            return { success: true };
          },
          bind(...values: (string | null)[]) {
            return {
              async first<T>(): Promise<T | null> {
                return (statement.get(...values) as T | undefined) ?? null;
              },
              async run() {
                const { changes } = statement.run(...values);
                return { success: true, meta: { changes: Number(changes) } };
              },
            };
          },
        };
      },
    },
  };
}
