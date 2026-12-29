import { describe, expect, test, vi } from "vitest";
import { serve as serveNode } from "../src/adapters/node.ts";
import { serve as serveBun } from "../src/adapters/bun.ts";
import { serve as serveDeno } from "../src/adapters/deno.ts";
import type { Server, ServerOptions } from "../src/types.ts";

const options: ServerOptions = {
  manual: true,
  gracefulShutdown: false,
  fetch: () => new Response("ok"),
};

const adapters = {
  node: () => serveNode(options),
  bun: () => serveBun(options),
  deno: () => serveDeno(options),
};

describe("waitUntil during native shutdown", () => {
  for (const [name, serve] of Object.entries(adapters)) {
    test(name, async () => {
      const server: Server = serve() as Server;
      const shutdown = Promise.withResolvers<void>();
      const task = Promise.withResolvers<void>();

      if (server.node) {
        server.node.server = {
          listening: true,
          close: (callback: () => void) => shutdown.promise.then(callback),
        } as unknown as NonNullable<NonNullable<Server["node"]>["server"]>;
      } else if (server.bun) {
        server.bun.server = {
          stop: () => shutdown.promise,
        } as NonNullable<NonNullable<Server["bun"]>["server"]>;
      } else if (server.deno) {
        server.deno.server = {
          shutdown: () => shutdown.promise,
        } as NonNullable<NonNullable<Server["deno"]>["server"]>;
      }

      const closed = vi.fn();
      const closing = server.close().then(closed);
      try {
        server.waitUntil!(task.promise);
        shutdown.resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(closed).not.toHaveBeenCalled();
      } finally {
        task.resolve();
        await closing;
      }
      expect(closed).toHaveBeenCalledOnce();
    });
  }
});
