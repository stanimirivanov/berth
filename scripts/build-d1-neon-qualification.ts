import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { buildFunctionBundle } from "@neon/config-runtime/v1";
import { unzipSync, zipSync } from "fflate";
import { d1QualificationFunction } from "../neon.ts";

const compiled = await buildFunctionBundle(d1QualificationFunction);
// Pin the ZIP's local DOS timestamp so an independently rebuilt artifact can match the reviewed hash.
const archive = zipSync(unzipSync(compiled), { mtime: new Date(2000, 0, 1) });
const bundle = "dist/d1-neon-qualification.zip";
await writeFile(bundle, archive);
console.log(
  JSON.stringify({
    bundle,
    bytes: archive.length,
    sha256: createHash("sha256").update(archive).digest("hex"),
  }),
);
