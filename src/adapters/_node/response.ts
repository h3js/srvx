import { PassThrough, Readable as NodeReadable, Writable as NodeWritable } from "node:stream";

import { getNativeClass, lazyInherit } from "../../_inherit.ts";
import { isNullBodyStatus } from "../../_utils.ts";
import type { ResponseBody } from "../../types.ts";

export const kNativeResponse: symbol = /* @__PURE__ */ Symbol.for("srvx.nativeResponse");

// RFC 9110 `reason-phrase` (plus `obs-text`), as native `Response` checks it.
function isValidStatusText(statusText: string): boolean {
  for (let i = 0; i < statusText.length; i++) {
    const c = statusText.charCodeAt(i);
    if (c > 0xff || c === 0x7f || (c < 0x20 && c !== 0x09)) {
      return false;
    }
  }
  return true;
}

// prettier-ignore
export type PreparedNodeResponseBody = string | Buffer | Uint8Array | DataView | ReadableStream | NodeReadable | undefined | null;

export interface PreparedNodeResponse {
  status: number;
  statusText: string;
  /** Flat rawHeaders-style list: `[name1, value1, name2, value2, …]` */
  headers: string[];
  body: PreparedNodeResponseBody;
}

/**
 * Replaces the headers of a response init.
 *
 * `init` may be a `Response` (e.g. `new Response(res.body, res)`), whose
 * `status` and `statusText` are prototype getters that an object spread drops.
 */
function withHeaders(init: ResponseInit | undefined, headers: HeadersInit): ResponseInit {
  return { status: init?.status, statusText: init?.statusText, headers };
}

/**
 * Releases a body that will never be read: streams are cancelled/destroyed so
 * their source is freed. Duck-typed pipe objects (e.g. React's PipeableStream)
 * expose `abort()` instead of `destroy()`. Non-stream bodies are ignored.
 *
 * A stream whose `_destroy()` fails emits `error` even when `destroy()` is
 * called without one; nothing else listens on a discarded body, so swallow it
 * rather than let it surface as an `uncaughtException`.
 *
 * @internal
 */
export function disposeBody(body: unknown): void {
  if (body instanceof ReadableStream) {
    disposeWebStream(body);
  } else if (typeof (body as NodeReadable | undefined)?.pipe === "function") {
    if (typeof (body as NodeReadable).destroy === "function") {
      (body as NodeReadable).on?.("error", () => {});
      (body as NodeReadable).destroy();
    } else {
      (body as { abort?: () => void }).abort?.();
    }
  }
}

/** Streams whose `cancel()` releases the source without a read. */
const iterableStreams = /* @__PURE__ */ new WeakSet<ReadableStream>();

/**
 * Cancels a web stream that was never read.
 *
 * For a native `Response` created from a Node.js stream, `cancel()` alone does
 * not reach the source: undici calls `return()` on an async generator that
 * never started, which skips its cleanup. One read starts the generator, so
 * cancelling afterwards works, although an idle source is only released once it
 * produces data or ends.
 *
 * Limited to streams that do not buffer ahead, as the ones undici creates: the
 * read costs any other source an extra `pull()`.
 */
function disposeWebStream(stream: ReadableStream): void {
  if (
    stream.locked ||
    iterableStreams.has(stream) ||
    getControllerState(stream)?.highWaterMark !== 0
  ) {
    stream.cancel().catch(() => {});
    return;
  }
  const reader = stream.getReader();
  reader.read().catch(() => {});
  // The read only reaches the source once the stream has started.
  setImmediate(() => {
    // A source may answer that one `pull()` from a callback, after the cancel.
    const controller = getInternalState(stream)?.controller;
    ignoreNextCall(controller, "enqueue");
    ignoreNextCall(controller, "close");
    reader.cancel().catch(() => {});
  });
}

