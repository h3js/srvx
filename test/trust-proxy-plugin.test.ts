/**
 * Tests for the universal `trustProxyPlugin` used by the Bun and Deno adapters.
 *
 * These runtimes expose the real transport on the native `Request`, so the
 * plugin runs as middleware that — only when the immediate peer is a trusted
 * proxy — rewrites `request.url` from `X-Forwarded-Proto` / `X-Forwarded-Host`
 * and `request.ip` from `X-Forwarded-For`. The behavior is runtime-agnostic, so
 * it is exercised here against plain `Request` objects.
 */

import { describe, expect, test } from "vitest";
import { trustProxyPlugin, isTrustedProxy } from "../src/_trust-proxy.ts";
import type { Server, ServerRequest, TrustProxyOption } from "../src/types.ts";

function makeRequest(
  url: string,
  peerIp: string | undefined,
  headers: Record<string, string>,
): ServerRequest {
  const req = new Request(url, { headers }) as ServerRequest;
  // Mimic the adapter-provided native `ip` getter (configurable so the plugin
  // may override it).
  Object.defineProperty(req, "ip", {
    value: peerIp,
    enumerable: true,
    configurable: true,
  });
  return req;
}

async function run(
  trustProxy: TrustProxyOption | undefined,
  request: ServerRequest,
): Promise<ServerRequest> {
  const middleware: any[] = [];
  const server = { options: { trustProxy, middleware } } as unknown as Server;
  trustProxyPlugin(server);
  if (middleware.length > 0) {
    await middleware[0](request, () => new Response("ok"));
  }
  return request;
}

