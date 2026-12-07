import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { staticMiddleware, type StaticMiddlewareOptions } from "../src/static.ts";
import type { ServerRequest } from "../src/types.ts";

let tmp: string;
const PAYLOAD = `/* ${"cached-static-payload;".repeat(256)} */\n`;
const THIRD_PAYLOAD = `/* ${"third-static-payload;".repeat(256)} */\n`;
const UPDATED_PAYLOAD = `/* ${"updated-static-payload;".repeat(256)} */\n`;

function buildLargePayload(): string {
  // Deterministic high-entropy ASCII > 256 KiB so compressed output spans multiple
  // chunks and hits backpressure until the response body is actually consumed.
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let state = 0x12345678;
  let out = "/* ";
  for (let i = 0; i < 270_000; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out += chars[state % chars.length];
  }
  return `${out} */\n`;
}

const LARGE_PAYLOAD = buildLargePayload();

const responses: Response[] = [];
const track = async (res: Promise<Response>) => {
  const resolved = await res;
  responses.push(resolved);
  return resolved;
};

afterEach(async () => {
  for (const res of responses.splice(0)) {
    if (!res.bodyUsed) {
      await res.arrayBuffer().catch(() => {});
    }
  }
});

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "srvx-static-cache-"));
  await writeFile(join(tmp, "app.js"), PAYLOAD);
  await writeFile(join(tmp, "large.js"), LARGE_PAYLOAD);
  await writeFile(join(tmp, "other.js"), `/* ${"other-static-payload;".repeat(256)} */\n`);
  await writeFile(join(tmp, "third.js"), THIRD_PAYLOAD);
  await writeFile(join(tmp, "pre.js"), PAYLOAD);
  await writeFile(join(tmp, "pre.js.br"), "PRECOMPRESSED_BR");
});

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const req = (path: string, init?: RequestInit) =>
  new Request(`http://localhost${path}`, init) as unknown as ServerRequest;
const notFound = () => new Response("next()", { status: 404 });

async function decodeResponse(res: Response): Promise<string> {
  const bytes = new Uint8Array(await res.arrayBuffer());
  const enc = res.headers.get("content-encoding");
  if (enc === "br") {
    return brotliDecompressSync(bytes).toString("utf8");
  }
  if (enc === "gzip") {
    return gunzipSync(bytes).toString("utf8");
  }
  return Buffer.from(bytes).toString("utf8");
}