/**
 * Ignores one `controller.close()` on a byte stream about to be cancelled.
 *
 * When a native `Response` is created from a Node.js stream (or any async
 * iterable), the undici bundled with Node.js 22 and 24 closes the body once the
 * source ends, also if it was cancelled while that last read was pending.
 * Waiting for the read before cancelling is not an option: an idle source would
 * never be released.
 *
 * @internal
 */
export function ignoreLateClose(stream: ReadableStream): void {
  const controller = getInternalState(stream)?.controller;
  if (controller instanceof ReadableByteStreamController) {
    ignoreNextCall(controller, "close");
  }
}

// Only one call: a source that keeps producing still gets the native error.
function ignoreNextCall(controller: any, method: "enqueue" | "close"): void {
  Object.defineProperty(controller, method, {
    configurable: true,
    value: () => {
      delete controller[method];
    },
  });
}

// Node.js keeps web stream internals behind a `kState` symbol, the only way to
// reach the controller of a stream created elsewhere. `undefined` on other
// runtimes, where callers fall back to a plain `cancel()`.
function getInternalState(target: object): any {
  const kState = Object.getOwnPropertySymbols(target).find((s) => s.description === "kState");
  return kState && (target as any)[kState];
}

function getControllerState(stream: ReadableStream): { highWaterMark?: number } | undefined {
  const controller = getInternalState(stream)?.controller;
  return controller && getInternalState(controller);
}

/**
 * Converts an async iterable body (e.g. a Node.js `Readable`) to a web stream,
 * as native `Response` does.
 *
 * Created here rather than by undici so that cancelling destroys a Node.js
 * stream right away, not once its pending read settles, and so that nothing is
 * done to the stream after it was cancelled.
 *
 * Not a byte stream: those detach the buffers they are given, so each chunk
 * would have to be copied. BYOB readers are not supported in return, as with
 * the undici bundled with Node.js 26.
 */
function iterableToWeb(source: AsyncIterable<any>): ReadableStream<Uint8Array> {
  const iterator = source[Symbol.asyncIterator]();
  let cancelled = false;
  const stream: ReadableStream<Uint8Array> = new ReadableStream(
    {
      async pull(controller) {
        let chunk: Uint8Array;
        do {
          const { done, value } = await iterator.next();
          if (cancelled) {
            return;
          }
          if (done) {
            controller.close();
            return;
          }
          chunk = value instanceof Uint8Array ? value : Buffer.from(value);
        } while (chunk.byteLength === 0);
        controller.enqueue(chunk);
      },
      async cancel() {
        cancelled = true;
        disposeBody(source);
        await iterator.return?.();
      },
    },
    // Do not read the source before the body is used.
    { highWaterMark: 0 },
  );
  iterableStreams.add(stream);
  return stream;
}

/**
 * Fast Response for Node.js runtime
 *
 * It is faster because in most cases it doesn't create a full Response instance.
 */
type NodeResponseInstance = globalThis.Response & {
  _toNodeResponse: () => PreparedNodeResponse;
  /** @internal */
  _withHeaders: (headers: HeadersInit, nullBody?: boolean) => NodeResponseInstance;
};

