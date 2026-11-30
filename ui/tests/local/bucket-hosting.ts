import { once } from "node:events";
import { createServer } from "node:http";
import { Readable } from "node:stream";

interface BucketHandlers {
  api: { fetch(request: Request): Promise<Response> };
  schedule: { fetch(request: Request): Promise<Response> };
}

/** Place the local owner and schedule handlers on real loopback HTTP alongside the built UI. */
export async function hostBucketFixture(
  preview: string,
  compose: () => BucketHandlers,
) {
  let host = compose();
  let origin: string;
  const server = createServer(async (incoming, outgoing) => {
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
        };
        if (method !== "GET" && method !== "HEAD") {
          input.body = Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
        }
        const handler =
          url.pathname === "/scheduled" ? host.schedule : host.api;
        response = await handler.fetch(new Request(url, input));
      } else {
        const assetUrl = new URL(preview);
        assetUrl.pathname = url.pathname;
        assetUrl.search = url.search;
        response = await fetch(assetUrl);
      }

      const body = Buffer.from(await response.arrayBuffer());
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.end(body);
    } catch {
      outgoing.writeHead(503).end();
    }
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
    restart() {
      host = compose();
    },
    close() {
      return new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}
