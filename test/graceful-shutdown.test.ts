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

  it("honors an explicitly zero graceful timeout", async () => {
    vi.useFakeTimers();
    const listeners: Record<string, () => Promise<void>> = {};
    vi.spyOn(process, "on").mockImplementation((event, listener) => {
      listeners[event as string] = listener as () => Promise<void>;
      return process;
    });
    const close = vi.fn((force?: boolean) =>
      force ? Promise.resolve() : new Promise<void>(() => {}),
    );
    gracefulShutdownPlugin({
      options: { gracefulShutdown: { gracefulTimeout: 0 }, silent: true },
      close,
    } as unknown as Server);
    void listeners.SIGTERM!();
    await vi.advanceTimersByTimeAsync(0);
    expect(close.mock.calls).toEqual([[], [true]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("still force closes when the graceful deadline expires", async () => {
    vi.useFakeTimers();
    const listeners: Record<string, () => Promise<void>> = {};
    vi.spyOn(process, "on").mockImplementation((event, listener) => {
      listeners[event as string] = listener as () => Promise<void>;
      return process;
    });
    // The delayed second-Ctrl+C registration would otherwise leak onto the real process.
    vi.spyOn(process, "once").mockImplementation((() => process) as never);

    const close = vi.fn((_force?: boolean) => new Promise<void>(() => {}));
    gracefulShutdownPlugin({
      options: { gracefulShutdown: { gracefulTimeout: 1 }, silent: true },
      close,
    } as unknown as Server);

    void listeners.SIGTERM!();
    await vi.advanceTimersByTimeAsync(1000);

    expect(close).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenLastCalledWith(true);
  });

  it("removes the second SIGINT listener after a slower graceful close", async () => {
    vi.useFakeTimers();
    const listeners: Record<string, () => Promise<void>> = {};
    vi.spyOn(process, "on").mockImplementation((event, listener) => {
      listeners[event as string] = listener as () => Promise<void>;
      return process;
    });
    const once = vi.spyOn(process, "once").mockImplementation((() => process) as never);
    const off = vi.spyOn(process, "off").mockImplementation((() => process) as never);
    const close = vi.fn(() => new Promise<void>((resolve) => setTimeout(resolve, 200)));
    gracefulShutdownPlugin({
      options: { gracefulShutdown: true, silent: true },
      close,
    } as unknown as Server);

    const closing = listeners.SIGTERM!();
    await vi.advanceTimersByTimeAsync(200);
    await closing;

    expect(once).toHaveBeenCalledWith("SIGINT", expect.any(Function));
    expect(off).toHaveBeenCalledWith("SIGINT", once.mock.calls[0]![1]);
    expect(close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
