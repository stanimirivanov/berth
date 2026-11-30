import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { buildFunctionBundle } from "@neon/config-runtime/v1";
import { d1ScheduleFunction } from "../neon.ts";

const archive = await buildFunctionBundle(d1ScheduleFunction);
const bundle = "dist/d1-schedule.zip";
await writeFile(bundle, archive);
console.log(
  JSON.stringify({
    bundle,
    bytes: archive.length,
    sha256: createHash("sha256").update(archive).digest("hex"),
  }),
);
