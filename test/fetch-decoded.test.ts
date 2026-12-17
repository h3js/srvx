import { describe, expect, test } from "vitest";
import { bunDecodes, denoDecodes, isFetchDecoded, undiciDecodes } from "../src/_fetch-decoded.ts";

// Whether each runtime's `fetch()` decodes a body with this `content-encoding`,
// as measured against Node (undici 6.19–8.14), Bun 1.4 and Deno 2.9.
// [content-encoding, undici, undici with zstd (>= 7.11), bun, deno]
const cases: [string, boolean, boolean, boolean, boolean][] = [
  ["gzip", true, true, true, true],
  ["x-gzip", true, true, true, false],
  ["deflate", true, true, true, false],
  ["br", true, true, true, true],
  ["zstd", false, true, true, false],
  [" gzip ", true, true, true, true],
  ["gzip, br", true, true, false, false],
  ["gzip, gzip", true, true, false, false],
  ["gzip, zstd", false, true, false, false],
  ["gzip, identity", false, false, true, false],
  ["identity, gzip", false, false, true, false],
  ["gzip,,", false, false, true, false],
  ["identity", false, false, false, false],
  ["compress", false, false, false, false],
  ["gzip, compress", false, false, false, false],
];

describe("fetch() decoding rule per runtime", () => {
  for (const [contentEncoding, undici, undiciZstd, bun, deno] of cases) {
    test(JSON.stringify(contentEncoding), () => {
      const codings = contentEncoding.split(",");
      expect(undiciDecodes(codings, false)).toBe(undici);
      expect(undiciDecodes(codings, true)).toBe(undiciZstd);
      expect(bunDecodes(codings)).toBe(bun);
      expect(denoDecodes(codings)).toBe(deno);
    });
  }
});

test("a response not from fetch() is never decoded", () => {
  const res = new Response("x", { headers: { "content-encoding": "gzip" } });
  expect(isFetchDecoded(res)).toBe(false);
});
