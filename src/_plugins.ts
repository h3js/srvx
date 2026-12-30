import * as c from "./cli/_utils.ts";
import type { ServerPlugin } from "./types.ts";

export const errorPlugin: ServerPlugin = (server) => {
  const errorHandler = server.options.error;
  if (!errorHandler) return;
  server.options.middleware.unshift((_req, next) => {
    try {
      const res = next();
      return typeof (res as Promise<Response>)?.then === "function"
        ? (res as Promise<Response>).then(undefined, (error) => errorHandler(error))
        : res;
    } catch (error) {
      return errorHandler(error);
    }
  });
};

export const gracefulShutdownPlugin: ServerPlugin = (server) => {
  const config = server.options?.gracefulShutdown;
  if (
    !globalThis.process?.on ||
    config === false ||
    (config === undefined && (process.env.CI || process.env.TEST))
  ) {
    return;
  }
  const gracefulTimeout =
    config === true || !config?.gracefulTimeout
      ? Number.parseInt(process.env.SERVER_SHUTDOWN_TIMEOUT || "") || 5
      : config.gracefulTimeout;

  let isClosing = false;
  let isClosed = false;

  const w = server.options.silent ? () => {} : process.stderr.write.bind(process.stderr);

  const exitClusterWorker = () => {
    if (process.env.SRVX_CLUSTER_WORKER) {
      process.exit(0);
    }
  };

  const forceClose = async () => {
    if (isClosed) return;
    w(c.red("\x1b[2K\rForcibly closing connections...\n"));
    isClosed = true;
    await server.close(true);
    exitClusterWorker();
  };

  const shutdown = async () => {
    if (isClosing || isClosed) {
      return;
    }

    // Force close with second Ctrl+C
    // CLIs might trigger multiple SIGINTs, so we delay the listener registration
    const forceCloseTimer = setTimeout(() => {
      globalThis.process.once("SIGINT", forceClose);
    }, 100);

    isClosing = true;
    const closePromise = server.close();

    // Countdown with updates each second
    for (let remaining = gracefulTimeout; remaining > 0; remaining--) {
      w(
        c.gray(
          `\rStopping server gracefully (${remaining}s)... Press ${c.bold("Ctrl+C")} again to force close.`,
        ),
      );
      let tickTimer: ReturnType<typeof setTimeout> | undefined;
      const closed = await Promise.race([
        closePromise.then(() => true),
        new Promise<false>((r) => {
          tickTimer = setTimeout(() => r(false), 1000);
        }),
      ]);
      if (closed) {
        // Pending timers would keep the process alive
        clearTimeout(tickTimer);
        clearTimeout(forceCloseTimer);
        globalThis.process.off("SIGINT", forceClose);
        w("\x1b[2K\r" + c.green("Server closed successfully.\n"));
        isClosed = true;
        exitClusterWorker();
        return;
      }
    }

    // Graceful period expired: force close
    clearTimeout(forceCloseTimer);
    globalThis.process.off("SIGINT", forceClose);
    w("\x1b[2K\rGraceful shutdown timed out.\n");
    await forceClose();
  };

  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    globalThis.process.on(sig, shutdown);
  }
};
