import { createReadStream, type ReadStream } from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { FastResponse, serve, toFetchHandler } from "../src/adapters/node.ts";
import { sendNodeResponse } from "../src/adapters/_node/send.ts";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 300 && !condition(); i++) {
    await wait(10);
  }
}

/** Sends one chunk, then ends only when `end()` is called. */
function createSource() {
  const stream = new Readable({ read() {} });
  stream.push("hello");
  return { stream, end: () => stream.push(null) };
}

/** Requests `/` and closes the connection once the first body bytes arrive. */
async function disconnectMidBody(fetch: () => Response): Promise<{ closed: boolean }> {
  let closed = false;
  const server = serve({
    hostname: "127.0.0.1",
    port: 0,
    silent: true,
    fetch(request) {
      request.runtime!.node!.res!.once("close", () => (closed = true));
      return fetch();
    },
  });
  await server.ready();
  try {
    const { port } = server.node!.server!.address() as AddressInfo;
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n");
    });
    let received = "";
    socket.on("error", () => {});
    socket.on("data", (data) => {
      received += data;
      if (received.includes("hello")) {
        socket.destroy();
      }
    });
    await until(() => closed);
    return { closed };
  } finally {
    await server.close(true);
  }
}

let errors: unknown[];
const onError = (error: unknown) => errors.push(error);
beforeEach(() => {
  errors = [];
  process.on("uncaughtException", onError);
});
afterEach(() => {
  process.off("uncaughtException", onError);
});

describe("body source ending after the client disconnected", () => {
  const touched = (response: Response) => {
    expect(response.body).toBeInstanceOf(ReadableStream);
    return response;
  };
  const cases: Record<string, (body: any) => Response> = {
    Response: (body) => new Response(body),
    FastResponse: (body) => new FastResponse(body),
    "FastResponse with `body` accessed": (body) => touched(new FastResponse(body)),
    "FastResponse body piped through a transform": (body) =>
      new Response(new FastResponse(body).body!.pipeThrough(new TransformStream())),
  };

  for (const [name, respond] of Object.entries(cases)) {
    test(`node stream: ${name}`, async () => {
      const { stream, end } = createSource();
      const { closed } = await disconnectMidBody(() => respond(stream));
      expect(closed).toBe(true);
      if (!stream.destroyed) {
        end();
      }
      await wait(20);
      expect(errors).toEqual([]);
      expect(stream.destroyed).toBe(true);
    });

    test(`async generator: ${name}`, async () => {
      let end!: () => void;
      const ended = new Promise<void>((resolve) => (end = resolve));
      async function* generate() {
        yield new TextEncoder().encode("hello");
        await ended;
      }
      const { closed } = await disconnectMidBody(() => respond(generate()));
      expect(closed).toBe(true);
      end();
      await wait(20);
      expect(errors).toEqual([]);
    });
  }
});

describe("FastResponse `body` of a node stream", () => {
  test("cancel destroys an idle source", async () => {
    const { stream } = createSource();
    const reader = new FastResponse(stream as any).body!.getReader();
    await reader.read();
    const pending = reader.read();
    // Let the read reach the source.
    await wait(10);
    await reader.cancel();
    expect(stream.destroyed).toBe(true);
    expect((await pending).done).toBe(true);
  });

  test("reads string, empty and pooled chunks", async () => {
    const chunks = ["a", Buffer.alloc(0), Buffer.from("b"), "", new Uint8Array([99])];
    const response = new FastResponse(Readable.from(chunks, { objectMode: true }) as any);
    const clone = response.clone();
    expect(await response.text()).toBe("abc");
    expect(await clone.text()).toBe("abc");
  });

  test("passes chunks through without copying", async () => {
    const chunk = Buffer.from("ab");
    const reader = new FastResponse(Readable.from([chunk]) as any).body!.getReader();
    expect((await reader.read()).value).toBe(chunk);
    expect((await reader.read()).done).toBe(true);
  });

  test("propagates a source error", async () => {
    const stream = new Readable({
      read() {
        this.destroy(new Error("source failed"));
      },
    });
    await expect(new FastResponse(stream as any).text()).rejects.toThrow("source failed");
  });

  test("throws for a consumed stream, as native Response does", async () => {
    const stream = Readable.from(["a"]);
    await stream.toArray();
    expect(() => new FastResponse(stream as any).body).toThrow(TypeError);
  });
});

