import { afterEach, describe, expect, test } from "vitest";
import { normalizeIP } from "../src/_ip.ts";
import { serve as serveBun } from "../src/adapters/bun.ts";
import { serve as serveBunny } from "../src/adapters/bunny.ts";
import { serve as serveCloudflare } from "../src/adapters/cloudflare.ts";
import { serve as serveDeno } from "../src/adapters/deno.ts";
import { serve as serveNode } from "../src/adapters/node.ts";
import type { Server, ServerRequest, TrustProxyOption } from "../src/types.ts";

describe("normalizeIP", () => {
  test.each([
    ["::ffff:192.168.1.5", "192.168.1.5"],
    ["::FFFF:192.168.1.5", "192.168.1.5"],
    ["::ffff:c0a8:105", "192.168.1.5"],
    ["::FFFF:C0A8:0105", "192.168.1.5"],
    ["::ffff:0:0", "0.0.0.0"],
    ["::ffff:ffff:ffff", "255.255.255.255"],
  ])("%s -> %s", (address, expected) => {
    expect(normalizeIP(address)).toBe(expected);
  });

  test.each([
    "192.168.1.5",
    "::1",
    "::",
    "2001:db8::1",
    "fe80::1%eth0",
    "::ffff:1", // ::255.255.0.1, not mapped
    "::ffff:0:102:304", // IPv4-translated, not mapped
    "::ffff:1.2.3.4:80",
    "::ffff:unknown.host",
    "unknown",
    "",
    undefined,
    null,
  ])("leaves %s alone", (address) => {
    expect(normalizeIP(address)).toBe(address);
  });
});

describe("request.ip of an IPv4-mapped address", () => {
  const mapped = "::ffff:192.168.1.5";
  const fetch = (request: ServerRequest) => new Response(String(request.ip));
  const request = (headers?: Record<string, string>) =>
    new Request("http://localhost/", { headers }) as any;

  let server: Server | undefined;
  afterEach(async () => {
    await server?.close(true);
    server = undefined;
  });

  test.each([undefined, true, ["192.168.1.5"], [mapped]] as (TrustProxyOption | undefined)[])(
    "bun and deno (trustProxy: %j)",
    async (trustProxy) => {
      const bun = serveBun({ manual: true, trustProxy, fetch });
      const deno = serveDeno({ manual: true, trustProxy, fetch });
      const bunServer = { requestIP: () => ({ address: mapped }) } as any;
      const denoInfo = { remoteAddr: { hostname: mapped } } as any;

      for (const [headers, expected] of [
        [{}, "192.168.1.5"],
        [{ "x-forwarded-for": "::ffff:10.0.0.9" }, trustProxy ? "10.0.0.9" : "192.168.1.5"],
      ] as [Record<string, string>, string][]) {
        const bunRes = await (bun.fetch as any)(request(headers), bunServer);
        const denoRes = await (deno.fetch as any)(request(headers), denoInfo);
        expect(await bunRes.text()).toBe(expected);
        expect(await denoRes.text()).toBe(expected);
      }
    },
  );

  test("cloudflare and bunny", async () => {
    const cloudflare = serveCloudflare({ manual: true, fetch });
    const cfRes = await (cloudflare.fetch as any)(
      request({ "cf-connecting-ip": mapped }),
      {},
      { waitUntil: () => {} },
    );
    expect(await cfRes.text()).toBe("192.168.1.5");

    const bunny = serveBunny({ manual: true, fetch });
    const bunnyRes = await bunny.fetch(request({ "x-real-ip": mapped }));
    expect(await bunnyRes.text()).toBe("192.168.1.5");
  });

  test("node, on a dual-stack listener", async () => {
    server = serveNode({ port: 0, hostname: "::", trustProxy: "loopback", fetch });
    await server.ready();
    const url = `http://127.0.0.1:${new URL(server.url!).port}/`;
    const get = async (headers?: Record<string, string>) =>
      (await globalThis.fetch(url, { headers })).text();
    expect(await get()).toBe("127.0.0.1");
    expect(await get({ "x-forwarded-for": mapped })).toBe("192.168.1.5");
  });
});
