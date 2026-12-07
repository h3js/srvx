import { PassThrough, Readable as NodeReadable, Writable as NodeWritable } from "node:stream";

import { getNativeClass, lazyInherit } from "../../_inherit.ts";
import { isNullBodyStatus } from "../../_utils.ts";
import type { ResponseBody } from "../../types.ts";

export const kNativeResponse: symbol = /* @__PURE__ */ Symbol.for("srvx.nativeResponse");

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
    body.cancel().catch(() => {});
  } else if (typeof (body as NodeReadable | undefined)?.pipe === "function") {
    if (typeof (body as NodeReadable).destroy === "function") {
      (body as NodeReadable).on?.("error", () => {});
      (body as NodeReadable).destroy();
    } else {
      (body as { abort?: () => void }).abort?.();
    }
  }
}

/**
 * Fast Response for Node.js runtime
 *
 * It is faster because in most cases it doesn't create a full Response instance.
 */
export const NodeResponse: {
  new (
    body?: ResponseBody | null,
    init?: ResponseInit,
  ): globalThis.Response & {
    _toNodeResponse: () => PreparedNodeResponse;
  };
  json(
    data: unknown,
    init?: ResponseInit,
  ): globalThis.Response & { _toNodeResponse: () => PreparedNodeResponse };
} = /* @__PURE__ */ (() => {
  const NativeResponse = getNativeClass(kNativeResponse, globalThis.Response);

  class NodeResponse implements Partial<Response> {
    #body?: ResponseBody | null;
    #status?: number;
    #statusText?: string;
    #headers?: Headers;
    #response?: globalThis.Response;
    #contentLength?: number;

    constructor(body?: ResponseBody | null, init?: ResponseInit) {
      if (init) {
        const status = Number(init.status ?? 200);
        // The Node adapter also accepts informational HTTP statuses.
        if (!Number.isInteger(status) || status < 100 || status > 599) {
          throw new RangeError(`Invalid response status code: ${status}`);
        }
        this.#status = status;
        this.#statusText = init.statusText;
        const headers = init.headers;
        if (headers !== undefined) {
          this.#headers = new Headers(headers);
        }
      }
      this.#body = body;
    }

    static [Symbol.hasInstance](val: unknown) {
      // Only widen the check for `NodeResponse` itself. Subclasses inherit this
      // static, and when `NodeResponse` is installed as `globalThis.Response`,
      // `class X extends Response {}` must not match every response.
      if (this === NodeResponse) {
        return val instanceof NativeResponse;
      }
      return Object.prototype.isPrototypeOf.call(this.prototype, val as object);
    }

    static json(data: unknown, init?: ResponseInit) {
      const body = JSON.stringify(data);
      if (body === undefined) {
        throw new TypeError("Value is not JSON serializable");
      }
      const response = new NodeResponse(body, init);
      const headers = response.headers;
      if (!headers.has("content-type")) {
        headers.set("content-type", "application/json");
      }
      return response;
    }

    get status(): number {
      return this.#response?.status ?? this.#status ?? 200;
    }

    get statusText(): string {
      // Default to the spec's empty reason phrase (matching native `Response`,
      // Bun and Deno) rather than Node's `STATUS_CODES` phrase (e.g. "OK").
      // Node uses an explicit "" verbatim in `writeHead`, so the wire status
      // line carries an empty reason phrase too (legal per RFC 9112).
      return this.#response?.statusText || this.#statusText || "";
    }

    get headers(): Headers {
      if (this.#response) {
        return this.#response.headers;
      }
      return (this.#headers ??= new Headers());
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

      // Derived length for `_toNodeResponse()`, kept out of `headers` to match native `Response`.
      if (typeof body === "string") {
        this.#contentLength = Buffer.byteLength(body);
      } else if (
        body instanceof ArrayBuffer ||
        body instanceof Uint8Array ||
        body instanceof DataView
      ) {
        this.#contentLength = body.byteLength;
      } else if (body instanceof Blob) {
        this.#contentLength = body.size;
      }

      this.#response = new NativeResponse(body, {
        status: this.#status,
        statusText: this.#statusText,
        headers: this.#headers,
      });
      this.#status = undefined;
      this.#statusText = undefined;
      this.#headers = undefined;
      this.#body = undefined;

      return this.#response;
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
        if (!this.#response.bodyUsed) {
          contentLength = this.#contentLength;
        }
      } else if (this.#body != null && isNullBodyStatus(status)) {
        // Discard the body and its derived headers for null-body statuses
        // (RFC 9110 §8.6). Keep explicit headers, such as a 304's content-length.
        disposeBody(this.#body);
      } else if (this.#body != null) {
        // `!= null` (not a truthy check): an empty-string body is falsy but must
        // still receive the implicit `text/plain` content-type and a
        // `content-length: 0`, matching native `Response("")`.
        if (this.#body instanceof ReadableStream) {
          body = this.#body;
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
      const headerEntries = this.#response?.headers ?? this.#headers;
      let hasContentTypeHeader: boolean | undefined;
      let hasContentLength: boolean | undefined;
      if (headerEntries) {
        for (const [key, value] of headerEntries) {
          headers.push(key, value);
          if (key === "content-type") {
            hasContentTypeHeader = true;
          } else if (key === "content-length") {
            hasContentLength = true;
          }
        }
      }
      if (contentType && !hasContentTypeHeader) {
        headers.push("content-type", contentType);
      }
      // `!= null` so a computed `content-length: 0` (e.g. an empty-string body)
      // is emitted, matching native `Response`.
      if (contentLength != null && !hasContentLength) {
        headers.push("content-length", String(contentLength));
      }

      // Free up memory
      this.#status = undefined;
      this.#statusText = undefined;
      this.#headers = undefined;
      this.#response = undefined;
      this.#contentLength = undefined;
      this.#body = undefined;

      return {
        status,
        statusText,
        headers,
        body,
      };
    }
  }

  lazyInherit(NodeResponse.prototype, NativeResponse.prototype, "_response");

  Object.setPrototypeOf(NodeResponse, NativeResponse);
  Object.setPrototypeOf(NodeResponse.prototype, NativeResponse.prototype);

  return NodeResponse as any;
})();

export type NodeResponse = InstanceType<typeof NodeResponse>;