describe("trustProxyPlugin", () => {
  test("does not register middleware when trustProxy is unset", () => {
    const middleware: any[] = [];
    trustProxyPlugin({ options: { middleware } } as unknown as Server);
    expect(middleware).toHaveLength(0);
  });

  test("does not register middleware when trustProxy is false", () => {
    const middleware: any[] = [];
    trustProxyPlugin({ options: { trustProxy: false, middleware } } as unknown as Server);
    expect(middleware).toHaveLength(0);
  });

  test("rewrites url and ip when the peer is trusted", async () => {
    const req = await run(
      true,
      makeRequest("http://origin.example/path?q=1", "10.0.0.1", {
        "x-forwarded-proto": "https",
        "x-forwarded-host": "public.example",
        "x-forwarded-for": "1.2.3.4",
      }),
    );
    const url = new URL(req.url);
    expect(url.protocol).toBe("https:");
    expect(url.host).toBe("public.example");
    expect(url.pathname).toBe("/path");
    expect(url.search).toBe("?q=1");
    expect(req.ip).toBe("1.2.3.4");
  });

  test("leaves the request untouched when the peer is not trusted", async () => {
    const req = await run(
      ["10.0.0.1"],
      makeRequest("http://origin.example/", "9.9.9.9", {
        "x-forwarded-proto": "https",
        "x-forwarded-host": "public.example",
        "x-forwarded-for": "1.2.3.4",
      }),
    );
    expect(new URL(req.url).host).toBe("origin.example");
    expect(new URL(req.url).protocol).toBe("http:");
    expect(req.ip).toBe("9.9.9.9");
  });

  test('"loopback" trusts a loopback peer', async () => {
    const req = await run(
      "loopback",
      makeRequest("http://origin.example/", "127.0.0.1", {
        "x-forwarded-host": "public.example",
      }),
    );
    expect(new URL(req.url).host).toBe("public.example");
  });

  test('"loopback" ignores a non-loopback peer', async () => {
    const req = await run(
      "loopback",
      makeRequest("http://origin.example/", "203.0.113.5", {
        "x-forwarded-host": "public.example",
      }),
    );
    expect(new URL(req.url).host).toBe("origin.example");
  });

  test("allowlist trusts a listed peer", async () => {
    const req = await run(
      ["10.0.0.1", "10.0.0.2"],
      makeRequest("http://origin.example/", "10.0.0.2", {
        "x-forwarded-for": "1.2.3.4",
      }),
    );
    expect(req.ip).toBe("1.2.3.4");
  });

  test("all hops trusted (trustProxy: true) -> leftmost X-Forwarded-For is the client", async () => {
    const req = await run(
      true,
      makeRequest("http://origin.example/", "10.0.0.1", {
        "x-forwarded-host": "outer.example, inner.example",
        "x-forwarded-for": "1.2.3.4, 10.0.0.9, 10.0.0.1",
      }),
    );
    // Every address is trusted, so the outermost (leftmost) entries are the
    // original client — matching Express `trust proxy: true`.
    expect(new URL(req.url).host).toBe("outer.example");
    expect(req.ip).toBe("1.2.3.4");
  });

  test("hop-aware: client is the rightmost address NOT in the trusted set", async () => {
    // The attacker prepends a fake entry; the trusted peer appends the attacker's
    // real address. Walking right-to-left, `1.2.3.4` is the first untrusted hop,
    // so the spoofed `9.9.9.9` is ignored (old leftmost behavior would return it).
    const req = await run(
      ["10.0.0.1"],
      makeRequest("http://origin.example/", "10.0.0.1", {
        "x-forwarded-for": "9.9.9.9, 1.2.3.4",
      }),
    );
    expect(req.ip).toBe("1.2.3.4");
    expect(req.ip).not.toBe("9.9.9.9");
  });

  test("hop-aware: skips a chain of trusted proxies to the first untrusted hop", async () => {
    const req = await run(
      ["10.0.0.1", "10.0.0.2"],
      makeRequest("http://origin.example/", "10.0.0.1", {
        // peer 10.0.0.1 (trusted) <- 10.0.0.2 (trusted) <- 1.2.3.4 (client)
        "x-forwarded-for": "1.2.3.4, 10.0.0.2",
      }),
    );
    expect(req.ip).toBe("1.2.3.4");
  });

  test("hop-aware proto/host: only the trusted peer's appended entry is honored", async () => {
    // Attacker prepends `https` / `spoofed.example`; the single trusted peer
    // appended `http` / `real.example`. With one trusted hop the rightmost (the
    // peer's) entry wins, defeating scheme and host (cache/reset-link) poisoning.
    const req = await run(
      ["10.0.0.1"],
      makeRequest("http://origin.example/", "10.0.0.1", {
        "x-forwarded-for": "9.9.9.9, 1.2.3.4",
        "x-forwarded-proto": "https, http",
        "x-forwarded-host": "spoofed.example, real.example",
      }),
    );
    const url = new URL(req.url);
    expect(url.protocol).toBe("http:");
    expect(url.host).toBe("real.example");
  });

  test("untrusted peer -> X-Forwarded-For (and proto/host) ignored entirely", async () => {
    const req = await run(
      ["10.0.0.1"],
      makeRequest("http://origin.example/", "203.0.113.7", {
        "x-forwarded-for": "1.2.3.4, 10.0.0.1",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "public.example",
      }),
    );
    // The peer itself is untrusted, so nothing forwarded is honored.
    expect(req.ip).toBe("203.0.113.7");
    expect(new URL(req.url).host).toBe("origin.example");
    expect(new URL(req.url).protocol).toBe("http:");
  });

  test("X-Forwarded-Host without a port drops the listener port", async () => {
    const req = await run(
      true,
      makeRequest("http://origin.example:34697/", "10.0.0.1", {
        "x-forwarded-host": "public.example",
      }),
    );
    expect(new URL(req.url).host).toBe("public.example");
  });

  test("X-Forwarded-Host may carry its own port", async () => {
    const req = await run(
      true,
      makeRequest("http://origin.example:34697/", "10.0.0.1", {
        "x-forwarded-host": "public.example:8443",
      }),
    );
    const url = new URL(req.url);
    expect(url.hostname).toBe("public.example");
    expect(url.port).toBe("8443");
  });

  test("a malformed X-Forwarded-Host is ignored and keeps the original host:port", async () => {
    const req = await run(
      true,
      makeRequest("http://origin.example:34697/", "10.0.0.1", {
        // Contains a space -> invalid; must not silently strip the real port.
        "x-forwarded-host": "bad host",
      }),
    );
    const url = new URL(req.url);
    expect(url.hostname).toBe("origin.example");
    expect(url.port).toBe("34697");
  });

  // These pass a plain shape check, but the URL `host` setter rejects them
  // (or applies the hostname without an out-of-range port) and the port-reset
  // would still run, mixing forwarded and real parts.
  test.each(["public.example:99999", "256.0.0.1", "foo.123", "[::::]"])(
    "an X-Forwarded-Host the URL parser rejects (%s) is ignored",
    async (forwardedHost) => {
      const req = await run(
        true,
        makeRequest("http://origin.example:34697/", "10.0.0.1", {
          "x-forwarded-host": forwardedHost,
        }),
      );
      const url = new URL(req.url);
      expect(url.hostname).toBe("origin.example");
      expect(url.port).toBe("34697");
    },
  );

  test("honors the leftmost entry of a comma-joined X-Forwarded-Proto", async () => {
    const req = await run(
      true,
      makeRequest("http://origin.example/", "10.0.0.1", {
        "x-forwarded-proto": "https, http",
      }),
    );
    expect(new URL(req.url).protocol).toBe("https:");
  });
});

