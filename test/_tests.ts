import { describe, expect, test } from "vitest";
import http from "node:http";
import http2 from "node:http2";
import net from "node:net";
import zlib from "node:zlib";

export function addTests(opts: {
  url: (path: string) => string;
  runtime: string;
  fetch?: typeof globalThis.fetch;
  http2?: boolean;
  fastResponse?: boolean;
  ca?: string;
}): void {
  const { url, fetch: _fetch = globalThis.fetch } = opts;

  // srvx's Node adapter driven by Bun's `node:http` compat layer (test/node.test.ts
  // run under Bun). Distinct from `"bun"`, which is srvx's native Bun adapter.
  // Bun's `node:http` server never surfaces a client disconnect as a request
  // abort, so every abort-dependent expectation below is a runtime gap there.
  const isBunNodeCompat = opts.runtime === "bun-node-compat";

  // srvx's Node adapter (`serve()` from `srvx/node`), under Node or a runtime's
  // `node:http` compat layer. It sees the raw request-target, so it applies the
  // request-target checks in `hasAmbiguousPath`; the native Bun/Deno adapters get
  // a URL their runtime already parsed.
  const isNodeAdapter = opts.runtime === "node" || opts.runtime.endsWith("-node-compat");

  let fetchCount = 0;
  const fetch = (...args: Parameters<typeof _fetch>) => {
    fetchCount++;
    return _fetch(...args);
  };

  test("GET works", async () => {
    const response = await fetch(url("/"));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
  });

  test("request instanceof Request", async () => {
    const response = await fetch(url("/req-instanceof"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      instanceofRequest: "yes",
      instanceofExtended: "no",
    });
  });

  test("request.waitUntil works through a Proxy returning bound methods", async () => {
    const response = await fetch(url("/wait-until-proxy"));
    expect(await response.text()).toBe("ok");
    expect(response.status).toBe(200);
  });

  test("extended request instanceof Request", async () => {
    const response = await fetch(url("/extended-req-instanceof"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      instanceofRequest: "yes",
      instanceofExtended: "yes",
    });
  });

  test("request.headers instanceof Headers", async () => {
    const response = await fetch(url("/req-headers-instanceof"));
    expect(response.status).toBe(200);
    expect(await response.text()).toMatch("yes");
  });

  describe("clone request", () => {
    for (const pathname of ["/req-clone", "/req-new-req"]) {
      test(pathname, async () => {
        const response = await fetch(url(pathname), {
          method: "DELETE",
          headers: { "x-test": "123" },
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          pathname,
          method: "DELETE",
          headers: { "x-test": "123" },
        });
      });
    }
  });

  test("headers", async () => {
    const response = await fetch(url("/headers"), {
      headers: { foo: "bar", bar: "baz" },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      foo: "bar",
      bar: "baz",
      unsetHeader: null,
    });

    expect(response.headers.has("content-type")).toBe(true);
    expect(response.headers.get("content-type")).toMatch(/^application\/json/);

    expect(response.headers.get("x-req-foo")).toBe("bar");
    expect(response.headers.get("x-req-bar")).toBe("baz");
  });

  test("response headers mutated", async () => {
    const response = await fetch(url("/headers/response/mutation"));
    expect(response.status).toBe(200);
    expect(response.headers.get("x-ignored")).toBeNull();

    expect(response.headers.get("x-test-header-1")).toBe("1");
    expect(response.headers.get("x-test-header-2")).toBe("2");
  });

  test("POST works (binary body)", async () => {
    const response = await fetch(url("/body/binary"), {
      method: "POST",
      body: new Uint8Array([1, 2, 3]),
    });
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  });

  test("POST works (text body)", async () => {
    const response = await fetch(url("/body/text"), {
      method: "POST",
      body: "hello world",
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("hello world");
  });

  test("ip", async () => {
    const response = await fetch(url("/ip"));
    expect(response.status).toBe(200);
    expect(await response.text()).toMatch(/ip: ::1|ip: 127.0.0.1/);
  });

  test("runtime agnostic error handler", async () => {
    const response = await fetch(url("/error"));
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("error: test error");
  });

  test.skipIf(isBunNodeCompat)("abort request", async () => {
    const controller = new AbortController();
    const response = await fetch(url("/abort"), {
      signal: controller.signal,
    });
    controller.abort();
    expect(response.status).toBe(200);
    await expect(response.text()).rejects.toThrow("aborted");

    // The Node adapter (Node, Deno node-compat) records the abort asynchronously
    // after the client side has already rejected, so poll for it briefly.
    const findAbort = async () => {
      const aborts = await fetch(url("/abort-log")).then((res) => res.json());
      return aborts.find((a: any) => a.request === "GET /abort");
    };
    let abort = await findAbort();
    for (let i = 0; !abort && isNodeAdapter && i < 20; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      abort = await findAbort();
    }
    expect(abort).toBeDefined();
    expect(abort.reason).toMatch(/AbortError:|aborted/);
  });

  test("total aborts", async () => {
    let expectedAbortCount = 1;
    if (opts.runtime === "deno") {
      expectedAbortCount = fetchCount; // TODO: why?
    }

    const res = await fetch(url("/abort-log"));
    expect(res.status).toBe(200);
    const aborts = await res.json();
    // console.log(aborts.map((a: any) => `${a.request}`).join("\n"));

    // Deno Node.js compat behaves differently!!!, and Bun's never logs an abort
    // at all (see `isBunNodeCompat`).
    if (opts.runtime !== "deno-node-compat" && !isBunNodeCompat) {
      expect(aborts.length).toBe(expectedAbortCount);
    }
  });

  test.skipIf(isBunNodeCompat)("cancel reading body", async () => {
    const res = await fetch(url("/body-cancel"), {
      method: "POST",
      // @ts-expect-error
      duplex: "half",
      body: new ReadableStream({
        async pull(controller) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          controller.enqueue(new TextEncoder().encode("hello"));
        },
      }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      abortedAfterCancel: false,
      abortedAfterTimeout: false,
    });
  });

  test("response stream error", async () => {
    const res = await fetch(url("/response/stream-error"));
    expect(res.status).toBe(200);
    const reader = res.body?.getReader();
    const chunks: Uint8Array[] = [];
    while (true) {
      const { done, value } = await reader!.read().catch(() => ({ done: true, value: undefined }));
      if (value) {
        chunks.push(value);
      }
      if (done) break;
    }
    const body = Buffer.concat(chunks).toString("utf8").trim();
    if ("Bun" in globalThis && !isBunNodeCompat) {
      // It seems a Bun bug (from fetch client-side not server-side!) -- hence the
      // check on the runtime executing the fetch rather than on the adapter under
      // test. It does not reproduce against a `node:http` server, which is what the
      // Node adapter serves over under Bun node-compat.
      expect(body).toBe("chunk1\nchunk2\n\r\nchunk1\nchunk2");
    } else {
      expect(body).toBe("chunk1\nchunk2");
    }
  });

  describe("plugin", () => {
    test("intercept before handler", async () => {
      const response = await fetch(url("/"), {
        headers: { "X-plugin-req": "1" },
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("response from req plugin");
    });

    test("intercept response headers", async () => {
      const response = await fetch(url("/"), {
        headers: { "X-plugin-res": "1" },
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("ok");

      expect(response.headers.get("x-plugin-header")).toBe("1");
    });
  });

  describe("response types", () => {
    test("ReadableStream", async () => {
      const res = await fetch(url("/response/ReadableStream"));
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("chunk0\nchunk1\nchunk2\n");
    });

    test("NodeReadable", async () => {
      const res = await fetch(url("/response/NodeReadable"));
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("chunk0\nchunk1\nchunk2\n");
    });

    test("ArrayBuffer", async () => {
      const res = await fetch(url("/response/ArrayBuffer"));
      expect(res.status).toBe(200);
      expect(await res.text()).toEqual("hello!");
    });

    test("Uint8Array", async () => {
      const res = await fetch(url("/response/Uint8Array"));
      expect(res.status).toBe(200);
      expect(await res.text()).toEqual("hello!");
    });

    // Regression: a handler/middleware can return srvx's node-adapter
    // `NodeResponse` (e.g. when the response is built with the `node` export
    // condition while the host serves via the bun/deno adapter, as in Nitro
    // under `bun --bun`). Bun.serve/Deno.serve reject a non-native Response, so
    // the bun/deno adapters must normalize it. See toNativeResponse().
    describe("NodeResponse (node-adapter FastResponse)", () => {
      test("from handler", async () => {
        const res = await fetch(url("/response/NodeResponse"));
        expect(res.status).toBe(200);
        expect(res.headers.get("x-node-response")).toBe("1");
        expect(await res.text()).toBe("node-response-ok");
      });

      test("from handler (streaming body)", async () => {
        const res = await fetch(url("/response/NodeResponse/stream"));
        expect(res.status).toBe(200);
        expect(await res.text()).toBe("chunk0\nchunk1\nchunk2\n");
      });

      test("from static json()", async () => {
        const res = await fetch(url("/response/NodeResponse/json"));
        expect(res.status).toBe(201);
        expect(res.headers.get("content-type")).toBe("application/json");
        expect(res.headers.get("x-node-response")).toBe("1");
        expect(await res.json()).toEqual({ hello: "world" });
      });

      test("from middleware", async () => {
        const res = await fetch(url("/"), {
          headers: { "X-node-response-mw": "1" },
        });
        expect(res.status).toBe(200);
        expect(await res.text()).toBe("node-response from middleware");
      });
    });
  });

  // `fetch()` decodes a compressed body but keeps the upstream's
  // `content-encoding` and `content-length`; forwarded as-is, they would label
  // the decoded bytes as compressed. Not over HTTP/2 (TLS): the handler fetches
  // from its own server, which would not trust the test certificate.
  describe.skipIf(opts.http2)("forwarded fetch() response", () => {
    const decoders: Record<string, (buf: Buffer) => Buffer> = {
      gzip: zlib.gunzipSync,
      deflate: zlib.inflateSync,
      br: zlib.brotliDecompressSync,
    };
    const cases = ["gzip", "br", "deflate", "gzip,br"].flatMap((coding) => [
      { coding, query: "", name: coding },
      { coding, query: "&decompress=false", name: `${coding} (decompress: false)` },
    ]);
    // On Bun, srvx keeps content-encoding: a body `fetch(url, { decompress: false })`
    // left encoded looks the same as a decoded one, and that option is how Bun
    // proxies a compressed body. So only `decompress: false` works there.
    const isBunRuntime = opts.runtime === "bun" || opts.runtime === "bun-node-compat";
    for (const { coding, query, name } of cases) {
      test.skipIf(isBunRuntime && !query)(`received ${name} body matches its headers`, async () => {
        // A raw client: no decompression, so it sees exactly what was sent.
        const res = await new Promise<http.IncomingMessage & { body: Buffer }>(
          (resolve, reject) => {
            http
              .get(url(`/fetch-encoded?coding=${coding}${query}`), { agent: false }, (res) => {
                const chunks: Buffer[] = [];
                res.on("data", (chunk) => chunks.push(chunk));
                res.on("end", () => resolve(Object.assign(res, { body: Buffer.concat(chunks) })));
                res.on("error", reject);
              })
              .on("error", reject);
          },
        );
        expect(res.statusCode).toBe(200);
        if (res.headers["content-length"] !== undefined) {
          expect(res.headers["content-length"]).toBe(String(res.body.length));
        }
        const received = res.headers["content-encoding"]?.split(",").map((c) => c.trim()) || [];
        const decoded = received.reduceRight((acc, c) => decoders[c]!(acc), res.body);
        expect(decoded.toString()).toBe("hello ".repeat(1000));
      });
    }
  });

  describe("response cloning", () => {
    test("clone simple response", async () => {
      const response = await fetch(url("/clone-response"));
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("cloned");
    });

    test("clone with headers", async () => {
      const response = await fetch(url("/clone-response"), {
        headers: {
          "x-clone-with-headers": "true",
        },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("x-clone-with-headers")).toBe("true");
      expect(await response.text()).toBe("cloned");
    });

    // Regression test: clone() should not break responses with Node.js-specific bodies
    // See: https://github.com/unjs/h3/issues/1278
    // This test only works with FastResponse (NodeResponse) since native Response
    // cannot handle Node.js pipe-style bodies.
    // Skipped on Deno node-compat: on Deno 2.9.x the client fetch fails with
    // "connection closed before message completed" (passes on 2.7.12 and Node).
    // Re-enable once Deno fixes it.
    test.skipIf(!opts.fastResponse || opts.runtime === "deno-node-compat")(
      "clone response with Node.js pipe-style body",
      async () => {
        const response = await fetch(url("/clone-node-stream"));
        expect(response.status).toBe(200);
        const text = await response.text();
        expect(text).toBe("streamed-content");
      },
    );
  });

  // Skipped on Bun: `util.inspect(new Headers())` prints `Headers {}` without
  // enumerating entries, while Node and Deno list them. Nothing for srvx to fix --
  // it does not implement a custom inspect. This applies to the Node adapter under
  // Bun node-compat too; the exemption previously claimed otherwise, which went
  // unnoticed while the Bun scripts were silently running on Node.
  // Re-enable if Bun fixes util.inspect.
  test.skipIf(opts.runtime === "bun" || isBunNodeCompat)("inspect objects", async () => {
    const response = await fetch(url("/node-inspect"), {
      headers: { "x-foo": "1" },
    });
    expect(response.status).toBe(200);
    const data = await response.text();
    expect(data.includes("x-foo")).toBe(true);
  });

  test("normalize traversal in request path", async () => {
    const _url = new URL(url("/"));

    let body: string;
    let statusCode: number | undefined;

    if (opts.http2) {
      const client = http2.connect(_url.origin, { ca: opts.ca });
      try {
        const req = client.request({ ":path": "/foo/../bar/baz", ":authority": "localhost" });
        const res = await new Promise<{ headers: http2.IncomingHttpHeaders; body: string }>(
          (resolve, reject) => {
            let headers: http2.IncomingHttpHeaders;
            const chunks: Uint8Array[] = [];
            req.on("response", (h) => {
              headers = h;
            });
            req.on("data", (chunk: Uint8Array) => chunks.push(chunk));
            req.on("end", () =>
              resolve({ headers: headers!, body: Buffer.concat(chunks).toString("utf8") }),
            );
            req.on("error", reject);
          },
        );
        statusCode = res.headers[":status"] as number | undefined;
        body = res.body;
      } finally {
        client.close();
      }
    } else {
      // A raw request line: an HTTP client may resolve the dot segments itself
      // before sending (Deno 2.7's `node:http` client does), and then the
      // server would never see them.
      const raw = await new Promise<string>((resolve, reject) => {
        const socket = net.connect(Number(_url.port), _url.hostname.replace(/^\[|\]$/g, ""));
        socket.on("connect", () =>
          socket.write(
            "GET /foo/../bar/baz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
          ),
        );
        let data = "";
        socket.on("data", (chunk) => (data += chunk.toString("latin1")));
        socket.on("end", () => resolve(data));
        socket.on("error", reject);
      });
      const headEnd = raw.indexOf("\r\n\r\n");
      const head = raw.slice(0, headEnd);
      statusCode = Number(head.split(" ")[1]);
      body = raw.slice(headEnd + 4);
      if (/^transfer-encoding:\s*chunked/im.test(head)) {
        let decoded = "";
        for (let i = 0; ;) {
          const lineEnd = body.indexOf("\r\n", i);
          const size = Number.parseInt(body.slice(i, lineEnd), 16);
          if (!size) break;
          decoded += body.slice(lineEnd + 2, lineEnd + 2 + size);
          i = lineEnd + 2 + size + 2;
        }
        body = decoded;
      }
    }

    // The Node adapter refuses dot segments (see `hasAmbiguousPath`); native
    // Bun/Deno resolve them before the handler runs.
    if (isNodeAdapter) {
      expect(statusCode).toBe(400);
      return;
    }
    expect(statusCode).toBe(200);
    const data = JSON.parse(body);
    expect(data.pathname).toBe("/bar/baz");
  });

  // HTTP/2 forbids an absolute-form `:path` outright (nghttp2 answers
  // PROTOCOL_ERROR before the handler runs), so absolute-form is an HTTP/1-only
  // concern. On HTTP/1 it is a MUST-accept (RFC 9112 §3.2.2); the security
  // normalization of its scheme/authority/userinfo is covered by
  // test/url.test.ts, test/node-host-header.test.ts and test/node.test.ts.
  // (closes https://github.com/h3js/srvx/issues/236)
  test.runIf(opts.http2)("absolute URI in :path is rejected by HTTP/2", async () => {
    const _url = new URL(url("/"));
    const client = http2.connect(_url.origin, { ca: opts.ca });
    try {
      for (const path of ["https://evil.example.com/x", "http://evil.example.com/x"]) {
        const req = client.request({ ":path": path, ":authority": "localhost" });
        const error = await new Promise<Error | undefined>((resolve) => {
          req.on("response", () => resolve(undefined));
          req.on("error", resolve);
          req.on("end", () => resolve(undefined));
        });
        expect(error, path).toBeInstanceOf(Error);
        expect((error as any).code, path).toBe("ERR_HTTP2_STREAM_ERROR");
      }
    } finally {
      client.close();
    }
  });

  // Raw `\` or a dot segment in `:path`: see `hasAmbiguousPath` (HTTP/1 cases in
  // test/url.test.ts).
  test.runIf(opts.http2)("ambiguous :path is rejected with 400", async () => {
    const _url = new URL(url("/"));
    const client = http2.connect(_url.origin, { ca: opts.ca });
    try {
      for (const [path, status] of [
        [String.raw`/public\..\admin/secret`, 400],
        ["/public/../admin/secret", 400],
        ["/public/%2e%2e/admin/secret", 400],
        ["/public/.%2E/admin/secret", 400],
        ["/public/%2E/admin", 400],
        ["/a/..", 400],
        ["/a/.", 400],
        ["/..", 400],
        ["/.", 400],
        ["//x@y/a#", 400],
        ["/a\u00A0", 400],
        // Reach the app (unknown route): encoded `%5C`, dots inside a segment.
        ["/a%5Cb", 404],
        ["/.well-known/x", 404],
        ["/a/...", 404],
        ["/a/..b", 404],
        ["/a.b/c", 404],
        // `\` and dot segments in the query are left alone.
        [String.raw`/?q=\a`, 200],
        ["/?q=/../x", 200],
      ] as const) {
        const req = client.request({ ":path": path, ":authority": "localhost" });
        const headers = await new Promise<http2.IncomingHttpHeaders>((resolve, reject) => {
          req.on("response", resolve);
          req.on("error", reject);
        });
        req.resume();
        expect(headers[":status"], path).toBe(status);
      }
    } finally {
      client.close();
    }
  });

  test.skipIf(opts.http2)("absolute path in request line", async () => {
    const _url = new URL(url("/"));

    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const req = http.request({
        method: "GET",
        path: _url.href,
        hostname: "localhost",
        port: _url.port,
        headers: { Host: "example.com" },
      });
      req.end();
      req.on("response", resolve);
      req.on("error", reject);
    });
    const body = await new Promise<string>((resolve, reject) => {
      const chunks: Uint8Array[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      res.on("error", reject);
    });
    expect(res.statusCode).toBe(200);
    expect(body).toBe("ok");
  });
}
