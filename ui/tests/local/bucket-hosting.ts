import { once } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { Readable } from "node:stream";

/** Route application and emulated native schedule requests to their own handlers. */
interface BucketHandlers {
  api: { fetch(request: Request): Promise<Response> };
  schedule: { fetch(request: Request): Promise<Response> };
}

/**
 * Serve the built preview and real application handlers on loopback. The native
 * trigger header is a test input. The listener has no gateway identity to attest.
 * Recomposition replaces handlers while keeping the same origin and fixture ledger.
 * Closing aborts in-flight transport and drains handlers before the caller closes the ledger.
 */
export async function hostBucketFixture(
  preview: string,
  compose: () => BucketHandlers,
) {
  const previewOrigin = new URL(preview);
  if (
    previewOrigin.protocol !== "http:" ||
    previewOrigin.hostname !== "127.0.0.1" ||
    !previewOrigin.port ||
    previewOrigin.port === "0" ||
    (preview !== previewOrigin.origin && preview !== `${previewOrigin.origin}/`)
  ) {
    throw Error(
      "Bucket fixture requires an explicit 127.0.0.1 HTTP preview origin",
    );
  }

  let host = compose();
  let origin: string;
  const shutdown = new AbortController();
  const active = new Set<Promise<void>>();

  /** Forward one HTTP exchange without following redirects or forwarding static asset credentials. */
  async function respond(incoming: IncomingMessage, outgoing: ServerResponse) {
    const client = new AbortController();
    outgoing.once("close", () => client.abort());
    const signal = AbortSignal.any([shutdown.signal, client.signal]);
    try {
      const url = new URL(incoming.url ?? "/", origin);
      if (url.origin !== origin || incoming.headers.host !== url.host) {
        outgoing.writeHead(400).end();
        return;
      }

      let response: Response;
      if (url.pathname === "/scheduled" || url.pathname.startsWith("/api/")) {
        const headers = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          if (typeof value === "string") {
            headers.set(name, value);
          }
        }
        const method = incoming.method ?? "GET";
        const input: RequestInit & { duplex: "half" } = {
          method,
          headers,
          duplex: "half",
          signal,
        };
        if (method !== "GET" && method !== "HEAD") {
          input.body = Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
        }
        const handler =
          url.pathname === "/scheduled" ? host.schedule : host.api;
        response = await handler.fetch(new Request(url, input));
      } else {
        const assetUrl = new URL(previewOrigin);
        assetUrl.pathname = url.pathname;
        assetUrl.search = url.search;
        response = await fetch(assetUrl, { redirect: "error", signal });
      }

      if (
        response.status >= 300 &&
        response.status < 400 &&
        response.headers.has("location")
      ) {
        throw Error("Unexpected fixture redirect");
      }
      const body = Buffer.from(await response.arrayBuffer());
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.end(body);
    } catch {
      if (!outgoing.destroyed && !outgoing.headersSent) {
        outgoing.writeHead(503).end();
      } else {
        outgoing.destroy();
      }
    }
  }

  const server = createServer((incoming, outgoing) => {
    const request = respond(incoming, outgoing);
    active.add(request);
    void request.finally(() => active.delete(request));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw Error("No fixture port");
  }
  origin = `http://127.0.0.1:${address.port}`;

  return {
    origin,
    /** Recreate application handlers over the same durable ledger for later requests. */
    restart() {
      host = compose();
    },
    /** Stop accepting requests and release transport before the ledger is closed. */
    async close() {
      shutdown.abort();
      const closed = new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      server.closeAllConnections();
      await closed;
      await Promise.all(active);
    },
  };
}
