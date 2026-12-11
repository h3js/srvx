import type {
  FetchHandler,
  NodeHttp1Handler,
  NodeHttp2Handler,
  NodeHttpHandler,
  NodeHTTPMiddleware,
  NodeServerRequest,
  NodeServerResponse,
  ServerRequest,
} from "../../types.ts";
import type { TrustProxyOption } from "../../_trust-proxy.ts";
import { fetchNodeHandler } from "../node.ts";
import { NodeRequest } from "./request.ts";
import { handleSendError, sendErrorResponse, sendNodeResponse } from "./send.ts";
import { hasAmbiguousPath } from "./url.ts";
import { settleRequestBody } from "./body-limit.ts";

export type AdapterMeta = {
  __nodeHandler?: NodeHttpHandler;
  __fetchHandler?: FetchHandler;
};

/**
 * Converts a Fetch API handler to a Node.js HTTP handler.
 *
 * The returned handler accepts both HTTP/1 and HTTP/2 requests, so it can be passed to
 * `node:http`, `node:https` and `node:http2` servers.
 */
export function toNodeHandler(
  handler: FetchHandler & AdapterMeta,
  options?: { maxRequestBodySize?: number; trustProxy?: TrustProxyOption },
): NodeHttp1Handler & NodeHttp2Handler & AdapterMeta {
  if (handler.__nodeHandler) {
    // Round trip of `toFetchHandler()`: the original handler is returned as-is,
    // so it supports whichever protocols it was written for.
    return handler.__nodeHandler as NodeHttp1Handler & NodeHttp2Handler;
  }

  function convertedNodeHandler(nodeReq: NodeServerRequest, nodeRes: NodeServerResponse) {
    // Unlike `serve()`, other request-target shapes are left to
    // `NodeRequestURL` here, but a raw `\` or a dot segment in the path would
    // make the fetch handler and the host server's routing disagree (see
    // `hasAmbiguousPath`).
    if (nodeReq.url && hasAmbiguousPath(nodeReq.url)) {
      nodeRes.statusCode = 400;
      nodeRes.end();
      return;
    }
    const maxRequestBodySize = options?.maxRequestBodySize;
    const request = new NodeRequest({
      req: nodeReq,
      res: nodeRes,
      maxRequestBodySize,
      trustProxy: options?.trustProxy,
    });
    let res: Response | Promise<Response>;
    try {
      res = handler(request);
    } catch (error) {
      // The host server answers the error; the body still needs settling first.
      settleRequestBody(nodeReq, nodeRes, maxRequestBodySize, true);
      throw error;
    }
    if (typeof (res as Promise<Response>)?.then === "function") {
      return (res as Promise<Response>).then(
        (resolvedRes) => sendSettled(nodeReq, nodeRes, resolvedRes, maxRequestBodySize),
        (error) => {
          settleRequestBody(nodeReq, nodeRes, maxRequestBodySize, true);
          throw error;
        },
      );
    }
    return sendSettled(nodeReq, nodeRes, res as Response, maxRequestBodySize);
  }

  (convertedNodeHandler as AdapterMeta).__fetchHandler = handler;
  assignFnName(convertedNodeHandler, handler, " (converted to Node handler)");

  return convertedNodeHandler;
}

function sendSettled(
  nodeReq: NodeServerRequest,
  nodeRes: NodeServerResponse,
  webRes: Response,
  maxRequestBodySize: number | undefined,
): Promise<void> {
  const settled = settleRequestBody(nodeReq, nodeRes, maxRequestBodySize);
  return settled ? settled.then(() => send(nodeRes, webRes)) : send(nodeRes, webRes);
}

/**
 * `sendNodeResponse` reports a serialization failure (e.g. an invalid status code
 * or header value in `writeHead`) by rejecting. The handler returned here is
 * normally mounted on `node:http`/connect, which ignores its return value, so
 * nothing would handle that rejection and the default
 * `--unhandled-rejections=throw` takes the process down (#290). Answer a bare 500
 * and keep serving instead, matching what `serve()` does on the same failure.
 */
function send(nodeRes: NodeServerResponse, webRes: Response): Promise<void> {
  return sendNodeResponse(nodeRes, webRes).catch((error) => handleSendError(nodeRes, error));
}

/**
 * Converts a Node.js HTTP handler into a Fetch API handler.
 *
 * @experimental Behavior might be unstable and won't work in Bun and Deno currently (tracker: https://github.com/h3js/srvx/issues/132)
 */
export function toFetchHandler(
  handler: (NodeHttpHandler | NodeHTTPMiddleware) & AdapterMeta,
): FetchHandler & AdapterMeta {
  if (handler.__fetchHandler) {
    return handler.__fetchHandler;
  }

  function convertedNodeHandler(req: ServerRequest): Promise<Response> {
    return fetchNodeHandler(handler, req);
  }

  // A connect or Express app (`app.listen`) comes back as is, since its own final handler ends the stack; other middleware, an Express router included, gets the caller's `next`, else one where `next()` answers 404 and `next(err)` 500.
  function nodeMiddleware(
    nodeReq: NodeServerRequest,
    nodeRes: NodeServerResponse,
    next?: (error?: Error) => void,
  ) {
    return (handler as NodeHTTPMiddleware)(
      nodeReq as any,
      nodeRes as any,
      next ||
        ((error) => {
          if (error) {
            sendErrorResponse(nodeRes, error);
          } else {
            if (!nodeRes.headersSent) {
              nodeRes.statusCode = 404;
            }
            nodeRes.end();
          }
        }),
    ) as void | Promise<void>;
  }
  assignFnName(nodeMiddleware, handler, "");

  (convertedNodeHandler as AdapterMeta).__nodeHandler =
    handler.length === 3 && typeof (handler as { listen?: unknown }).listen !== "function"
      ? nodeMiddleware
      : (handler as NodeHttpHandler);
  assignFnName(convertedNodeHandler, handler, " (converted to Web handler)");

  return convertedNodeHandler;
}

// --- utils ---

type Fn = (...args: any[]) => any;
function assignFnName(target: Fn, source: Fn, suffix: string) {
  if (source.name) {
    try {
      Object.defineProperty(target, "name", {
        value: `${source.name}${suffix}`,
      });
    } catch {
      /* safe to ignore */
    }
  }
}