export const NodeResponse: {
  new (body?: ResponseBody | null, init?: ResponseInit): NodeResponseInstance;
  json(data: unknown, init?: ResponseInit): NodeResponseInstance;
} = /* @__PURE__ */ (() => {
  const NativeResponse = getNativeClass(kNativeResponse, globalThis.Response);
  const isBun = !!(globalThis as { Bun?: unknown }).Bun;

  class NodeResponse implements Partial<Response> {
    #body?: ResponseBody | null;
    #init?: ResponseInit;
    #headers?: Headers;
    #response?: globalThis.Response;
    // Only set once materialized. A single field, to keep instances small.
    #derived?: { length?: number; type?: string };

    constructor(body?: ResponseBody | null, init?: ResponseInit) {
      if (init) {
        validateInit(init);
      }
      this.#body = body;
      this.#init = init;
    }

    static [Symbol.hasInstance](val: unknown) {
      // Only widen the check for `NodeResponse` itself. Subclasses inherit this
      // static, and when `NodeResponse` is installed as `globalThis.Response`,
      // `class X extends Response {}` must not match every response.
      // Compare prototypes, not `this`: a `Proxy` of the class (e.g. MSW's
      // interceptor on `globalThis.Response`) is `this` here but forwards `prototype`.
      if (this.prototype === NodeResponse.prototype) {
        return val instanceof NativeResponse;
      }
      return Object.prototype.isPrototypeOf.call(this.prototype, val as object);
    }

    static json(data: unknown, init?: ResponseInit) {
      const body = JSON.stringify(data);
      if (body === undefined) {
        throw new TypeError("Value is not JSON serializable");
      }
      let headers = init?.headers;
      if (!headers) {
        headers = { "content-type": "application/json" };
      } else {
        const merged = new Headers(headers);
        if (!merged.has("content-type")) {
          merged.set("content-type", "application/json");
        }
        headers = merged;
      }
      return new NodeResponse(body, init ? withHeaders(init, headers) : { headers });
    }

    get status(): number {
      return this.#response?.status || this.#init?.status || 200;
    }

    get statusText(): string {
      // Default to the spec's empty reason phrase (matching native `Response`,
      // Bun and Deno) rather than Node's `STATUS_CODES` phrase (e.g. "OK").
      // Node uses an explicit "" verbatim in `writeHead`, so the wire status
      // line carries an empty reason phrase too (legal per RFC 9112).
      return this.#response?.statusText || this.#init?.statusText || "";
    }

    get headers(): Headers {
      if (this.#response) {
        return this.#response.headers;
      }
      if (this.#headers) {
        return this.#headers;
      }
      // Copy the init headers instead of adopting the caller's instance, so that
      // mutating `res.headers` can't leak back into a shared "template" Headers
      // (CORS/security presets, per-route defaults), matching native `Response`.
      // The copy is lazy: it only happens once someone reaches for `.headers`.
      // The read-only path (`_toNodeResponse()`) iterates `#init.headers`
      // directly and stays zero-copy.
      return (this.#headers = new Headers(this.#init?.headers));
    }

    get ok(): boolean {
      if (this.#response) {
        return this.#response.ok;
      }
      const status = this.status;
      return status >= 200 && status < 300;
    }

    get _response(): globalThis.Response {
      if (this.#response) {
        return this.#response;
      }

      // Undici accepts standard Response body or async iterators (which Node Readable implements too).
      // Pipeable objects, like React's renderToPipeableStream, do not implement async iterators.
      let body: ResponseBody | null | undefined = this.#body;
      if (body != null && isNullBodyStatus(this.status)) {
        // Same as `_toNodeResponse()`: ignore the body instead of throwing. Only
        // 204/205/304 get here: native `Response` still throws a `RangeError`
        // for any 1xx status, so those only work on the `_toNodeResponse()` path.
        disposeBody(body);
        body = null;
      } else if (
        body &&
        typeof (body as unknown as NodeReadable).pipe === "function" &&
        !(body instanceof NodeReadable)
      ) {
        const stream = new PassThrough();
        (body as unknown as NodeReadable).pipe(stream);
        const abort = (body as unknown as { abort?: () => void }).abort;
        if (abort) {
          stream.once("close", () => abort());
        }
        body = stream as unknown as ResponseBody;
      }

      // A consumed stream is left to native `Response`, which throws for it.
      if (
        typeof (body as unknown as AsyncIterable<unknown>)?.[Symbol.asyncIterator] === "function" &&
        !(body instanceof ReadableStream) &&
        !NodeReadable.isDisturbed(body as unknown as NodeReadable)
      ) {
        body = iterableToWeb(body as unknown as AsyncIterable<unknown>);
      }

      // Derived length for `_toNodeResponse()`, kept out of `headers` to match native `Response`.
      if (typeof body === "string") {
        this.#derived = { length: Buffer.byteLength(body) };
      } else if (
        body instanceof ArrayBuffer ||
        body instanceof Uint8Array ||
        body instanceof DataView
      ) {
        this.#derived = { length: body.byteLength };
      } else if (body instanceof Blob) {
        this.#derived = { length: body.size };
      }

      this.#response = new NativeResponse(
        body,
        this.#headers ? withHeaders(this.#init, this.#headers) : this.#init,
      );

      // Bun drops the `content-type` derived from the body (`FormData`,
      // `URLSearchParams`, `Blob`) if `.body` is read before `.headers`, so read
      // `.headers` first. For a string it never exposes one: keep it for
      // `_toNodeResponse()`, also out of `headers` to match native `Response`.
      // Bun only: Node does not need it, and it makes materializing slower.
      if (isBun && !this.#response.headers.has("content-type") && typeof body === "string") {
        this.#derived!.type = "text/plain;charset=UTF-8";
      }

      this.#init = undefined;
      this.#headers = undefined;
      this.#body = undefined;

      return this.#response;
    }

    /**
     * Returns a copy with the same status and body but new `headers`, without
     * materializing the native `Response` (which `new Response(res.body, …)`
     * would do, losing the derived `content-length` and locking the body).
     *
     * Lets frameworks merge staged headers (e.g. h3's `prepareResponse`) while
     * keeping header merge rules on their side. The body moves to the copy: a
     * string/buffer/Blob body can still be read from this instance, a stream
     * body can not. With `nullBody`, the copy has no body and the original one
     * is released (streams are cancelled), e.g. for `HEAD` or a null-body status.
     *
     * @internal
     */
    _withHeaders(headers: HeadersInit, nullBody?: boolean): NodeResponse {
      const body = this.#response ? this.#response.body : this.#body;
      if (nullBody) {
        disposeBody(body);
      }
      const copy = new NodeResponse(nullBody ? null : body, {
        status: this.status,
        statusText: this.statusText,
        headers,
      });
      if (!nullBody && this.#derived?.type) {
        // The body is now a stream, which has no type of its own.
        copy.#derived = { type: this.#derived.type };
      }
      return copy;
    }

    _toNodeResponse() {
      // Status
      const status = this.status;
      const statusText = this.statusText;

      // Body
      let body: PreparedNodeResponseBody;
      let contentType: string | undefined | null;
      let contentLength: string | number | undefined | null;
      if (this.#response) {
        body = this.#response.body;
        contentType = this.#derived?.type;
        if (!this.#response.bodyUsed) {
          contentLength = this.#derived?.length;
        }
      } else if (this.#body != null && isNullBodyStatus(status)) {
        // A body on a null-body status (1xx, 204, 205, 304). Native `Response`
        // throws for it; `FastResponse` ignores the body as if it were `null`:
        // no body bytes and no derived content-type/length (RFC 9110 §8.6).
        // Explicit headers, e.g. a 304's content-length, are kept.
        disposeBody(this.#body);
      } else if (this.#body != null) {
        // `!= null` (not a truthy check): an empty-string body is falsy but must
        // still receive the implicit `text/plain` content-type and a
        // `content-length: 0`, matching native `Response("")`.
        if (this.#body instanceof ReadableStream) {
          body = this.#body;
          contentType = this.#derived?.type;
        } else if (typeof this.#body === "string") {
          body = this.#body;
          contentType = "text/plain; charset=UTF-8";
          contentLength = Buffer.byteLength(this.#body);
        } else if (this.#body instanceof ArrayBuffer) {
          body = Buffer.from(this.#body);
          contentLength = this.#body.byteLength;
        } else if (this.#body instanceof Uint8Array) {
          body = this.#body;
          contentLength = this.#body.byteLength;
        } else if (this.#body instanceof DataView) {
          // Only the view's window (byteOffset..byteOffset+byteLength) is part of
          // the body. `Buffer.from(view.buffer)` would send the whole underlying
          // ArrayBuffer while content-length is the view length — wrong bytes to
          // the client and stray bytes left in a keep-alive connection.
          body = Buffer.from(this.#body.buffer, this.#body.byteOffset, this.#body.byteLength);
          contentLength = this.#body.byteLength;
        } else if (this.#body instanceof Blob) {
          body = this.#body.stream();
          contentType = this.#body.type;
          contentLength = this.#body.size;
        } else if (typeof (this.#body as unknown as NodeReadable).pipe === "function") {
          body = this.#body as unknown as NodeReadable;
        } else {
          body = this._response.body;
        }
      }

      // Headers (flat rawHeaders-style list — avoids a per-response flatten in writeHead)
      const headers: string[] = [];
      const initHeaders = this.#init?.headers;
      const headerEntries =
        this.#response?.headers ||
        this.#headers ||
        (initHeaders
          ? Array.isArray(initHeaders)
            ? initHeaders
            : initHeaders?.entries
              ? (initHeaders as Headers).entries()
              : Object.entries(initHeaders)
          : undefined);
      let hasContentTypeHeader: boolean | undefined;
      let hasContentLength: boolean | undefined;
      let hasTransferEncoding: boolean | undefined;
      if (headerEntries) {
        for (const [key, value] of headerEntries) {
          // Normalize names once: enables case-insensitive content-type /
          // content-length dedup and matches native Response header casing.
          const lowerKey = typeof key === "string" ? key.toLowerCase() : String(key);
          if (Array.isArray(value)) {
            for (const v of value) {
              headers.push(lowerKey, v);
            }
          } else {
            headers.push(lowerKey, value);
          }
          if (lowerKey === "content-type") {
            hasContentTypeHeader = true;
          } else if (lowerKey === "content-length") {
            hasContentLength = true;
          } else if (lowerKey === "transfer-encoding") {
            hasTransferEncoding = true;
          }
        }
      }
      if (contentType && !hasContentTypeHeader) {
        headers.push("content-type", contentType);
      }
      // `!= null` so a computed `content-length: 0` (e.g. an empty-string body)
      // is emitted, matching native `Response`. Not next to a `transfer-encoding`
      // header (e.g. forwarded from an upstream), which would make an invalid
      // message (RFC 9112 §6.2) that strict parsers reject.
      if (contentLength != null && !hasContentLength && !hasTransferEncoding) {
        headers.push("content-length", String(contentLength));
      }

      // Free up memory
      this.#init = undefined;
      this.#headers = undefined;
      this.#response = undefined;
      this.#derived = undefined;
      this.#body = undefined;

      return {
        status,
        statusText,
        headers,
        body,
      };
    }
  }

  /**
   * Throws for an invalid `status` or `statusText` at construction, as native
   * `Response` does, so the error surfaces inside the handler (where a
   * framework's error handling can answer it) instead of later, when the
   * adapter serializes the response (#340). Valid values cost a few
   * comparisons; anything else is handed to the native constructor, which
   * applies the WebIDL conversion (e.g. `"204"` is accepted) and throws its own
   * error. Unlike native, 1xx statuses are accepted: the Node adapter can send
   * them. Headers stay unvalidated until they are read, keeping construction
   * allocation-free.
   */
  function validateInit(init: ResponseInit): void {
    const status = init.status;
    if (status !== undefined && !(status >= 100 && status <= 599)) {
      new NativeResponse(null, { status });
    }
    const statusText = init.statusText;
    if (statusText && !(typeof statusText === "string" && isValidStatusText(statusText))) {
      new NativeResponse(null, { statusText });
    }
  }

  lazyInherit(NodeResponse.prototype, NativeResponse.prototype, "_response");

  Object.setPrototypeOf(NodeResponse, NativeResponse);
  Object.setPrototypeOf(NodeResponse.prototype, NativeResponse.prototype);

  return NodeResponse as any;
})();

export type NodeResponse = InstanceType<typeof NodeResponse>;
