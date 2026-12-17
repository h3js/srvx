import { describe, expect, test } from "vitest";
import { denoDecodes, isFetchDecoded, undiciDecodes } from "../src/_fetch-decoded.ts";

// Whether each runtime's `fetch()` decodes a body with this `content-encoding`,
// as measured against Node (undici 6.19–8.14) and Deno 2.9. (srvx never
// treats a body as decoded on Bun, see `detectDecoder`.)
// [content-encoding, undici, undici with zstd (>= 7.11), deno]
const cases: [string, boolean, boolean, boolean][] = [
  ["gzip", true, true, true],
  ["x-gzip", true, true, false],
  ["deflate", true, true, false],
  ["br", true, true, true],
  ["zstd", false, true, false],
  [" gzip ", true, true, true],
  ["gzip, br", true, true, false],
  ["gzip, gzip", true, true, false],
  ["gzip, zstd", false, true, false],
  ["gzip, identity", false, false, false],
  ["identity, gzip", false, false, false],
  ["gzip,,", false, false, false],
  ["identity", false, false, false],
  ["compress", false, false, false],
  ["gzip, compress", false, false, false],
];

describe("fetch() decoding rule per runtime", () => {
  for (const [contentEncoding, undici, undiciZstd, deno] of cases) {
    test(JSON.stringify(contentEncoding), () => {
      const codings = contentEncoding.split(",");
      expect(undiciDecodes(codings, false)).toBe(undici);
      expect(undiciDecodes(codings, true)).toBe(undiciZstd);
      expect(denoDecodes(codings)).toBe(deno);
    });
  }
});

test("a response not from fetch() is never decoded", () => {
  const res = new Response("x", { headers: { "content-encoding": "gzip" } });
  expect(isFetchDecoded(res)).toBe(false);
});
