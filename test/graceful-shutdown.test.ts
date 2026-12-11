import { afterEach, describe, expect, it, vi } from "vitest";
import { gracefulShutdownPlugin } from "../src/_plugins.ts";
import type { Server } from "../src/types.ts";

describe("gracefulShutdownPlugin", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("leaves no timers behind once the server has closed", async () => {
    vi.useFakeTimers();
    const listeners: Record<string, () => Promise<void>> = {};
    vi.spyOn(process, "on").mockImplementation((event, listener) => {
      listeners[event as string] = listener as () => Promise<void>;
      return process;
    });

    const close = vi.fn(() => Promise.resolve());
    gracefulShutdownPlugin({
      options: { gracefulShutdown: true, silent: true },
      close,
    } as unknown as Server);

    await listeners.SIGTERM!();

    expect(close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
