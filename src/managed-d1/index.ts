import { request as httpRequest } from "node:http";
import { Readable } from "node:stream";
import pg from "pg";
import { isD1Uuid } from "../application/d1/validation.ts";
import { d1ManagementWithTransport } from "../providers/cloudflare/d1-management.ts";
import { hostedD1Schedule } from "./host.ts";

/** Accept a canonical numeric loopback port, with no address or connection options. */
function fixturePort(value: string | undefined) {
  const parsed = Number(value);
  if (
    Number.isInteger(parsed) &&
    parsed > 0 &&
    parsed <= 65535 &&
    String(parsed) === value
  )
    return parsed;
}

/** Bind one operation to an explicit native trigger and two disposable loopback services. */
function fixtureBinding(env: NodeJS.ProcessEnv) {
  const operationId = env.BERTH_D1_OPERATION_ID;
  const triggerId = env.BERTH_D1_TRIGGER_ID;
  const password = env.BERTH_D1_FIXTURE_POSTGRES_PASSWORD;
  const postgresPort = fixturePort(env.BERTH_D1_FIXTURE_POSTGRES_PORT);
  const httpPort = fixturePort(env.BERTH_D1_FIXTURE_HTTP_PORT);
  if (
    !isD1Uuid(operationId) ||
    !triggerId?.startsWith("trigger-") ||
    !isD1Uuid(triggerId.slice("trigger-".length)) ||
    !password ||
    !/^[A-Za-z0-9_-]{43}$/.test(password) ||
    !postgresPort ||
    !httpPort
  )
    return;
  return {
    operationId,
    triggerId,
    password,
    postgresPort,
    httpPort,
  };
}

/** Send the D1 request path and method to the fixture with a fresh direct loopback socket. */
function fixtureProvider(
  scope: Parameters<typeof d1ManagementWithTransport>[0],
  port: number,
) {
  return d1ManagementWithTransport(scope, (url, init) => {
    const { pathname, search } = new URL(url);
    return new Promise((resolve, reject) => {
      const request = httpRequest(
        {
          hostname: "127.0.0.1",
          port,
          path: pathname + search,
          method: init.method,
          headers: init.headers,
          signal: init.signal,
          agent: false,
        },
        (message) =>
          resolve({
            status: message.statusCode ?? 0,
            url,
            redirected: false,
            body: Readable.toWeb(message, {
              strategy: { highWaterMark: 0 },
            }) as unknown as Response["body"],
          }),
      );
      request.once("error", reject);
      request.end(init.body);
    });
  });
}

const binding = fixtureBinding(process.env);

/** Serve the native trigger only when the complete fixture environment is present. */
export default {
  /** Scope a lazy PostgreSQL pool to one delivery using the scheduler login. */
  async fetch(request: Request): Promise<Response> {
    if (!binding) return new Response(null, { status: 503 });
    // pg accepts the replication startup parameter even though PoolConfig omits it.
    const config: pg.PoolConfig & { replication: "false" } = {
      host: "127.0.0.1",
      port: binding.postgresPort,
      database: "neondb",
      user: "berth_d1_scheduler",
      password: binding.password,
      application_name: "berth-d1-schedule-fixture",
      ssl: false,
      sslnegotiation: "postgres",
      options: "-c search_path=pg_catalog",
      replication: "false",
      max: 1,
      connectionTimeoutMillis: 1500,
      statement_timeout: 1500,
      query_timeout: 2000,
    };
    const pool = new pg.Pool(config);
    // A disconnected idle client is discarded by the pool.
    pool.on("error", () => {});
    try {
      return await hostedD1Schedule(binding, pool, (scope) =>
        fixtureProvider(scope, binding.httpPort),
      ).fetch(request);
    } finally {
      await pool.end();
    }
  },
};
