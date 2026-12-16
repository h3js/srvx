// Runtime-agnostic request body size limiting (web streams only, no Node APIs).
// Used by adapters that don't have a native body-size option (Node, Deno) and
// exported publicly (`srvx/body-limit`) so downstream layers (e.g. per-handler
// limits) can enforce the same streaming semantics and error shape.
// Bun enforces natively via `maxRequestBodySize`.

/**
 * Returns a request whose body is size-limited to `maxRequestBodySize`.
 *
 * If the request has no body it is returned unchanged; otherwise it is wrapped
 * in a `Proxy` that routes every body read (`body` / `text` / `json` /
 * `formData` / `arrayBuffer` / `blob` / `bytes` / `bodyUsed`) through a single
 * lazily-created size-limited stream and passes everything else through to the
 * original request. Used for runtimes that have no native body-size option (e.g.
 * Deno) and exported so downstream layers can apply per-handler limits.
 *
 * srvx's `ServerRequest._request` escape hatch is served over the same limited
 * stream, so unwrapping the request (`req._request`, or `new Request(req)` under
 * `patchGlobalRequest()`, which rewrites the input to `_request`) cannot reach
 * the raw body and bypass the limit.
 *
 * Proxy-wrapping (rather than rebuilding via `new Request(request, …)`) is
 * deliberate: it preserves the exact object handed in — including srvx's
 * `ServerRequest` augmentation (`runtime`, `waitUntil`, `ip`, `context`, …) —
 * and works on the Node adapter's `ServerRequest`. The returned
 * value is the same type as the input, so `limitRequestBody(req)` on a
 * `ServerRequest` yields a `ServerRequest`.
 *
 * When the request declares a `Content-Length` that already exceeds the limit,
 * the body is rejected early: the original body is cancelled without being read
 * and the returned request's body errors immediately with the
 * {@link createBodyTooLargeError | `413`-style error}. `Content-Length` is only
 * a fast path — it may be absent (chunked transfer encoding) or understated, so
 * the streaming limit is always enforced regardless. A request that overstates
 * its `Content-Length` is rejected on the declared length (a malformed request,
 * matching how e.g. Bun and nginx enforce limits). The error still surfaces when
 * the body is consumed (`request.text()` / `.json()` / `.arrayBuffer()` /
 * `.body`), matching the streamed-limit behaviour.
 *
 * Pass {@link BodyLimitOptions.createError | `options.createError`} to throw your
 * own error on overflow (e.g. a framework's native HTTP error) instead of the
 * default {@link createBodyTooLargeError | `413`-style error}. It is used for both
 * the `Content-Length` fast path and the streaming limit, and is forwarded to
 * `clone()` so clones stay limited with the same error.
 *
 * @see https://srvx.h3.dev/guide/body-limit
 */
