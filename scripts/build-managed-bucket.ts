import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { buildFunctionBundle } from "@neon/config-runtime/v1";
import { managedBucketFunction } from "../neon.ts";

const bundle = await buildFunctionBundle(managedBucketFunction);
await writeFile("dist/managed-bucket.zip", bundle);
console.log(
  JSON.stringify({
    bundle: "dist/managed-bucket.zip",
    bytes: bundle.length,
    sha256: createHash("sha256").update(bundle).digest("hex"),
  }),
);
