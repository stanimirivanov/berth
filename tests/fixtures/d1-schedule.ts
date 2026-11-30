import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { unzipSync } from "fflate";
import { fixtureHost } from "../fakes/postgres-channel-binding.ts";

/** Synthetic trigger used in the ordinary local-only lifecycle suite. */
export const neonTrigger = "trigger-disposable-d1";

/** Construct the v1 Neon delivery that the fixture gateway would attest. */
export function nativeDelivery(
  id: string,
  scheduledAt: string,
  options: {
    path?: string;
    header?: string | null;
    trigger?: string;
    operationId?: string;
    rawBody?: string;
  } = {},
) {
  const header = options.header === undefined ? id : options.header;
  return new Request(`https://function.test${options.path ?? "/scheduled"}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(header === null ? {} : { "x-neon-trigger-invocation-id": header }),
    },
    body:
      options.rawBody ??
      JSON.stringify({
        version: 1,
        invocation_id: id,
        trigger: {
          type: "schedule",
          id: options.trigger ?? neonTrigger,
          name: "d1-test",
        },
        data: { scheduled_at: scheduledAt },
        ...(options.operationId && { operation_id: options.operationId }),
        previous_attempts: [],
        previous_attempts_omitted: 0,
      }),
  });
}

/** Apply runtime environment settings only for the fixture work that exercises them. */
export async function withEnvironment<T>(
  settings: Record<string, string | undefined>,
  run: () => Promise<T>,
): Promise<T> {
  const previous = Object.entries(settings).map(([key, value]) => {
    const saved = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    return [key, saved] as const;
  });
  try {
    return await run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Build the supported artifact and load the unmodified entry under fresh runtime settings. */
export async function archiveHandler(t: TestContext, name = "d1-schedule") {
  const buildReport: unknown = JSON.parse(
    execFileSync(process.execPath, [`dist/scripts/build-${name}.js`], {
      encoding: "utf8",
    }),
  );
  const bundle = `dist/${name}.zip`;
  const archive = await readFile(bundle);
  assert.deepEqual(buildReport, {
    bundle,
    bytes: archive.length,
    sha256: createHash("sha256").update(archive).digest("hex"),
  });
  const entries = unzipSync(archive);
  assert.deepEqual(Object.keys(entries), ["index.mjs"]);
  assert.ok(entries["index.mjs"]);
  const directory = await mkdtemp(join(tmpdir(), "berth-d1-schedule-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const entry = join(directory, "index.mjs");
  await writeFile(entry, entries["index.mjs"]);
  return (settings: Record<string, string | undefined>) =>
    withEnvironment(settings, async () => {
      const location = pathToFileURL(entry);
      location.searchParams.set("instance", randomUUID());
      const {
        default: handler,
      }: { default: { fetch(request: Request): Promise<Response> } } =
        await import(location.href);
      return handler;
    });
}

/** Reproduce the documented gateway strip on a public request before invoking the worker. */
export function stripPublicNeonHeaders(request: Request) {
  const headers = new Headers(request.headers);
  for (const key of [...headers.keys()]) {
    if (key.startsWith("x-neon-")) headers.delete(key);
  }
  return new Request(request, { headers });
}

/** Use two elapsed UTC minute ticks still inside the live replay window. */
function qualificationTimes() {
  const minute = Math.floor(Date.now() / 60_000) * 60_000;
  return {
    first: new Date(minute - 60_000).toISOString(),
    second: new Date(minute).toISOString(),
    cutoff: new Date(minute + 120_000).toISOString(),
  };
}

/** Feed the exact ZIP synthetic Neon bindings, independent of the installed fixture. */
export function qualificationSettings(
  password: string,
  operationId = randomUUID(),
  dispatchId = randomUUID(),
) {
  const branch = "br-isolated-d1-123456";
  const trigger = `trigger-${randomUUID()}`;
  const times = qualificationTimes();
  return {
    times,
    trigger,
    settings: {
      DATABASE_URL: "berth-d1-disabled",
      DATABASE_URL_UNPOOLED: "berth-d1-disabled",
      NEON_BRANCH_ID: branch,
      BERTH_D1_QUALIFICATION_BRANCH_ID: branch,
      BERTH_D1_QUALIFICATION_ENDPOINT: fixtureHost,
      BERTH_D1_QUALIFICATION_DATABASE_URL: `postgresql://berth_d1_scheduler:${password}@${fixtureHost}/neondb?sslmode=verify-full&channel_binding=require`,
      BERTH_D1_QUALIFICATION_OPERATION_ID: operationId,
      BERTH_D1_QUALIFICATION_DISPATCH_ID: dispatchId,
      BERTH_D1_QUALIFICATION_TRIGGER_ID: trigger,
      BERTH_D1_QUALIFICATION_FIRST_AT: times.first,
      BERTH_D1_QUALIFICATION_SECOND_AT: times.second,
      BERTH_D1_QUALIFICATION_CUTOFF: times.cutoff,
    },
  };
}

/** Remap only the exact synthetic hostname so pg still verifies it in TLS. */
export function redirectQualificationSocket(
  t: TestContext,
  fixturePort: number,
  databasePort: number,
) {
  const attempts = { hosted: 0, rejected: 0 };
  const connect = Socket.prototype.connect;
  t.mock.method(
    Socket.prototype,
    "connect",
    function (this: Socket, ...args: unknown[]) {
      if (args[0] === 5432 && args[1] === fixtureHost) {
        attempts.hosted++;
        return Reflect.apply(connect, this, [fixturePort, "127.0.0.1"]);
      }
      if (args[0] === databasePort && args[1] === "127.0.0.1") {
        return Reflect.apply(connect, this, args);
      }
      attempts.rejected++;
      throw Error("Unexpected qualification socket destination");
    },
  );
  return attempts;
}
