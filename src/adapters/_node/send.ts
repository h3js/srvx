import { type Readable as NodeReadable } from "node:stream";
import type NodeHttp from "node:http";
import type { NodeServerResponse } from "../../types.ts";
import { disposeBody, type NodeResponse } from "./response.ts";

/**
 * Sends a web `Response` to a Node.js `ServerResponse`.
 *
 * The returned promise resolves once the response has been fully sent
 * (kept for `toNodeHandler` consumers that await completion).
 */
export function sendNodeResponse(
  nodeRes: NodeServerResponse,
  webRes: Response | NodeResponse,
): Promise<void> {
  try {
    return _sendNodeResponse(nodeRes, webRes, false) || Promise.resolve();
  } catch (error) {
    return Promise.reject(error);
  }
}

/**
 * Fire-and-forget variant for the internal `serve()` path: node:http ignores
 * the request listener's return value, so tracking `end()` completion with a
 * per-response Promise (and the microtask hops to settle it) is pure overhead
 * there. Streaming bodies still return their tracking promise (it drives
 * their own cleanup).
 *
 * A synchronous throw during serialization (e.g. an invalid header value in
 * `writeHead`) must not escape the request listener — that would surface as an
 * `uncaughtException` and take the process down. Guard it here and fail the
 * single response instead.
 *
 * @internal
 */
export function sendNodeResponseDetached(
  nodeRes: NodeServerResponse,
  webRes: Response | NodeResponse,
  silent?: boolean,
): Promise<void> | void {
  try {
    return _sendNodeResponse(nodeRes, webRes, true);
  } catch (error) {
    handleSendError(nodeRes, error, silent);
  }
}

/** @internal */
export function handleSendError(
  nodeRes: NodeServerResponse,
  error: unknown,
  silent?: boolean,
): void {
  // A synchronous throw here is almost always a serialization bug (e.g. an
  // invalid header name/value passed to `writeHead`). Without a diagnostic the
  // client just sees a bare 500 with no way to trace the cause. Surface the
  // underlying error on the server (unless silenced) while keeping the client
  // response detail-free.
  if (!silent) {
    console.error("[srvx] Failed to send response:", error);
  }
  failResponse(nodeRes);
}

/**
 * Answers an error that escaped the fetch handler with a bare 500.
 *
 * Bun and Deno both back their handler with a runtime-level catch that answers
 * 500 and keeps serving; node:http has no equivalent, so an escaping error
 * becomes a process-level `uncaughtException`/`unhandledRejection` (fatal for
 * an unguarded process) and leaves the client socket hanging until it times
 * out. Catching here keeps the default path consistent across runtimes.
 *
 * Mostly reached when no `error` option is set, since `errorPlugin` otherwise
 * handles the error as middleware first — but it also backstops an `error`
 * handler that throws itself.
 *
 * @internal
 */
export function sendErrorResponse(
  nodeRes: NodeServerResponse,
  error: unknown,
  silent?: boolean,
): void {
  // Mirrors the Bun/Deno default of logging the cause server-side; the client
  // response stays detail-free.
  if (!silent) {
    console.error("[srvx] Unhandled error in fetch handler:", error);
  }
  failResponse(nodeRes);
}

function failResponse(nodeRes: NodeServerResponse): void {
  if (nodeRes.writableEnded) {
    // Response already complete (e.g. the handler wrote directly to
    // `req.runtime.node.res` and then failed) — nothing left to answer with.
    return;
  }
  if (nodeRes.headersSent) {
    // Status line already committed — the only recovery is to tear down the socket.
    nodeRes.destroy();
  } else {
    nodeRes.statusCode = 500;
    // `writeHead` assigns `statusMessage` *before* validating it, so a throw from
    // an invalid reason phrase leaves the bad value behind on the response.
    // `end()` re-enters `writeHead` via `_implicitHeader()`, so without this reset
    // the recovery path throws the same error again -- out of the catch that was
    // meant to contain it, and fatally (#290). Empty lets Node fill in the
    // default phrase for the new status code.
    // HTTP/2 has no reason phrase (touching `statusMessage` there only emits a
    // process warning) and `writeHead` never sets one for it.
    if (nodeRes.req?.httpVersion !== "2.0") {
      nodeRes.statusMessage = "";
    } else {
      // HTTP/2 `writeHead` stores the headers before sending them, and only
      // the send validates them (e.g. a repeated single-value field), so drop
      // them or `end()` throws the same error again, just as fatally.
      for (const name of nodeRes.getHeaderNames()) {
        nodeRes.removeHeader(name);
      }
    }
    nodeRes.end();
  }
}

