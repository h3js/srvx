import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gracefulShutdownPlugin } from "../src/_plugins.ts";
import type { Server } from "../src/types.ts";

// Signal listeners are captured instead of registered so tests can invoke the
// shutdown handler directly and never leave listeners on the real process.
const handlers = new Map<string, (...args: unknown[]) => unknown>();

function pluginServer(close: (force?: boolean) => Promise<void>, gracefulTimeout = 5): Server {
  return {
    options: { gracefulShutdown: { gracefulTimeout }, silent: true },
    close,
  } as unknown as Server;
}

describe("gracefulShutdownPlugin", () => {
  beforeEach(() => {
    handlers.clear();
    vi.spyOn(process, "on").mockImplementation(((
      event: string,
      listener: (...args: unknown[]) => unknown,
    ) => {
      handlers.set(event, listener);
      return process;
    }) as never);
    vi.spyOn(process, "once").mockImplementation(((
      event: string,
      listener: (...args: unknown[]) => unknown,
    ) => {
      handlers.set(`once:${event}`, listener);
      return process;
    }) as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("clears shutdown timers once the server has closed", async () => {
    vi.useFakeTimers();
    const close = vi.fn(async () => {});
    gracefulShutdownPlugin(pluginServer(close));
    const shutdown = handlers.get("SIGTERM") as () => Promise<void>;
    const pendingBefore = vi.getTimerCount();

    const done = shutdown();
    await vi.advanceTimersByTimeAsync(0);
    await done;

    expect(close).toHaveBeenCalledTimes(1);
    // The 1s countdown tick and the 100ms second-Ctrl+C timer must not outlive
    // the close: either one keeps the process alive until it fires.
    expect(vi.getTimerCount()).toBe(pendingBefore);
  });

  it("still force closes when the graceful deadline expires", async () => {
    vi.useFakeTimers();
    const close = vi.fn((_force?: boolean) => new Promise<void>(() => {}));
    gracefulShutdownPlugin(pluginServer(close, 1));
    const shutdown = handlers.get("SIGTERM") as () => Promise<void>;

    void shutdown();
    await vi.advanceTimersByTimeAsync(1000);

    expect(close).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenLastCalledWith(true);
  });
});
