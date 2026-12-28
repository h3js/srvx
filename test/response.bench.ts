// Node-specific microbench. On the other adapters (`bun.ts`, `deno.ts`,
// `cloudflare.ts`, `generic.ts`, `service-worker.ts`, `bunny.ts`), srvx
// exposes `FastResponse = globalThis.Response`, so there is nothing to
// compare. This file imports the Node adapter's wrapper directly and is
// run via `pnpm bench:response:node`.
import { bench, compact, summary, group, run, do_not_optimize } from "mitata";
import { FastResponse as NodeFastResponse } from "../src/adapters/node.ts";

const body = "hi";
const bodyBytes = new Uint8Array([104, 105]);
const bodyHeaders = { "x-test": "1" } as const;
const statusInit = { status: 200, statusText: "OK" } as const;
const headersInit = { headers: bodyHeaders } as const;
const nullInit = { status: 404 } as const;

const scenarios = {
  "string body": [() => new Response(body), () => new NodeFastResponse(body)],
  "string body + status + statusText": [
    () => new Response(body, statusInit),
    () => new NodeFastResponse(body, statusInit),
  ],
  "string body + headers": [
    () => new Response(body, headersInit),
    () => new NodeFastResponse(body, headersInit),
  ],
  "Uint8Array body": [() => new Response(bodyBytes), () => new NodeFastResponse(bodyBytes)],
  "null body + 404": [
    () => new Response(null, nullInit),
    () => new NodeFastResponse(null, nullInit),
  ],
  "construct + read .status": [
    () => {
      const r = new Response(body, statusInit);
      return [r.status];
    },
    () => {
      const r = new NodeFastResponse(body, statusInit);
      return [r.status];
    },
  ],
  "construct + headers.get": [
    () => {
      const r = new Response(body, headersInit);
      return [r.headers.get("x-test")];
    },
    () => {
      const r = new NodeFastResponse(body, headersInit);
      return [r.headers.get("x-test")];
    },
  ],
} as const;

const benchnames = process.argv[2]?.split(",");

for (const [name, [nativeFn, fastFn]] of Object.entries(scenarios)) {
  group(name, () => {
    if (benchnames && !benchnames.includes(name)) {
      return;
    }

    // Guard: FastResponse should surface the same user-visible fields as native Response.
    const nativeRes = nativeFn();
    const fastRes = fastFn();
    const nativeFields = probe(nativeRes);
    const fastFields = probe(fastRes);
    if (JSON.stringify(nativeFields) !== JSON.stringify(fastFields)) {
      throw new Error(
        `srvx FastResponse result differs from Response for "${name}":\n` +
          `  native: ${JSON.stringify(nativeFields)}\n` +
          `  fast:   ${JSON.stringify(fastFields)}`,
      );
    }

    summary(() => {
      compact(() => {
        bench("globalThis.Response", () => do_not_optimize(nativeFn()));
        bench("srvx.FastResponse (node adapter)", () => do_not_optimize(fastFn()));
      });
    });
  });
}

function probe(value: unknown): Record<string, unknown> {
  if (value instanceof Response) {
    return {
      status: value.status,
      statusText: value.statusText,
      hasBody: value.body !== null,
      xtest: value.headers.get("x-test"),
    };
  }
  if (Array.isArray(value)) return { array: value };
  return { kind: typeof value };
}

await run({ throw: true });