describe("body that is never read", () => {
  const thisFile = fileURLToPath(import.meta.url);
  const responses: Record<string, (body: any) => Response> = {
    Response: (body) => new Response(body),
    FastResponse: (body) => new FastResponse(body),
    "FastResponse with `body` accessed": (body) => {
      const response = new FastResponse(body);
      void response.body;
      return response;
    },
  };

  /** Sends a response for a HEAD request, or after the client is gone. */
  async function discard(mode: "HEAD" | "gone", respond: () => Response): Promise<void> {
    let sent!: Promise<void>;
    const server = http.createServer((req, res) => {
      sent = (async () => {
        if (mode === "gone") {
          await new Promise((resolve) => res.once("close", resolve));
        }
        await sendNodeResponse(res, respond());
      })();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      await new Promise<void>((resolve) => {
        const { port } = server.address() as AddressInfo;
        const method = mode === "HEAD" ? "HEAD" : "GET";
        const req = http.request({ port, host: "127.0.0.1", method, agent: false }, (res) => {
          res.resume().once("close", resolve);
        });
        req.on("error", () => resolve());
        req.end();
        if (mode === "gone") {
          server.once("request", () => req.destroy());
        }
      });
      await sent;
    } finally {
      server.close();
      server.closeAllConnections();
    }
  }

  for (const mode of ["HEAD", "gone"] as const) {
    for (const [name, respond] of Object.entries(responses)) {
      test(`${name} closes its file (${mode})`, async () => {
        let file!: ReadStream;
        await discard(mode, () => respond((file = createReadStream(thisFile))));
        await until(() => file.closed);
        expect(file.closed).toBe(true);
        expect(errors).toEqual([]);
      });

      test(`${name} handles a file that fails to open (${mode})`, async () => {
        let file!: ReadStream;
        await discard(mode, () => respond((file = createReadStream(`${thisFile}.missing`))));
        await until(() => file.closed);
        await wait(20);
        expect(file.closed).toBe(true);
        expect(errors).toEqual([]);
      });
    }
  }
});

describe("unread body of a HEAD request", () => {
  async function head(respond: () => Response): Promise<void> {
    const server = serve({ hostname: "127.0.0.1", port: 0, silent: true, fetch: respond });
    await server.ready();
    try {
      const response = await fetch(server.url!, { method: "HEAD" });
      expect(response.status).toBe(200);
      await wait(50);
    } finally {
      await server.close(true);
    }
  }

  test("FastResponse does not start an async generator", async () => {
    let started = false;
    await head(
      () =>
        new FastResponse(
          (async function* () {
            started = true;
            yield new Uint8Array(1);
          })() as any,
        ),
    );
    expect(started).toBe(false);
  });

  for (const type of ["bytes", undefined] as const) {
    test(`source answering from a callback does not throw (type: ${type})`, async () => {
      let cancelled = false;
      await head(
        () =>
          new Response(
            new ReadableStream(
              {
                type: type as any,
                pull(controller) {
                  return new Promise<void>((resolve) => {
                    setTimeout(() => {
                      controller.enqueue(new Uint8Array(1));
                      controller.close();
                      resolve();
                    }, 20);
                  });
                },
                cancel() {
                  cancelled = true;
                },
              },
              { highWaterMark: 0 },
            ),
          ),
      );
      expect(cancelled).toBe(true);
      expect(errors).toEqual([]);
    });
  }
});

describe("body failing without an Error", () => {
  const fail: Record<string, () => Response> = {
    "controller.error()": () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("hello"));
            setTimeout(() => controller.error(), 10);
          },
        }),
      ),
    "throw undefined": () =>
      new FastResponse(
        (async function* () {
          yield new TextEncoder().encode("hello");
          throw undefined;
        })() as any,
      ),
  };
  for (const [name, respond] of Object.entries(fail)) {
    test(`${name} terminates the response`, async () => {
      const server = serve({ hostname: "127.0.0.1", port: 0, silent: true, fetch: respond });
      await server.ready();
      try {
        const outcome = fetch(server.url!, { signal: AbortSignal.timeout(2000) })
          .then((res) => res.text())
          .catch((error) => error);
        const error = await outcome;
        expect(error).toBeInstanceOf(TypeError);
        expect(error.name).not.toBe("TimeoutError");
      } finally {
        await server.close(true);
      }
    });
  }
});

describe("toFetchHandler body cancelled before the handler ends", () => {
  test("closes the node response without throwing", async () => {
    let closed = false;
    let ended = false;
    const handler = toFetchHandler((_req: any, res: any) => {
      res.on("close", () => (closed = true));
      res.writeHead(200);
      res.write("first");
      setTimeout(() => {
        res.write("second");
        res.end("last");
        ended = true;
      }, 30);
    });
    const response = await handler(new Request("http://localhost/") as any);
    await response.body!.cancel();
    await until(() => ended);
    await wait(20);
    expect(errors).toEqual([]);
    expect(closed).toBe(true);
  });
});