function _sendNodeResponse(
  nodeRes: NodeServerResponse,
  webRes: Response | NodeResponse,
  detached: boolean,
): Promise<void> | void {
  if (nodeRes.writableEnded) {
    return handleAlreadyEndedResponse(nodeRes, webRes, detached);
  }

  if (!webRes) {
    nodeRes.statusCode = 500;
    return endNodeResponse(nodeRes, detached);
  }

  // Fast path for NodeResponse
  if ((webRes as NodeResponse)._toNodeResponse) {
    const res = (webRes as NodeResponse)._toNodeResponse();
    if (res.body) {
      if (res.body instanceof ReadableStream) {
        writeHead(nodeRes, res.status, res.statusText, res.headers);
        return streamBody(res.body, nodeRes);
      } else if (typeof (res.body as NodeReadable)?.pipe === "function") {
        // Defer writeHead so pipeBody can detect early stream errors
        return pipeBody(res.body as NodeReadable, nodeRes, res.status, res.statusText, res.headers);
      }
      writeHead(nodeRes, res.status, res.statusText, res.headers);
      // Buffered body (string / Uint8Array / Buffer)
      return endNodeResponse(nodeRes, detached, res.body as string | Uint8Array);
    }
    writeHead(nodeRes, res.status, res.statusText, res.headers);
    return endNodeResponse(nodeRes, detached);
  }

  const decoded = isFetchDecoded(webRes);
  const rawHeaders: string[] = [];
  for (const [key, value] of webRes.headers) {
    if (decoded && (key === "content-encoding" || key === "content-length")) {
      continue;
    }
    rawHeaders.push(key, value);
  }
  writeHead(nodeRes, webRes.status, webRes.statusText, rawHeaders);

  return webRes.body ? streamBody(webRes.body, nodeRes) : endNodeResponse(nodeRes, detached);
}

/**
 * Whether `webRes` is a `fetch()` response whose body `fetch()` decoded.
 *
 * `fetch()` decodes a compressed body but keeps the upstream's
 * `content-encoding` and `content-length`, so forwarding them would label the
 * decoded bytes as compressed and frame them with the compressed length. Only
 * `fetch()` (and its clones) sets `url`. A HEAD or null-body response has no
 * body, so its headers still describe the upstream's and stay.
 *
 * Mirrors undici: it decodes only when it supports every coding, and passes the
 * body through untouched otherwise (e.g. `compress`), headers and all.
 */
function isFetchDecoded(webRes: Response): boolean {
  if (!webRes.url || !webRes.body) {
    return false;
  }
  const contentEncoding = webRes.headers.get("content-encoding");
  if (!contentEncoding) {
    return false;
  }
  for (const coding of contentEncoding.toLowerCase().split(",")) {
    switch (coding.trim()) {
      case "gzip":
      case "x-gzip":
      case "deflate":
      case "br":
        break;
      case "zstd":
        if (fetchDecodesZstd()) {
          break;
        }
        return false;
      default:
        return false;
    }
  }
  return true;
}

let _fetchDecodesZstd: boolean | undefined;

// undici decodes zstd from v7.11 (Node 24.4). Unknown (e.g. Bun or Deno
// node-compat): assume it does not, as before.
function fetchDecodesZstd(): boolean {
  if (_fetchDecodesZstd === undefined) {
    const [major, minor] = (globalThis.process?.versions?.undici || "0.0").split(".").map(Number);
    _fetchDecodesZstd = major > 7 || (major === 7 && minor >= 11);
  }
  return _fetchDecodesZstd;
}

