/** Apply the one-second control body limit or the caller's earlier expiry, whichever comes first. */
export function requestBodySignal(request: Request, remainingMs: number) {
  if (!(remainingMs > 0)) throw Error("Request body deadline elapsed");
  return AbortSignal.any([
    request.signal,
    AbortSignal.timeout(Math.min(1000, Math.ceil(remainingMs))),
  ]);
}

/** Race a single asynchronous step with the encompassing deadline and release its listener. */
export async function untilAborted<T>(
  signal: AbortSignal,
  action: () => T | Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  let stop: (() => void) | undefined;
  const cancelled = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    const pending = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return action();
    });
    return await Promise.race([pending, cancelled]);
  } finally {
    if (stop) signal.removeEventListener("abort", stop);
  }
}

/** Cancel unused response bodies without waiting for their underlying cancellation hook. */
export function discardBody(body: ReadableStream<Uint8Array> | null) {
  void body?.cancel().catch(() => undefined);
}

/** Race the send and discard a response that arrives after the waiter has been aborted. */
export async function fetchUntilAborted<T extends Pick<Response, "body">>(
  signal: AbortSignal,
  send: () => Promise<T>,
) {
  let arrived: T | undefined;
  try {
    const response = await untilAborted(signal, async () => {
      const response = await send();
      if (signal.aborted) {
        discardBody(response.body);
        signal.throwIfAborted();
      }
      arrived = response;
      return response;
    });
    signal.throwIfAborted();
    return response;
  } catch (error) {
    discardBody(arrived?.body ?? null);
    throw error;
  }
}

/**
 * Read within the byte, chunk and time limits.
 * Callers expecting highly fragmented streams may allow a higher chunk limit.
 * Decode strict UTF-8 and pass it to a synchronous parser, which defaults to JSON.parse.
 * Cancel incomplete streams without waiting.
 */
export async function boundedJson(
  body: ReadableStream<Uint8Array> | null,
  signal: AbortSignal,
  maxBytes: number,
  parse: (text: string) => unknown = JSON.parse,
  maxChunks = 128,
): Promise<unknown> {
  if (!body) throw Error("JSON body required");
  const reader = body.getReader();
  const bytes = new Uint8Array(maxBytes);
  let offset = 0;
  try {
    for (let chunks = 0; chunks < maxChunks; chunks++) {
      const part = await untilAborted(signal, () => reader.read());
      signal.throwIfAborted();
      if (part.done)
        return parse(
          new TextDecoder("utf-8", { fatal: true }).decode(
            bytes.subarray(0, offset),
          ),
        );
      if (!(part.value instanceof Uint8Array))
        throw Error("JSON body requires bytes");
      if (part.value.byteLength > bytes.length - offset)
        throw Error("JSON body exceeds limit");
      bytes.set(part.value, offset);
      offset += part.value.byteLength;
    }
    throw Error("JSON body exceeds chunk limit");
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
