import type { ServerRequest } from "../../../types.ts";
import { IncomingMessage } from "node:http";
import { WebRequestSocket } from "./socket.ts";
import { FastURL } from "../../../_url.ts";

export class WebIncomingMessage extends IncomingMessage {
  #socket: WebRequestSocket;

  constructor(req: ServerRequest, socket: WebRequestSocket) {
    super(socket);

    this.#socket = socket;

    // `IncomingMessage` only exposes `signal` from Node 24, so on the earlier
    // versions srvx supports (engines: `>=20.16.0`) a converted node handler had
    // no way to observe a client disconnect and kept running after the client was
    // gone. On Node 24 the inherited signal is tied to the socket rather than to
    // the request, so it is not the one a handler should see either. Define the
    // request's own signal here so a handler behaves the same way on every
    // version.
    if (req.signal) {
      Object.defineProperty(this, "signal", {
        configurable: true,
        value: req.signal,
      });
    }

    this.method = req.method;
    const url = (req._url ??= new FastURL(req.url));
    this.url = url.pathname + url.search;

    // Node's HTTP parser normally fills these in. On this synthetic message they
    // stay at their defaults (`httpVersion === null`, empty `rawHeaders`) unless
    // populated, which breaks consumers that read them — e.g. morgan's
    // `:http-version` token and keep-alive negotiation. The web fetch bridge has
    // no wire protocol version, so report HTTP/1.1 (the semantics fetch models).
    this.httpVersionMajor = 1;
    this.httpVersionMinor = 1;
    this.httpVersion = "1.1";

    // `rawHeaders` is the flat `[name, value, name, value, …]` list Node exposes.
    // Web `Headers` lower-cases names and has no wire order, so this is a
    // best-effort reconstruction; `set-cookie` is expanded to one entry each.
    //
    // The map is built locally and assigned once rather than mutated in place:
    // Node materializes `headers` lazily from `rawHeaders` behind a prototype
    // accessor, while Bun's `IncomingMessage` leaves it `undefined` until
    // something assigns it, so there is no object to mutate there at all.
    const headers: Record<string, string | string[]> = {};
    const rawHeaders = this.rawHeaders;
    for (const [key, value] of req.headers.entries()) {
      const lowerKey = key.toLowerCase();
      if (lowerKey === "set-cookie") {
        continue;
      }
      headers[lowerKey] = value;
      rawHeaders.push(key, value);
    }
    const setCookie = req.headers.getSetCookie?.() ?? [];
    if (setCookie.length > 0) {
      // Node keeps `set-cookie` as an array on `headers` and one raw entry each.
      headers["set-cookie"] = setCookie;
      for (const cookie of setCookie) {
        rawHeaders.push("set-cookie", cookie);
      }
    }
    if (
      req.method !== "GET" &&
      req.method !== "HEAD" &&
      !headers["content-length"] &&
      !headers["transfer-encoding"]
    ) {
      headers["transfer-encoding"] = "chunked";
    }
    this.headers = headers;

    const onData = (chunk: any) => {
      // Honor backpressure: if the readable buffer is full, pause the source
      // socket so the entire upload isn't buffered in memory. `_read()` resumes
      // it once the consumer drains.
      if (!this.push(chunk)) {
        socket.pause();
      }
    };
    socket.on("data", onData);
    socket.once("end", () => {
      // Signal EOF via `push(null)` rather than a manual `emit("end")`. Emitting
      // "end" directly races consumers that attach body listeners after an
      // `await` (e.g. async middleware in front of `express.json()`) causing a
      // permanent hang. Mark the message complete first (as Node's HTTP parser
      // does) so `req.complete` is true, then push EOF so the Readable machinery
      // emits "end" at the right time.
      this.complete = true;
      this.push(null);
      socket.off("data", onData);
    });
  }

  override _read(_size: number): void {
    // This message is fed manually from the socket "data" listener above rather
    // than by Node's HTTP parser. Resume the (possibly backpressure-paused)
    // source when the consumer asks for more data.
    this.#socket.resume();
  }

  override _destroy(_err: Error | null, cb: (error?: Error | null) => void): void {
    // The bridging socket has its own lifecycle (managed by WebServerResponse
    // and WebRequestSocket). When this readable ends, Node's default
    // `autoDestroy` would otherwise invoke `IncomingMessage._destroy`, which
    // tears the socket down and can abort the response before it finishes
    // flushing. Keep teardown a no-op here so the socket survives.
    cb();
  }
}