// The handler already ended the response, so there is nothing left to write.
// Dispose of any unsent body, and for the non-detached path wait for the
// response to finish flushing so the returned promise keeps its contract.
function handleAlreadyEndedResponse(
  nodeRes: NodeServerResponse,
  webRes: Response | NodeResponse | undefined,
  detached: boolean,
): Promise<void> | void {
  disposeBody(
    (webRes as NodeResponse | undefined)?._toNodeResponse
      ? (webRes as NodeResponse)._toNodeResponse().body
      : (webRes as Response | undefined)?.body,
  );
  if (detached || nodeRes.writableFinished || nodeRes.destroyed) {
    return;
  }
  return new Promise<void>((resolve) => {
    nodeRes.once("finish", resolve);
    nodeRes.once("close", resolve);
  });
}

function writeHead(
  nodeRes: NodeServerResponse,
  status: number,
  statusText: string,
  // Node.js writeHead accepts a raw array of [key, value, key, value] or [[key, value], [key, value]]
  // https://github.com/nodejs/node/blob/v22.14.0/lib/_http_server.js#L376
  // https://github.com/nodejs/node/blob/v24.10.0/lib/_http_outgoing.js#L417
  // But it has an inconsistency in slow-path that does not unflattens!!
  // https://github.com/h3js/srvx/pull/40
  // We always pass the (safe) flat form, pre-built to avoid a per-response flatten.
  rawHeaders: string[],
): void {
  if (!nodeRes.headersSent) {
    if (nodeRes.req?.httpVersion === "2.0") {
      // @ts-expect-error
      nodeRes.writeHead(status, stripH2ConnectionHeaders(rawHeaders));
    } else {
      // @ts-expect-error
      nodeRes.writeHead(status, safeStatusText(statusText), rawHeaders);
    }
  }
}

/**
 * Drops the HTTP/1 connection-specific headers HTTP/2 forbids (RFC 9113
 * §8.2.2), as an intermediary must, e.g. `transfer-encoding` or `keep-alive`
 * forwarded from an upstream response. Node throws
 * `ERR_HTTP2_INVALID_CONNECTION_HEADERS` for them once the headers are sent,
 * which fails the response. `te` goes too: its `trailers` exception (which
 * Node allows everywhere) only applies to requests. Returns the same array
 * when there is none.
 *
 * Names are already lowercase: `FastResponse` and `Headers` both normalize them.
 */
function stripH2ConnectionHeaders(rawHeaders: string[]): string[] {
  let stripped: string[] | undefined;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (isH2ConnectionHeader(rawHeaders[i])) {
      stripped ??= rawHeaders.slice(0, i);
    } else if (stripped) {
      stripped.push(rawHeaders[i], rawHeaders[i + 1]);
    }
  }
  return stripped || rawHeaders;
}

// Node's own check (`isIllegalConnectionSpecificHeader`), minus its request-only
// `te: trailers` exception.
function isH2ConnectionHeader(name: string): boolean {
  switch (name) {
    case "connection":
    case "keep-alive":
    case "proxy-connection":
    case "transfer-encoding":
    case "upgrade":
    case "http2-settings":
    case "te":
      return true;
    default:
      return false;
  }
}

// Anything outside the chars Node accepts in a reason phrase (RFC 9110
// `reason-phrase`, plus the deprecated `obs-text` range Node still allows).
const INVALID_REASON_PHRASE_RE = /[^\t\u0020-\u007E\u0080-\u00FF]/g;

/**
 * Strips characters that are invalid in a status line reason phrase.
 *
 * `FastResponse` validates `statusText` at construction, but a phrase can still
 * arrive unchecked (e.g. `statusMessage` set by Node middleware, read live by
 * `callNodeHandler`, or an init object mutated after construction), so a CR/LF
 * can reach the wire here.
 * Node throws `ERR_INVALID_CHAR` for it -- fatally before #290 -- and runtimes
 * that don't validate would emit a split response instead. Sanitize at the write
 * boundary so neither is possible. Untouched for the common empty phrase.
 */
function safeStatusText(statusText: string): string {
  // A non-string phrase is left alone: `writeHead` ignores it and fills in the
  // default phrase for the status code.
  return typeof statusText === "string" && statusText
    ? statusText.replace(INVALID_REASON_PHRASE_RE, "")
    : statusText;
}