describe("isTrustedProxy", () => {
  test("allowlist matches an IPv4-mapped IPv6 peer by its bare IPv4 form", () => {
    // Dual-stack Node reports an IPv4 peer as `::ffff:10.0.0.1`.
    expect(isTrustedProxy(["10.0.0.1"], "::ffff:10.0.0.1")).toBe(true);
    expect(isTrustedProxy(["10.0.0.2"], "::ffff:10.0.0.1")).toBe(false);
  });

  test("allowlist entries and peers match across IPv4 spellings", () => {
    // Adapters hand over a normalized peer, so a mapped entry must still match it.
    expect(isTrustedProxy(["::ffff:10.0.0.1"], "10.0.0.1")).toBe(true);
    expect(isTrustedProxy(["::ffff:10.0.0.1"], "::ffff:10.0.0.1")).toBe(true);
    expect(isTrustedProxy(["10.0.0.1"], "::ffff:a00:1")).toBe(true);
    expect(isTrustedProxy(["::ffff:10.0.0.2"], "10.0.0.1")).toBe(false);
    expect(isTrustedProxy("loopback", "::ffff:7f00:1")).toBe(true);
    expect(isTrustedProxy("loopback", "::ffff:a00:1")).toBe(false);
  });

  test("allowlist still matches a plain address exactly", () => {
    expect(isTrustedProxy(["10.0.0.1"], "10.0.0.1")).toBe(true);
    expect(isTrustedProxy(["10.0.0.1"], "9.9.9.9")).toBe(false);
  });

  test("false/undefined never trust; true always trusts", () => {
    expect(isTrustedProxy(false, "10.0.0.1")).toBe(false);
    expect(isTrustedProxy(undefined, "10.0.0.1")).toBe(false);
    expect(isTrustedProxy(true, undefined)).toBe(true);
  });

  test('"loopback" matches IPv4/IPv6 loopback including IPv4-mapped', () => {
    expect(isTrustedProxy("loopback", "127.0.0.1")).toBe(true);
    expect(isTrustedProxy("loopback", "::1")).toBe(true);
    expect(isTrustedProxy("loopback", "::ffff:127.0.0.1")).toBe(true);
    expect(isTrustedProxy("loopback", "203.0.113.5")).toBe(false);
  });

  test("falls back to the peer address when X-Forwarded-For is absent", async () => {
    const req = await run(
      true,
      makeRequest("http://origin.example/", "10.0.0.1", {
        "x-forwarded-proto": "https",
      }),
    );
    expect(new URL(req.url).protocol).toBe("https:");
    expect(req.ip).toBe("10.0.0.1");
  });
});