export function limitRequestBody<T extends Request>(
  request: T,
  maxRequestBodySize: number,
  options?: BodyLimitOptions,
): T {
  if (!request.body) {
    return request;
  }

  const createError = options?.createError ?? createBodyTooLargeError;

  // Fast path: reject before reading a single byte when the declared size is
  // already over the limit. `Content-Length` is `1*DIGIT` per HTTP, so anything
  // else (absent, empty, decimal, hex, `Infinity`, whitespace) is treated as
  // unavailable and falls through to the authoritative streaming limit.
  const contentLengthHeader = request.headers.get("content-length");
  const contentLength =
    contentLengthHeader && /^\d+$/.test(contentLengthHeader)
      ? Number(contentLengthHeader)
      : Number.NaN;

  // Captured before the over-limit cancel below disturbs the original body, so
  // `bodyUsed` reports the request's real used-state (not our own cancellation)
  // and never regresses from `true` back to `false`.
  const initiallyUsed = request.bodyUsed;

  const overLimit = contentLength > maxRequestBodySize;
  if (overLimit) {
    // Cancel the original body up front (without reading it), matching the
    // rejected-early contract even if the returned request is never consumed.
    request.body.cancel(createError(maxRequestBodySize)).catch(() => {});
  }

  // A `Response` fronts the size-limited stream so every read method resolves
  // through one shared, already-spec-compliant body implementation. Built lazily
  // so an unconsumed limited request stays allocation-light, and cached so
  // repeated `body` / read-method access observes one consistent body. It carries
  // the request's `Content-Type` so `formData()` can find the multipart boundary
  // and `blob()` keeps its type.
  let limited: Response | undefined;
  // Native Request served for `_request` (see the trap below), cached alongside
  // `limited` so the size-limited body is only ever handed out once.
  let nativeRequest: globalThis.Request | undefined;
  const limitedBody = (): Response => {
    if (!limited) {
      const contentType = request.headers.get("content-type");
      limited = new Response(
        overLimit
          ? erroredStream(createError(maxRequestBodySize))
          : limitBodyStream(request.body!, maxRequestBodySize, options),
        contentType ? { headers: { "content-type": contentType } } : undefined,
      );
    }
    return limited;
  };

  return new Proxy(request, {
    get(target, prop) {
      if (prop === "body") {
        return limitedBody().body;
      }
      if (prop === "bodyUsed") {
        // The wrapper's body is `limited`; it is disturbed only once consumed
        // through the proxy. `initiallyUsed` carries over an input that was
        // already read before wrapping.
        return initiallyUsed || (limited?.bodyUsed ?? false);
      }
      if (typeof prop === "string" && bodyReadMethods.has(prop)) {
        return () => (limitedBody() as any)[prop]();
      }
      if (prop === "_request" && "_request" in target) {
        // srvx's `ServerRequest._request` materializes a native Request over the
        // *raw* body stream, so passing it through would hand out the unlimited
        // body to every consumer that unwraps a `ServerRequest` — `req._request`
        // itself, `new Request(req)` under `patchGlobalRequest()` (it rewrites
        // the input to `_request`), and anything forwarding `_request.body`.
        // Serve an equivalent request built over the size-limited body instead,
        // cached so repeated access observes one request. Mirrors the adapter's
        // own init; header mutations after this point are not shared with it.
        return (nativeRequest ??= new Request(target.url, {
          method: target.method,
          headers: target.headers,
          signal: target.signal,
          body: limitedBody().body,
          // @ts-expect-error Undici specific
          duplex: "half",
        }));
      }
      if (prop === "clone") {
        return () => {
          // Once `body` is accessed, the limiter holds the reader on the original
          // stream, so `target.clone()` throws (on the Node adapter it returns an
          // empty clone instead). While the limited body is unread, clone it: the
          // clone stays limited.
          if (
            limited &&
            !nativeRequest &&
            !overLimit &&
            !initiallyUsed &&
            !limited.bodyUsed &&
            !limited.body?.locked
          ) {
            // Tee by hand: undici 6 (Node 22) cancels the body of a dropped
            // `Response` clone when it is garbage collected.
            const [kept, cloned] = limited.body!.tee();
            limited = new Response(kept, { headers: limited.headers });
            // A native request keeps its metadata (`redirect`, `cf`, ...) through
            // `new Request(target, init)`. `ServerRequest` reads those fields from
            // `_request`, which cannot wrap the locked body, so rebuild it like the
            // `_request` trap does.
            const init = { body: cloned, duplex: "half" } as RequestInit;
            return "_request" in target
              ? new Request(target.url, {
                  method: target.method,
                  headers: target.headers,
                  signal: target.signal,
                  ...init,
                })
              : new Request(target, {
                  ...init,
                  // A non-empty `init` resets these two.
                  referrer: target.referrer,
                  referrerPolicy: target.referrerPolicy,
                });
          }
          // Re-apply the limit to the clone so it can't be used to read an
          // unbounded body. A used or locked body keeps native semantics.
          return limitRequestBody(target.clone() as T, maxRequestBodySize, options);
        };
      }
      // Read from the original with `target` as the receiver (never the proxy):
      // `ServerRequest` getters and native `Request` methods reach for internal
      // state / private fields and would throw if invoked on the proxy. Bind
      // methods to `target` for the same reason.
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as T;
}

/**
 * Wraps a body `ReadableStream` so the total number of bytes read cannot exceed
 * `maxRequestBodySize`.
 *
 * The wrapper is **pull-based**: it reads from the upstream stream only when the
 * consumer pulls, so it preserves backpressure and never buffers the whole body.
 * As soon as the accumulated size passes the limit, the wrapped stream errors
 * with the {@link createBodyTooLargeError | `413`-style error} and the upstream
 * stream is cancelled with that same error (so the underlying source can stop
 * producing / release the socket). Cancelling the wrapped stream propagates to
 * the upstream stream.
 *
 * Pass {@link BodyLimitOptions.createError | `options.createError`} to error the
 * stream with your own error on overflow instead of the default
 * {@link createBodyTooLargeError | `413`-style error}.
 *
 * @see https://srvx.h3.dev/guide/body-limit
 */
export function limitBodyStream(
  stream: ReadableStream<Uint8Array>,
  maxRequestBodySize: number,
  options?: BodyLimitOptions,
): ReadableStream<Uint8Array> {
  const createError = options?.createError ?? createBodyTooLargeError;
  const reader = stream.getReader();
  let size = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      size += value.byteLength;
      if (size > maxRequestBodySize) {
        const error = createError(maxRequestBodySize);
        reader.cancel(error).catch(() => {});
        controller.error(error);
        return;
      }
      controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

/** Body-reading methods routed through the size-limited body by {@link limitRequestBody}. */
const bodyReadMethods = /* @__PURE__ */ new Set([
  "arrayBuffer",
  "blob",
  "bytes",
  "formData",
  "json",
  "text",
]);

/**
 * The canonical error thrown when a request body exceeds `maxRequestBodySize`.
 *
 * It carries a stable, documented shape so any layer can map it to an HTTP
 * `413 Content Too Large` response without string matching.
 *
 * @see https://srvx.h3.dev/guide/body-limit
 */
export class BodyTooLargeError extends Error {
  /** Stable machine-readable code. */
  code = "ERR_BODY_TOO_LARGE" as const;
  /** HTTP status to respond with. */
  statusCode = 413 as const;
  /** Alias of {@link statusCode}. */
  status = 413 as const;
  /** HTTP status text to respond with. */
  statusText = "Content Too Large" as const;

  /** Always `"HTTPError"`, so h3 handles it as an HTTP error. */
  // Prototype getter (not a class field) so `name` isn't an own enumerable property.
  override get name(): "HTTPError" {
    return "HTTPError";
  }

  /** Client-safe JSON body (omits `code`). */
  toJSON(): { status: 413; statusText: "Content Too Large"; message: string } {
    return { status: this.status, statusText: this.statusText, message: this.message };
  }
}

/**
 * Factory for the error thrown when a body exceeds `maxRequestBodySize`, injectable
 * via {@link BodyLimitOptions.createError} to override the default.
 *
 * @see https://srvx.h3.dev/guide/body-limit
 */
export type BodyLimitErrorFactory = (maxRequestBodySize: number) => unknown;

/**
 * Options for {@link limitRequestBody} and {@link limitBodyStream}.
 *
 * @see https://srvx.h3.dev/guide/body-limit
 */
export interface BodyLimitOptions {
  /**
   * Factory for the error thrown on overflow. Defaults to {@link createBodyTooLargeError}.
   */
  createError?: BodyLimitErrorFactory;
}

/**
 * Creates the canonical {@link BodyTooLargeError | `413 Content Too Large` error}
 * used across srvx when a request body exceeds the configured `maxRequestBodySize`.
 *
 * @see https://srvx.h3.dev/guide/body-limit
 */
export function createBodyTooLargeError(maxRequestBodySize: number): BodyTooLargeError {
  // Always a fresh instance: errors carry a stack and can be mutated by consumers.
  return new BodyTooLargeError(
    `Request body exceeds the maximum allowed size of ${maxRequestBodySize} bytes.`,
  );
}

/** A `ReadableStream` that errors immediately with `error`, without producing any bytes. */
function erroredStream(error: unknown): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(error);
    },
  });
}