// A buffered `body` goes through `end(body)` rather than `write(body); end()`:
// a separate `write()` corks the socket until the next tick and costs an extra
// internal write, while `end(body)` flushes headers and body in one go (Node
// >= 22 also attaches the finish callback to that final write).
function endNodeResponse(
  nodeRes: NodeServerResponse,
  detached?: boolean,
  body?: string | Uint8Array,
): Promise<void> | void {
  // Cast: the HTTP/1 and HTTP/2 `end()` overloads don't unify, but both take
  // `(chunk?, cb?)`.
  const res = nodeRes as NodeHttp.ServerResponse;
  if (detached) {
    res.end(body);
    return;
  }
  return new Promise<void>((resolve) => {
    // `end()`'s callback never fires once the client is gone (HTTP/1.1 socket
    // closed before or while sending, HTTP/2 stream reset mid-body), so also
    // settle on `close` -- or right away if the response is already destroyed
    // and `close` may have been emitted.
    if (nodeRes.destroyed) {
      res.end(body);
      return resolve();
    }
    // `on` (not `once`): skips the once-wrapper allocation on this per-response
    // path; `close` fires at most once and a second `resolve()` is a no-op.
    nodeRes.on("close", resolve);
    res.end(body, resolve);
  });
}

function pipeBody(
  stream: NodeReadable,
  nodeRes: NodeServerResponse,
  status: number,
  statusText: string,
  headers: string[],
): Promise<void> | void {
  if (nodeRes.destroyed) {
    stream.destroy?.();
    return;
  }

  // HEAD responses must carry no body. Node's write() is a no-op that always
  // returns true for HEAD, so pipe() never sees backpressure and drains an
  // unbounded body (e.g. an SSE stream) as fast as it is produced, starving the
  // event loop. Discard the source up front instead, mirroring streamBody.
  // Headers are still deferred here, so write them before ending.
  if ((nodeRes as NodeHttp.ServerResponse).req?.method === "HEAD") {
    disposeBody(stream);
    writeHead(nodeRes, status, statusText, headers);
    return endNodeResponse(nodeRes);
  }

  // Duck-typed pipe objects (e.g. React's PipeableStream) only have .pipe()
  // and can't be observed for errors or destroyed, so use the raw path.
  if (typeof stream.on !== "function" || typeof stream.destroy !== "function") {
    writeHead(nodeRes, status, statusText, headers);
    stream.pipe(nodeRes as unknown as NodeJS.WritableStream);
    return new Promise<void>((resolve) => nodeRes.on("close", resolve));
  }

  // Wait for the first event (readable, end or error) before writing headers so that
  // if the stream errors before producing any data we can respond with 500
  // instead of committing to the original status code.

  // Stream already ended: no further events would fire. An error after the end
  // still answers 500 below.
  if (stream.readableEnded && !stream.errored) {
    writeHead(nodeRes, status, statusText, headers);
    return endNodeResponse(nodeRes);
  }

  // Stream already destroyed/errored — neither 'readable' nor 'error' would fire.
  if (stream.destroyed) {
    writeHead(nodeRes, 500, "Internal Server Error", []);
    return endNodeResponse(nodeRes);
  }

  return new Promise<void>((resolve) => {
    // All outcomes are terminal: whichever fires first detaches the others.
    function cleanup() {
      stream.off("error", onEarlyError);
      stream.off("readable", onReadable);
      stream.off("end", onEnd);
      nodeRes.off("close", onResClose);
    }
    function onEarlyError() {
      cleanup();
      stream.destroy();
      writeHead(nodeRes, 500, "Internal Server Error", []);
      (endNodeResponse(nodeRes) as Promise<void>).then(resolve);
    }
    function onReadable() {
      cleanup();
      if (nodeRes.destroyed) {
        stream.destroy();
        return resolve();
      }
      writeHead(nodeRes, status, statusText, headers);
      stream.on("error", onPipeDone);
      stream.on("close", onSourceClose);
      nodeRes.on("error", onPipeDone);
      nodeRes.on("finish", onPipeDone);
      nodeRes.on("close", onPipeDone);
      stream.pipe(nodeRes as NodeHttp.ServerResponse);
    }
    let pipeDone = false;
    // `pipe()` neither forwards source errors to the response nor destroys the
    // source when the response closes early.
    function onPipeDone(error?: Error) {
      if (pipeDone) {
        return;
      }
      pipeDone = true;
      nodeRes.off("error", onPipeDone);
      nodeRes.off("finish", onPipeDone);
      nodeRes.off("close", onPipeDone);
      stream.unpipe(nodeRes as NodeHttp.ServerResponse);
      if (error) {
        nodeRes.destroy(error);
      }
      if (!stream.readableEnded) {
        stream.destroy();
      }
      resolve();
    }
    // The source listeners stay until the source closes, so an error from its
    // teardown is still handled after the response is done. A response that
    // `pipe()` already ended is still flushing, not cut short: streams without
    // `readableEnded` (readable-stream@3) can close before it emits `finish`.
    function onSourceClose() {
      stream.off("error", onPipeDone);
      stream.off("close", onSourceClose);
      if (!pipeDone && !stream.readableEnded && !nodeRes.writableEnded) {
        // With an error: HTTP/2 would otherwise end the stream cleanly
        // (NO_ERROR), passing the truncated body off as complete.
        onPipeDone(new Error("Premature close"));
      }
    }
    // An ended stream with nothing buffered emits 'end' without 'readable'.
    function onEnd() {
      cleanup();
      if (nodeRes.destroyed) {
        return resolve();
      }
      writeHead(nodeRes, status, statusText, headers);
      (endNodeResponse(nodeRes) as Promise<void>).then(resolve);
    }
    // The client can vanish before the stream produces its first byte. Nothing
    // else observes that here (`pipe()` has not started yet), so the source
    // — and whatever fd/socket backs it — would stay open forever.
    function onResClose() {
      cleanup();
      stream.destroy();
      resolve();
    }
    stream.once("error", onEarlyError);
    stream.once("readable", onReadable);
    stream.once("end", onEnd);
    nodeRes.once("close", onResClose);
  });
}