describe("staticMiddleware compressCache", () => {
  test("is off by default (on-the-fly response omits Content-Length)", async () => {
    const handler = staticMiddleware({ dir: tmp });
    const res = await track(
      handler(
        req("/app.js", { headers: { "accept-encoding": "br" } }),
        notFound,
      ) as Promise<Response>,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBe("br");
    expect(res.headers.get("content-length")).toBe(null);
    await expect(decodeResponse(res)).resolves.toBe(PAYLOAD);
  });

  test("caches compressed representation per encoding and sets Content-Length on hit", async () => {
    const handler = staticMiddleware({ dir: tmp, compressCache: true });

    // Cold HEAD skips compression and does not populate the cache.
    const coldHead = await track(
      handler(
        req("/app.js", { method: "HEAD", headers: { "accept-encoding": "br" } }),
        notFound,
      ) as Promise<Response>,
    );
    expect(coldHead.status).toBe(200);
    expect(coldHead.headers.get("content-encoding")).toBe("br");
    expect(coldHead.headers.get("content-length")).toBe(null);

    const coldBr = await track(
      handler(
        req("/app.js", { headers: { "accept-encoding": "br" } }),
        notFound,
      ) as Promise<Response>,
    );
    expect(coldBr.headers.get("content-encoding")).toBe("br");
    expect(coldBr.headers.get("content-length")).toBe(null);
    expect(await decodeResponse(coldBr)).toBe(PAYLOAD);

    const warmBr = await track(
      handler(
        req("/app.js", { headers: { "accept-encoding": "br" } }),
        notFound,
      ) as Promise<Response>,
    );
    expect(warmBr.headers.get("content-encoding")).toBe("br");
    expect(Number(warmBr.headers.get("content-length"))).toBeGreaterThan(0);
    expect(warmBr.headers.get("vary")).toBe("Accept-Encoding");
    expect(await decodeResponse(warmBr)).toBe(PAYLOAD);

    // Query parameters on the same canonical file hit the cached entry instead of recompressing.
    const warmQuery = await track(
      handler(
        req("/app.js?v=123", { headers: { "accept-encoding": "br" } }),
        notFound,
      ) as Promise<Response>,
    );
    expect(Number(warmQuery.headers.get("content-length"))).toBe(
      Number(warmBr.headers.get("content-length")),
    );
    expect(await decodeResponse(warmQuery)).toBe(PAYLOAD);

    // Gzip is stored separately from Brotli.
    const coldGzip = await track(
      handler(
        req("/app.js", { headers: { "accept-encoding": "gzip" } }),
        notFound,
      ) as Promise<Response>,
    );
    expect(coldGzip.headers.get("content-encoding")).toBe("gzip");
    expect(await decodeResponse(coldGzip)).toBe(PAYLOAD);

    const warmGzip = await track(
      handler(
        req("/app.js", { headers: { "accept-encoding": "gzip" } }),
        notFound,
      ) as Promise<Response>,
    );
    expect(warmGzip.headers.get("content-encoding")).toBe("gzip");
    expect(Number(warmGzip.headers.get("content-length"))).toBeGreaterThan(0);
    expect(await decodeResponse(warmGzip)).toBe(PAYLOAD);

    // HEAD mirrors Content-Length once cached without draining compression CPU.
    const headWarm = await track(
      handler(
        req("/app.js", { method: "HEAD", headers: { "accept-encoding": "br" } }),
        notFound,
      ) as Promise<Response>,
    );
    expect(headWarm.status).toBe(200);
    expect(headWarm.headers.get("content-encoding")).toBe("br");
    expect(Number(headWarm.headers.get("content-length"))).toBe(
      Number(warmBr.headers.get("content-length")),
    );
    expect(await headWarm.text()).toBe("");
  });

  test("invalidates cached representation when the file changes", async () => {
    const file = join(tmp, "mutable.js");
    await writeFile(file, PAYLOAD);
    const handler = staticMiddleware({ dir: tmp, compressCache: true });

    const first = await track(
      handler(
        req("/mutable.js", { headers: { "accept-encoding": "br" } }),
        notFound,
      ) as Promise<Response>,
    );
    expect(await decodeResponse(first)).toBe(PAYLOAD);

    const warm = await track(
      handler(
        req("/mutable.js", { headers: { "accept-encoding": "br" } }),
        notFound,
      ) as Promise<Response>,
    );
    expect(warm.headers.get("content-length")).not.toBe(null);

    const nextMtime = new Date(Date.now() + 5000);
    await writeFile(file, UPDATED_PAYLOAD);
    await utimes(file, nextMtime, nextMtime);

    const refreshed = await track(
      handler(
        req("/mutable.js", { headers: { "accept-encoding": "br" } }),
        notFound,
      ) as Promise<Response>,
    );
    expect(refreshed.headers.get("content-length")).toBe(null);
    expect(await decodeResponse(refreshed)).toBe(UPDATED_PAYLOAD);

    // Same-length, mtime-preserving rewrite still invalidates via ctimeMs.
    const sameLenWarm = await track(
      handler(
        req("/mutable.js", { headers: { "accept-encoding": "br" } }),
        notFound,
      ) as Promise<Response>,
    );
    expect(sameLenWarm.headers.get("content-length")).not.toBe(null);
    await decodeResponse(sameLenWarm);

    const beforeStat = await stat(file);
    await new Promise((r) => setTimeout(r, 25));
    const SAME_LEN_REWRITE = `/* ${"changed-static-payload".padEnd("updated-static-payload;".length, ";").repeat(256)} */\n`;
    expect(SAME_LEN_REWRITE.length).toBe(UPDATED_PAYLOAD.length);
    await writeFile(file, SAME_LEN_REWRITE);
    await utimes(file, beforeStat.atime, beforeStat.mtime);

    const ctimeMiss = await track(
      handler(
        req("/mutable.js", { headers: { "accept-encoding": "br" } }),
        notFound,
      ) as Promise<Response>,
    );
    expect(ctimeMiss.headers.get("content-length")).toBe(null);
    expect(await decodeResponse(ctimeMiss)).toBe(SAME_LEN_REWRITE);
  });

  test("respects maxEntrySize and LRU maxSize eviction bounds", async () => {
    const smallLimit = staticMiddleware({
      dir: tmp,
      compressCache: { maxSize: 1024, maxEntrySize: 10 },
    });
    const r1 = await track(
      smallLimit(
        req("/app.js", { headers: { "accept-encoding": "br" } }),
        notFound,
      ) as Promise<Response>,
    );
    expect(await decodeResponse(r1)).toBe(PAYLOAD);
    const r2 = await track(
      smallLimit(
        req("/app.js", { headers: { "accept-encoding": "br" } }),
        notFound,
      ) as Promise<Response>,
    );
    // Compressed output > 10 bytes, so never cached.
    expect(r2.headers.get("content-length")).toBe(null);
    expect(await decodeResponse(r2)).toBe(PAYLOAD);

    // Measure compressed sizes of /app.js, /other.js, and /third.js to build an exact 2-entry budget.
    const measureCompressed = async (path: string): Promise<number> => {
      const probe = staticMiddleware({ dir: tmp, compressCache: true });
      await decodeResponse(
        await track(
          probe(req(path, { headers: { "accept-encoding": "br" } }), notFound) as Promise<Response>,
        ),
      );
      const hit = await track(
        probe(req(path, { headers: { "accept-encoding": "br" } }), notFound) as Promise<Response>,
      );
      const size = Number(hit.headers.get("content-length"));
      await decodeResponse(hit);
      return size;
    };
    const [appSize, otherSize, thirdSize] = await Promise.all([
      measureCompressed("/app.js"),
      measureCompressed("/other.js"),
      measureCompressed("/third.js"),
    ]);
    const twoEntryMaxSize = Math.max(appSize + otherSize, appSize + thirdSize);
    expect(twoEntryMaxSize).toBeLessThan(appSize + otherSize + thirdSize);

    const bounded = staticMiddleware({
      dir: tmp,
      compressCache: { maxSize: twoEntryMaxSize, maxEntrySize: twoEntryMaxSize },
    });
    // Populate /app.js then /other.js (order: [/app.js, /other.js]).
    await decodeResponse(
      await track(
        bounded(
          req("/app.js", { headers: { "accept-encoding": "br" } }),
          notFound,
        ) as Promise<Response>,
      ),
    );
    await decodeResponse(
      await track(
        bounded(
          req("/other.js", { headers: { "accept-encoding": "br" } }),
          notFound,
        ) as Promise<Response>,
      ),
    );
    // Hit /app.js to refresh its LRU recency (order becomes: [/other.js, /app.js]).
    const appRefreshed = await track(
      bounded(
        req("/app.js", { headers: { "accept-encoding": "br" } }),
        notFound,
      ) as Promise<Response>,
    );
    expect(appRefreshed.headers.get("content-length")).toBe(String(appSize));
    await decodeResponse(appRefreshed);

    // Inserting /third.js evicts /other.js (LRU) while keeping /app.js warm.
    await decodeResponse(
      await track(
        bounded(
          req("/third.js", { headers: { "accept-encoding": "br" } }),
          notFound,
        ) as Promise<Response>,
      ),
    );
    const appStillWarm = await track(
      bounded(
        req("/app.js", { headers: { "accept-encoding": "br" } }),
        notFound,
      ) as Promise<Response>,
    );
    expect(appStillWarm.headers.get("content-length")).toBe(String(appSize));
    await decodeResponse(appStillWarm);

    const otherEvicted = await track(
      bounded(
        req("/other.js", { headers: { "accept-encoding": "br" } }),
        notFound,
      ) as Promise<Response>,
    );
    expect(otherEvicted.headers.get("content-length")).toBe(null);
    expect(await decodeResponse(otherEvicted)).toContain("other-static-payload;");
  });

  test("frees bytes on file replacement, handles concurrent requests without stalling, and ignores non-positive budgets", async () => {
    const measureCompressed = async (path: string) => {
      const probe = staticMiddleware({ dir: tmp, compressCache: true });
      await decodeResponse(
        await track(
          probe(req(path, { headers: { "accept-encoding": "br" } }), notFound) as Promise<Response>,
        ),
      );
      const hit = await track(
        probe(req(path, { headers: { "accept-encoding": "br" } }), notFound) as Promise<Response>,
      );
      const size = Number(hit.headers.get("content-length"));
      await decodeResponse(hit);
      return size;
    };

    const replaceFile = join(tmp, "replace-budget.js");
    await writeFile(replaceFile, PAYLOAD);
    const v1Size = await measureCompressed("/replace-budget.js");
    const otherSize = await measureCompressed("/other.js");
    await writeFile(replaceFile, UPDATED_PAYLOAD);
    const v2Size = await measureCompressed("/replace-budget.js");

    // Reset to v1 on a single middleware instance whose budget fits (v2 + other)
    // only if replacing v1 frees v1Size from compressCacheBytes.
    await writeFile(replaceFile, PAYLOAD);
    const budget = Math.max(v1Size, v2Size) + otherSize;
    expect(budget).toBeLessThan(v1Size + v2Size + otherSize);
    const singleCache = staticMiddleware({
      dir: tmp,
      compressCache: { maxSize: budget, maxEntrySize: budget },
    });

    await decodeResponse(
      await track(
        singleCache(
          req("/replace-budget.js", { headers: { "accept-encoding": "br" } }),
          notFound,
        ) as Promise<Response>,
      ),
    );
    const nextMtime = new Date(Date.now() + 8000);
    await writeFile(replaceFile, UPDATED_PAYLOAD);
    await utimes(replaceFile, nextMtime, nextMtime);

    // Mtime change invalidates v1 (freeing v1Size) and caches v2 cleanly.
    const v2Cold = await track(
      singleCache(
        req("/replace-budget.js", { headers: { "accept-encoding": "br" } }),
        notFound,
      ) as Promise<Response>,
    );
    expect(v2Cold.headers.get("content-length")).toBe(null);
    expect(await decodeResponse(v2Cold)).toBe(UPDATED_PAYLOAD);

    const v2Warm = await track(
      singleCache(
        req("/replace-budget.js", { headers: { "accept-encoding": "br" } }),
        notFound,
      ) as Promise<Response>,
    );
    expect(v2Warm.headers.get("content-length")).toBe(String(v2Size));
    await decodeResponse(v2Warm);

    // Adding /other.js only keeps v2 cached if v1Size was subtracted on replacement.
    await decodeResponse(
      await track(
        singleCache(
          req("/other.js", { headers: { "accept-encoding": "br" } }),
          notFound,
        ) as Promise<Response>,
      ),
    );
    const v2StillWarm = await track(
      singleCache(
        req("/replace-budget.js", { headers: { "accept-encoding": "br" } }),
        notFound,
      ) as Promise<Response>,
    );
    expect(v2StillWarm.headers.get("content-length")).toBe(String(v2Size));
    await decodeResponse(v2StillWarm);

    // Concurrent cold misses complete independently when one response is cancelled unread,
    // and the completed miss populates the cache for subsequent requests.
    const handler = staticMiddleware({ dir: tmp, compressCache: true } as StaticMiddlewareOptions);
    const unread = await track(
      handler(
        req("/other.js?c=1", { headers: { "accept-encoding": "gzip" } }),
        notFound,
      ) as Promise<Response>,
    );
    const active = await track(
      handler(
        req("/other.js?c=2", { headers: { "accept-encoding": "gzip" } }),
        notFound,
      ) as Promise<Response>,
    );
    expect(await decodeResponse(active)).toContain("other-static-payload;");
    await unread.body?.cancel();
    const afterConcurrent = await track(
      handler(
        req("/other.js?c=3", { headers: { "accept-encoding": "gzip" } }),
        notFound,
      ) as Promise<Response>,
    );
    expect(afterConcurrent.headers.get("content-length")).not.toBe(null);
    expect(await decodeResponse(afterConcurrent)).toContain("other-static-payload;");

    // Non-positive or non-finite budgets disable caching cleanly.
    for (const opts of [{ maxSize: 0 }, { maxEntrySize: -1 }, { maxSize: Number.NaN }]) {
      const disabled = staticMiddleware({ dir: tmp, compressCache: opts });
      await decodeResponse(
        await track(
          disabled(
            req("/app.js", { headers: { "accept-encoding": "gzip" } }),
            notFound,
          ) as Promise<Response>,
        ),
      );
      const second = await track(
        disabled(
          req("/app.js", { headers: { "accept-encoding": "gzip" } }),
          notFound,
        ) as Promise<Response>,
      );
      expect(second.headers.get("content-length")).toBe(null);
      await decodeResponse(second);
    }

    // Precompressed disk variant still wins over cache.
    const pre = staticMiddleware({ dir: tmp, encodings: true, compressCache: true });
    const preRes = await track(
      pre(req("/pre.js", { headers: { "accept-encoding": "br" } }), notFound) as Promise<Response>,
    );
    expect(await preRes.text()).toBe("PRECOMPRESSED_BR");
  });

  test("does not cache when leader stream is cancelled early and preserves 304/206", async () => {
    const handler = staticMiddleware({ dir: tmp, compressCache: true });
    const aborted = await track(
      handler(
        req("/large.js", { headers: { "accept-encoding": "br" } }),
        notFound,
      ) as Promise<Response>,
    );
    await aborted.body?.cancel();

    // Next request must still re-compress and succeed (never poison cache with partial bytes).
    const next = await track(
      handler(
        req("/large.js", { headers: { "accept-encoding": "br" } }),
        notFound,
      ) as Promise<Response>,
    );
    expect(next.headers.get("content-length")).toBe(null);
    expect(await decodeResponse(next)).toBe(LARGE_PAYLOAD);

    // Conditional 304 and byte-range 206 responses remain unaffected by compressCache.
    const appCold = await track(
      handler(
        req("/app.js", { headers: { "accept-encoding": "br" } }),
        notFound,
      ) as Promise<Response>,
    );
    expect(await decodeResponse(appCold)).toBe(PAYLOAD);
    const etag = appCold.headers.get("etag")!;
    const notMod = await track(
      handler(
        req("/app.js", { headers: { "accept-encoding": "br", "if-none-match": etag } }),
        notFound,
      ) as Promise<Response>,
    );
    expect(notMod.status).toBe(304);

    const ranged = await track(
      handler(
        req("/app.js", { headers: { "accept-encoding": "br", range: "bytes=0-3" } }),
        notFound,
      ) as Promise<Response>,
    );
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("content-encoding")).toBe(null);
    expect(await ranged.text()).toBe(PAYLOAD.slice(0, 4));
  });
});