export function streamBody(
  stream: ReadableStream,
  nodeRes: NodeServerResponse,
): Promise<void> | void {
  // stream is already destroyed
  if (nodeRes.destroyed) {
    stream.cancel().catch(() => {});
    return;
  }

  // HEAD responses must carry no body. Cancel the stream immediately instead of
  // pumping it to completion — an unbounded body (e.g. an SSE stream) would
  // otherwise pump forever. Headers are already written by the caller; just end
  // the response. Matches Deno/Bun, which discard the body for HEAD.
  if ((nodeRes as NodeHttp.ServerResponse).req?.method === "HEAD") {
    stream.cancel().catch(() => {});
    return endNodeResponse(nodeRes);
  }

  const reader = stream.getReader();

  // Cancel the stream and destroy the response
  function streamCancel(error?: Error) {
    reader.cancel(error).catch(() => {});
    if (error) {
      nodeRes.destroy(error);
    }
  }

  function streamHandle({
    done,
    value,
  }: ReadableStreamReadResult<Uint8Array>): void | Promise<void> {
    try {
      if (done) {
        // End the response
        nodeRes.end();
      } else if ((nodeRes as NodeHttp.ServerResponse).write(value)) {
        // Continue reading recursively
        reader.read().then(streamHandle, streamCancel);
      } else {
        // Wait for the drain event to continue reading
        nodeRes.once("drain", () => reader.read().then(streamHandle, streamCancel));
      }
    } catch (error) {
      streamCancel(error instanceof Error ? error : undefined);
    }
  }

  // Listen for close and error events to cancel the stream
  nodeRes.on("close", streamCancel);
  nodeRes.on("error", streamCancel);
  reader.read().then(streamHandle, streamCancel);

  // Return a promise that resolves when the stream is closed
  return reader.closed.catch(streamCancel).finally(() => {
    // cleanup listeners
    nodeRes.off("close", streamCancel);
    nodeRes.off("error", streamCancel);
  });
}
