import { Writable } from "node:stream";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  awsRequest,
  awsResponseBody,
  awsResponseHeaders,
  awsStreamResponse,
  createMockContext,
  requestToAwsEvent,
  type AWSLambdaResponseStream,
} from "../src/adapters/_aws/utils.ts";
import {
  handleLambdaEvent,
  handleLambdaEventWithStream,
  invokeLambdaHandler,
  toLambdaHandler,
  type AWSLambdaHandler,
} from "../src/adapters/aws-lambda.ts";
import { FastResponse } from "../src/adapters/node.ts";
import type { TrustProxyOption } from "../src/_trust-proxy.ts";
import type { ServerRequest } from "../src/types.ts";
import type {
  ALBEvent,
  ALBResult,
  APIGatewayProxyEvent,
  APIGatewayProxyEventV2,
  APIGatewayProxyResult,
} from "aws-lambda";

// Mock Headers.getAll method for testing
class MockHeaders extends Headers {
  private cookies: string[] = [];

  constructor(init?: HeadersInit) {
    super(init);
  }

  override getSetCookie(): string[] {
    return this.cookies;
  }

  setCookie(cookie: string) {
    this.cookies.push(cookie);
  }
}

describe("[AWS Lambda] Request Utils", () => {
  describe("awsRequest", () => {
    test("should convert API Gateway v1 event to Request", () => {
      const v1Event: APIGatewayProxyEvent = {
        httpMethod: "POST",
        path: "/api/users",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer token123",
          host: "api.example.com",
        },
        queryStringParameters: {
          page: "1",
          limit: "10",
        },
        body: JSON.stringify({ name: "John Doe", email: "john@example.com" }),
        isBase64Encoded: false,
        multiValueHeaders: {},
        multiValueQueryStringParameters: {},
        pathParameters: null,
        stageVariables: null,
        requestContext: {} as any,
        resource: "",
      };

      const request = awsRequest(v1Event, createMockContext());

      expect(request).toBeInstanceOf(Request);
      expect(request.method).toBe("POST");
      expect(request.url).toContain("/api/users");
      expect(request.url).toContain("page=1");
      expect(request.url).toContain("limit=10");
      expect(request.headers.get("Content-Type")).toBe("application/json");
      expect(request.headers.get("Authorization")).toBe("Bearer token123");
    });

    test("should convert API Gateway v2 event to Request", () => {
      const v2Event: APIGatewayProxyEventV2 = {
        version: "2.0",
        routeKey: "POST /api/users",
        rawPath: "/api/users",
        rawQueryString: "page=1&limit=10",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer token123",
          host: "api.example.com",
          "x-forwarded-proto": "https",
        },
        cookies: ["sessionId=abc123", "theme=dark"],
        body: JSON.stringify({ name: "Jane Doe", email: "jane@example.com" }),
        isBase64Encoded: false,
        requestContext: {
          http: {
            method: "POST",
            path: "/api/users",
          },
          domainName: "api.example.com",
        } as any,
      };

      const request = awsRequest(v2Event, createMockContext());

      expect(request).toBeInstanceOf(Request);
      expect(request.method).toBe("POST");
      expect(request.url).toContain("/api/users");
      expect(request.url).toContain("page=1");
      expect(request.url).toContain("limit=10");
      expect(request.url).toMatch(/^https:\/\//);
      expect(request.headers.get("content-type")).toBe("application/json");
      expect(request.headers.get("authorization")).toBe("Bearer token123");
      // `cookies[]` with no `headers.cookie`: each entry is joined into one header.
      expect(request.headers.get("cookie")).toBe("sessionId=abc123; theme=dark");
    });

    const cookieEvent = (
      headers: Record<string, string>,
      cookies?: string[],
    ): APIGatewayProxyEventV2 =>
      ({
        version: "2.0",
        routeKey: "GET /",
        rawPath: "/",
        rawQueryString: "",
        headers: { host: "api.example.com", ...headers },
        ...(cookies && { cookies }),
        isBase64Encoded: false,
        requestContext: {
          http: { method: "GET", path: "/" },
          domainName: "api.example.com",
        },
      }) as any;

    test("should let cookies[] win over headers.cookie when both exist", () => {
      // Deliberately conflicting values: matching ones could not tell "the
      // header was dropped" apart from "the header was kept and deduped".
      const request = awsRequest(
        cookieEvent({ cookie: "session=stale; theme=light" }, ["session=fresh", "theme=dark"]),
        createMockContext(),
      );

      expect(request.headers.get("cookie")).toBe("session=fresh; theme=dark");
    });

    test("should keep headers.cookie when the event has no cookies[]", () => {
      const request = awsRequest(
        cookieEvent({ cookie: "session=abc; theme=dark" }),
        createMockContext(),
      );

      expect(request.headers.get("cookie")).toBe("session=abc; theme=dark");
    });

    test("should keep headers.cookie when cookies[] is empty", () => {
      const request = awsRequest(
        cookieEvent({ cookie: "session=abc; theme=dark" }, []),
        createMockContext(),
      );

      expect(request.headers.get("cookie")).toBe("session=abc; theme=dark");
    });

    test("should round-trip cookies through invokeLambdaHandler without duplicating", async () => {
      const handler = toLambdaHandler({
        fetch: (request) => new Response(request.headers.get("cookie")),
      });

      const response = await invokeLambdaHandler(
        handler,
        new Request("https://example.com/", {
          headers: { cookie: "session=abc; theme=dark" },
        }),
      );

      expect(await response.text()).toBe("session=abc; theme=dark");
    });

    test("should split the cookie header into one entry per cookie", async () => {
      const event = await requestToAwsEvent(
        new Request("https://example.com/", {
          headers: { cookie: "session=abc; theme=dark" },
        }),
      );

      expect(event.cookies).toEqual(["session=abc", "theme=dark"]);
    });

    test("should handle base64 encoded body", () => {
      const encodedBody = Buffer.from("Hello, World!").toString("base64");
      const v1Event: APIGatewayProxyEvent = {
        httpMethod: "POST",
        path: "/api/upload",
        headers: { host: "api.example.com" },
        body: encodedBody,
        isBase64Encoded: true,
        multiValueHeaders: {},
        multiValueQueryStringParameters: {},
        pathParameters: null,
        stageVariables: null,
        requestContext: {} as any,
        resource: "",
        queryStringParameters: null,
      };

      const request = awsRequest(v1Event, createMockContext());

      expect(request.body).toBeDefined();
    });

    test("should handle missing body", () => {
      const v1Event: APIGatewayProxyEvent = {
        httpMethod: "GET",
        path: "/api/users",
        headers: { host: "api.example.com" },
        body: null,
        isBase64Encoded: false,
        multiValueHeaders: {},
        multiValueQueryStringParameters: {},
        pathParameters: null,
        stageVariables: null,
        requestContext: {} as any,
        resource: "",
        queryStringParameters: null,
      };

      const request = awsRequest(v1Event, createMockContext());

      expect(request.body).toBeNull();
    });

    test("should handle missing headers", () => {
      const v1Event: APIGatewayProxyEvent = {
        httpMethod: "GET",
        path: "/api/users",
        headers: {},
        body: null,
        isBase64Encoded: false,
        multiValueHeaders: {},
        multiValueQueryStringParameters: {},
        pathParameters: null,
        stageVariables: null,
        requestContext: {} as any,
        resource: "",
        queryStringParameters: null,
      };

      const request = awsRequest(v1Event, createMockContext());

      expect(request.headers).toBeInstanceOf(Headers);
    });

    test("should handle missing query parameters", () => {
      const v1Event: APIGatewayProxyEvent = {
        httpMethod: "GET",
        path: "/api/users",
        headers: { host: "api.example.com" },
        body: null,
        isBase64Encoded: false,
        multiValueHeaders: {},
        multiValueQueryStringParameters: {},
        pathParameters: null,
        stageVariables: null,
        requestContext: {} as any,
        resource: "",
        queryStringParameters: null,
      };

      const request = awsRequest(v1Event, createMockContext());

      expect(request.url).not.toContain("?");
    });

    test("should handle multi-value query parameters", () => {
      const v1Event: APIGatewayProxyEvent = {
        httpMethod: "GET",
        path: "/api/users",
        headers: { host: "api.example.com" },
        body: null,
        isBase64Encoded: false,
        multiValueHeaders: {},
        multiValueQueryStringParameters: {
          tags: ["javascript", "typescript"],
          category: ["backend"],
        },
        pathParameters: null,
        stageVariables: null,
        requestContext: {} as any,
        resource: "",
        queryStringParameters: null,
      };

      const request = awsRequest(v1Event, createMockContext());

      expect(request.url).toContain("tags=javascript");
      expect(request.url).toContain("tags=typescript");
      expect(request.url).toContain("category=backend");
    });

    test("should default to GET method when not provided", () => {
      const v1Event: APIGatewayProxyEvent = {
        httpMethod: null as any,
        path: "/api/users",
        headers: { host: "api.example.com" },
        body: null,
        isBase64Encoded: false,
        multiValueHeaders: {},
        multiValueQueryStringParameters: {},
        pathParameters: null,
        stageVariables: null,
        requestContext: {} as any,
        resource: "",
        queryStringParameters: null,
      };

      const request = awsRequest(v1Event, createMockContext());

      expect(request.method).toBe("GET");
    });

    test("should handle HTTP protocol detection", () => {
      const v1Event: APIGatewayProxyEvent = {
        httpMethod: "GET",
        path: "/api/users",
        headers: {
          host: "api.example.com",
          "x-forwarded-proto": "http",
        },
        body: null,
        isBase64Encoded: false,
        multiValueHeaders: {},
        multiValueQueryStringParameters: {},
        pathParameters: null,
        stageVariables: null,
        requestContext: {} as any,
        resource: "",
        queryStringParameters: null,
      };

      // Forwarded protocol is only honored when the proxy is trusted.
      const request = awsRequest(v1Event, createMockContext(), true);

      expect(request.url).toMatch(/^http:\/\//);
    });

    test("should ignore X-Forwarded-Proto when proxy is not trusted (default)", () => {
      const v1Event: APIGatewayProxyEvent = {
        httpMethod: "GET",
        path: "/api/users",
        headers: {
          host: "api.example.com",
          "x-forwarded-proto": "http",
        },
        body: null,
        isBase64Encoded: false,
        multiValueHeaders: {},
        multiValueQueryStringParameters: {},
        pathParameters: null,
        stageVariables: null,
        requestContext: {} as any,
        resource: "",
        queryStringParameters: null,
      };

      const request = awsRequest(v1Event, createMockContext());

      expect(request.url).toMatch(/^https:\/\//);
    });

    test("should default to HTTPS when protocol not specified", () => {
      const v1Event: APIGatewayProxyEvent = {
        httpMethod: "GET",
        path: "/api/users",
        headers: { host: "api.example.com" },
        body: null,
        isBase64Encoded: false,
        multiValueHeaders: {},
        multiValueQueryStringParameters: {},
        pathParameters: null,
        stageVariables: null,
        requestContext: {} as any,
        resource: "",
        queryStringParameters: null,
      };

      const request = awsRequest(v1Event, createMockContext());

      expect(request.url).toMatch(/^https:\/\//);
    });

    test("should honor X-Forwarded-Host when proxy is trusted", () => {
      const v1Event: APIGatewayProxyEvent = {
        httpMethod: "GET",
        path: "/api/users",
        headers: {
          host: "real.example.com",
          "x-forwarded-host": "forwarded.example.com",
        },
        body: null,
        isBase64Encoded: false,
        multiValueHeaders: {},
        multiValueQueryStringParameters: {},
        pathParameters: null,
        stageVariables: null,
        requestContext: {} as any,
        resource: "",
        queryStringParameters: null,
      };

      const request = awsRequest(v1Event, createMockContext(), true);

      expect(new URL(request.url).host).toBe("forwarded.example.com");
    });

    test("should ignore X-Forwarded-Host when proxy is not trusted (default)", () => {
      const v1Event: APIGatewayProxyEvent = {
        httpMethod: "GET",
        path: "/api/users",
        headers: {
          host: "real.example.com",
          "x-forwarded-host": "forwarded.example.com",
        },
        body: null,
        isBase64Encoded: false,
        multiValueHeaders: {},
        multiValueQueryStringParameters: {},
        pathParameters: null,
        stageVariables: null,
        requestContext: {} as any,
        resource: "",
        queryStringParameters: null,
      };

      const request = awsRequest(v1Event, createMockContext());

      expect(new URL(request.url).host).toBe("real.example.com");
    });

    test("should honor X-Forwarded-For for request.ip when proxy is trusted", () => {
      const v1Event: APIGatewayProxyEvent = {
        httpMethod: "GET",
        path: "/api/users",
        headers: {
          host: "api.example.com",
          "x-forwarded-for": "1.2.3.4, 10.0.0.1",
        },
        body: null,
        isBase64Encoded: false,
        multiValueHeaders: {},
        multiValueQueryStringParameters: {},
        pathParameters: null,
        stageVariables: null,
        requestContext: { identity: { sourceIp: "10.0.0.1" } } as any,
        resource: "",
        queryStringParameters: null,
      };

      const request = awsRequest(v1Event, createMockContext(), true);

      expect(request.ip).toBe("1.2.3.4");
    });

    test("should ignore X-Forwarded-For for request.ip when not trusted (default)", () => {
      const v1Event: APIGatewayProxyEvent = {
        httpMethod: "GET",
        path: "/api/users",
        headers: {
          host: "api.example.com",
          "x-forwarded-for": "1.2.3.4",
        },
        body: null,
        isBase64Encoded: false,
        multiValueHeaders: {},
        multiValueQueryStringParameters: {},
        pathParameters: null,
        stageVariables: null,
        requestContext: { identity: { sourceIp: "10.0.0.1" } } as any,
        resource: "",
        queryStringParameters: null,
      };

      const request = awsRequest(v1Event, createMockContext());

      expect(request.ip).toBe("10.0.0.1");
    });

    test("hop-aware: rightmost untrusted X-Forwarded-For entry is the client", () => {
      // The gateway `sourceIp` (10.0.0.1) is the nearest hop and is the only
      // trusted address. An attacker prepends `9.9.9.9`; the gateway appends the
      // real address `1.2.3.4`. Walking right-to-left, `1.2.3.4` wins — the old
      // leftmost behavior would have returned the spoofed `9.9.9.9`.
      const v1Event: APIGatewayProxyEvent = {
        httpMethod: "GET",
        path: "/api/users",
        headers: {
          host: "api.example.com",
          "x-forwarded-for": "9.9.9.9, 1.2.3.4",
        },
        body: null,
        isBase64Encoded: false,
        multiValueHeaders: {},
        multiValueQueryStringParameters: {},
        pathParameters: null,
        stageVariables: null,
        requestContext: { identity: { sourceIp: "10.0.0.1" } } as any,
        resource: "",
        queryStringParameters: null,
      };

      const request = awsRequest(v1Event, createMockContext(), ["10.0.0.1"]);

      expect(request.ip).toBe("1.2.3.4");
    });

    test("hop-aware proto/host: only the trusted peer's appended entry is honored", () => {
      const v1Event: APIGatewayProxyEvent = {
        httpMethod: "GET",
        path: "/api/users",
        headers: {
          host: "real.example.com",
          "x-forwarded-for": "9.9.9.9, 1.2.3.4",
          "x-forwarded-proto": "https, http",
          "x-forwarded-host": "spoofed.example, forwarded.example",
        },
        body: null,
        isBase64Encoded: false,
        multiValueHeaders: {},
        multiValueQueryStringParameters: {},
        pathParameters: null,
        stageVariables: null,
        requestContext: { identity: { sourceIp: "10.0.0.1" } } as any,
        resource: "",
        queryStringParameters: null,
      };

      // Only the gateway (sourceIp) is trusted -> one hop -> the peer-appended
      // (rightmost) proto/host entries win over the attacker-prepended ones.
      const request = awsRequest(v1Event, createMockContext(), ["10.0.0.1"]);
      const url = new URL(request.url);

      expect(url.protocol).toBe("http:");
      expect(url.host).toBe("forwarded.example");
    });

    describe("multiValueHeaders", () => {
      const v1Event = (
        headers: APIGatewayProxyEvent["headers"],
        multiValueHeaders: APIGatewayProxyEvent["multiValueHeaders"],
      ): APIGatewayProxyEvent => ({
        httpMethod: "GET",
        path: "/",
        headers,
        multiValueHeaders,
        body: null,
        isBase64Encoded: false,
        multiValueQueryStringParameters: null,
        queryStringParameters: null,
        pathParameters: null,
        stageVariables: null,
        requestContext: { identity: { sourceIp: "10.0.0.3" } } as any,
        resource: "",
      });

      // h3js/srvx#313: `headers` only carries the last value of each repeated header.
      const repeated = v1Event(
        {
          Host: "api.example.com",
          Accept: "application/json",
          "X-Forwarded-For": "10.0.0.2",
        },
        {
          Host: ["api.example.com"],
          Accept: ["text/html", "application/json"],
          "X-Forwarded-For": ["10.0.0.1", "10.0.0.2"],
        },
      );

      test("keeps every value of a repeated header", () => {
        const request = awsRequest(repeated, createMockContext());

        expect(request.headers.get("accept")).toBe("text/html, application/json");
        expect(request.headers.get("x-forwarded-for")).toBe("10.0.0.1, 10.0.0.2");
        expect(new URL(request.url).host).toBe("api.example.com");
      });

      test("resolves request.ip across the merged X-Forwarded-For chain", () => {
        expect(awsRequest(repeated, createMockContext(), true).ip).toBe("10.0.0.1");
        expect(awsRequest(repeated, createMockContext(), ["10.0.0.3"]).ip).toBe("10.0.0.2");
      });

      test("fills in keys only present in headers, case-insensitively", () => {
        const request = awsRequest(
          v1Event(
            { host: "api.example.com", "X-Only-Flat": "flat", accept: "application/json" },
            { Accept: ["text/html", "application/json"] },
          ),
          createMockContext(),
        );

        expect(request.headers.get("x-only-flat")).toBe("flat");
        expect(request.headers.get("host")).toBe("api.example.com");
        expect(request.headers.get("accept")).toBe("text/html, application/json");
      });

      test("uses the last value of a repeated Host for the URL", () => {
        const request = awsRequest(
          v1Event({ Host: "b.example.com" }, { Host: ["a.example.com", "b.example.com"] }),
          createMockContext(),
        );

        expect(new URL(request.url).host).toBe("b.example.com");
      });
    });

    describe("ALB (`requestContext.elb`)", () => {
      const requestContext = {
        elb: {
          targetGroupArn:
            "arn:aws:elasticloadbalancing:us-east-2:123456789012:targetgroup/lambda-279XGJDqGZ5rsrHC2Fjr/49e9d65c45c6791a",
        },
      };

      const albEvent = (overrides: Partial<ALBEvent> = {}): ALBEvent => ({
        requestContext,
        httpMethod: "GET",
        path: "/lambda",
        headers: { host: "lb.elb.amazonaws.com" },
        body: null,
        isBase64Encoded: false,
        ...overrides,
      });

      describe("query", () => {
        const searchOf = (overrides: Partial<ALBEvent>) =>
          new URL(awsRequest(albEvent(overrides), createMockContext()).url).search;

        // ALB passes keys and values still percent-encoded (h3js/srvx#314).
        test("keeps single-value params as they arrived on the wire", () => {
          const event = albEvent({
            queryStringParameters: { q: "a%20b", "x%5B%5D": "1", plus: "a+b", amp: "%26" },
          });
          const url = new URL(awsRequest(event, createMockContext()).url);

          expect(url.search).toBe("?q=a%20b&x%5B%5D=1&plus=a+b&amp=%26");
          expect(url.searchParams.get("q")).toBe("a b");
          expect(url.searchParams.get("x[]")).toBe("1");
          expect(url.searchParams.get("plus")).toBe("a b");
          expect(url.searchParams.get("amp")).toBe("&");
        });

        test("expands multi-value params with repeated keys", () => {
          expect(
            searchOf({
              headers: undefined,
              multiValueHeaders: { host: ["lb.elb.amazonaws.com"] },
              multiValueQueryStringParameters: { tag: ["a%2Cb", "c"], q: ["x%20y"] },
            }),
          ).toBe("?tag=a%2Cb&tag=c&q=x%20y");
        });

        test("keeps a valueless param bare, and an empty-named one with `=`", () => {
          expect(searchOf({ queryStringParameters: { foo: "", page: "1" } })).toBe("?foo&page=1");
          expect(searchOf({ queryStringParameters: { a: "1", "": "" } })).toBe("?a=1&=");
        });

        test("emits no query for empty params", () => {
          expect(searchOf({ queryStringParameters: {} })).toBe("");
          expect(searchOf({ multiValueQueryStringParameters: {} })).toBe("");
        });

        test("cannot end the query early with a raw `#`", () => {
          const url = new URL(
            awsRequest(
              albEvent({ queryStringParameters: { a: "1#2", b: "3" } }),
              createMockContext(),
            ).url,
          );

          expect(url.hash).toBe("");
          expect(url.searchParams.get("a")).toBe("1#2");
          expect(url.searchParams.get("b")).toBe("3");
        });
      });

      describe("request.ip", () => {
        const ipOf = (xff: string | undefined, trustProxy?: TrustProxyOption) =>
          awsRequest(
            albEvent({
              headers: {
                host: "lb.elb.amazonaws.com",
                ...(xff === undefined ? {} : { "x-forwarded-for": xff }),
              },
            }),
            createMockContext(),
            trustProxy,
          ).ip;

        // ALB appends the address it saw as the last entry (default `append` mode).
        test("is the last X-Forwarded-For entry by default", () => {
          expect(ipOf("72.12.164.125")).toBe("72.12.164.125");
          expect(ipOf("1.1.1.1, 2.2.2.2")).toBe("2.2.2.2");
        });

        test("walks further left only through trusted hops", () => {
          expect(ipOf("1.1.1.1, 2.2.2.2", ["2.2.2.2"])).toBe("1.1.1.1");
          expect(ipOf("1.1.1.1, 2.2.2.2", ["3.3.3.3"])).toBe("2.2.2.2");
          expect(ipOf("1.1.1.1, 2.2.2.2, 3.3.3.3", ["3.3.3.3", "2.2.2.2"])).toBe("1.1.1.1");
          expect(ipOf("1.1.1.1, 2.2.2.2", true)).toBe("1.1.1.1");
        });

        test("only honours X-Forwarded-Proto from a trusted peer", () => {
          const urlOf = (trustProxy?: TrustProxyOption) =>
            new URL(
              awsRequest(
                albEvent({
                  headers: {
                    host: "lb.elb.amazonaws.com",
                    "x-forwarded-for": "1.1.1.1",
                    "x-forwarded-proto": "http",
                  },
                }),
                createMockContext(),
                trustProxy,
              ).url,
            );

          expect(urlOf().protocol).toBe("https:");
          expect(urlOf(["1.1.1.1"]).protocol).toBe("http:");
        });

        test("strips the client port ALB adds with `xff_client_port`", () => {
          expect(ipOf("1.2.3.4:8080")).toBe("1.2.3.4");
          expect(ipOf("[2001:db8::1]:8080")).toBe("2001:db8::1");
          expect(ipOf("2001:db8::1")).toBe("2001:db8::1");
          expect(ipOf("::ffff:1.2.3.4")).toBe("::ffff:1.2.3.4");
          expect(ipOf("1.1.1.1, 2.2.2.2:443", ["2.2.2.2"])).toBe("1.1.1.1");
        });

        test("is undefined without X-Forwarded-For (health checks)", () => {
          expect(ipOf(undefined)).toBeUndefined();
          expect(ipOf(undefined, true)).toBeUndefined();
          expect(ipOf("")).toBeUndefined();
        });

        test("reads the chain across multi-value X-Forwarded-For lines", () => {
          const ipOfLines = (trustProxy?: TrustProxyOption) =>
            awsRequest(
              albEvent({
                headers: undefined,
                multiValueHeaders: {
                  host: ["lb.elb.amazonaws.com"],
                  "x-forwarded-for": ["1.1.1.1, 2.2.2.2", "3.3.3.3"],
                },
              }),
              createMockContext(),
              trustProxy,
            ).ip;

          expect(ipOfLines()).toBe("3.3.3.3");
          expect(ipOfLines(["3.3.3.3"])).toBe("2.2.2.2");
          expect(ipOfLines(true)).toBe("1.1.1.1");
        });
      });

      test("multi-value mode (no `headers` field) does not throw", () => {
        const event: ALBEvent = {
          requestContext,
          httpMethod: "GET",
          path: "/lambda",
          multiValueQueryStringParameters: {},
          multiValueHeaders: {
            accept: ["*/*"],
            cookie: ["name1=value1", "name2=value2"],
            host: ["alb-c-LoadB-14POFKYCLBNSF-1815800096.eu-central-1.elb.amazonaws.com"],
            "user-agent": ["curl/7.79.1"],
            "x-amzn-trace-id": ["Root=1-62fa9327-21cdd4da4c6db451490a5fb7"],
            "x-forwarded-for": ["123.123.123.123"],
            "x-forwarded-port": ["80"],
            "x-forwarded-proto": ["http"],
          },
          body: "Test",
          isBase64Encoded: false,
        };

        const request = awsRequest(event, createMockContext(), true);
        const url = new URL(request.url);

        expect(url.host).toBe(
          "alb-c-LoadB-14POFKYCLBNSF-1815800096.eu-central-1.elb.amazonaws.com".toLowerCase(),
        );
        expect(url.protocol).toBe("http:");
        expect(url.pathname).toBe("/lambda");
        expect(request.headers.get("user-agent")).toBe("curl/7.79.1");
        // Two `Cookie` lines must form one cookie-string, not a `, ` list.
        expect(request.headers.get("cookie")).toBe("name1=value1; name2=value2");
      });

      // The AWS docs sample is a GET with `body: "Test"`, which `new Request()`
      // rejects outright.
      test("drops the body of a GET/HEAD instead of throwing", () => {
        for (const httpMethod of ["GET", "HEAD", "get"]) {
          for (const isBase64Encoded of [false, true]) {
            const request = awsRequest(
              albEvent({ httpMethod, body: "Test", isBase64Encoded }),
              createMockContext(),
            );
            expect(request.method).toBe(httpMethod.toUpperCase());
            expect(request.body).toBeNull();
          }
        }
      });

      test("keeps the body of other methods", async () => {
        const request = awsRequest(
          albEvent({ httpMethod: "POST", body: "Test" }),
          createMockContext(),
        );
        expect(await request.text()).toBe("Test");
      });

      test("health check event does not throw", () => {
        const event: ALBEvent = {
          requestContext,
          httpMethod: "GET",
          path: "/",
          queryStringParameters: {},
          headers: { "user-agent": "ELB-HealthChecker/2.0" },
          body: "",
          isBase64Encoded: false,
        };

        const request = awsRequest(event, createMockContext());

        expect(request.method).toBe("GET");
        expect(request.headers.get("user-agent")).toBe("ELB-HealthChecker/2.0");
        expect(request.body).toBeNull();
      });
    });

    test("should handle path parameters in URL construction", () => {
      const v1Event: APIGatewayProxyEvent = {
        httpMethod: "GET",
        path: "/api/users/123",
        headers: { host: "api.example.com" },
        body: null,
        isBase64Encoded: false,
        multiValueHeaders: {},
        multiValueQueryStringParameters: {},
        pathParameters: { id: "123" },
        stageVariables: null,
        requestContext: {} as any,
        resource: "",
        queryStringParameters: null,
      };

      const request = awsRequest(v1Event, createMockContext());

      expect(request.url).toContain("/api/users/123");
    });

    // -- URL origin hardening --
    // The gateway path and the `Host` header are client-controlled and must
    // never be able to move `request.url` off the real origin (or throw out of
    // `awsRequest`, which runs before the error middleware).

    const v1EventWith = (event: Partial<APIGatewayProxyEvent>): APIGatewayProxyEvent =>
      ({
        httpMethod: "GET",
        path: "/api/users",
        body: null,
        isBase64Encoded: false,
        multiValueHeaders: {},
        multiValueQueryStringParameters: {},
        pathParameters: null,
        stageVariables: null,
        resource: "",
        queryStringParameters: null,
        ...event,
        headers: { host: "api.example.com", ...event.headers },
        requestContext: { domainName: "api.example.com", ...event.requestContext } as any,
      }) as APIGatewayProxyEvent;

    const v2EventWith = (event: Partial<APIGatewayProxyEventV2>): APIGatewayProxyEventV2 =>
      ({
        version: "2.0",
        rawPath: "/api/users",
        rawQueryString: "",
        body: undefined,
        isBase64Encoded: false,
        routeKey: "$default",
        ...event,
        headers: { host: "api.example.com", ...event.headers },
        requestContext: {
          domainName: "api.example.com",
          http: { method: "GET" },
          ...event.requestContext,
        } as any,
      }) as APIGatewayProxyEventV2;

    test("drops a GET body on API Gateway events too", () => {
      const v1 = awsRequest(v1EventWith({ body: "Test" }), createMockContext());
      const v2 = awsRequest(v2EventWith({ body: "Test" }), createMockContext());
      expect(v1.body).toBeNull();
      expect(v2.body).toBeNull();
    });

    // [rawPath/path, resulting pathname]
    const hostilePaths: [string, string][] = [
      ["//evil.com/admin", "//evil.com/admin"],
      ["///evil.com/x", "///evil.com/x"],
      ["/\\evil.com/admin", "//evil.com/admin"],
      ["//evil.com:8080/x", "//evil.com:8080/x"],
      ["//user:pw@evil.com/x", "//user:pw@evil.com/x"],
      ["https://evil.com/x", "/https://evil.com/x"],
      ["javascript:alert(1)", "/javascript:alert(1)"],
    ];

    test.each(hostilePaths)(
      "client path %j cannot override the URL authority (v2 rawPath)",
      (rawPath, pathname) => {
        const request = awsRequest(v2EventWith({ rawPath }), createMockContext());
        const url = new URL(request.url);

        expect(url.host).toBe("api.example.com");
        expect(url.origin).toBe("https://api.example.com");
        // The path is preserved verbatim (`//` runs are not collapsed) so the
        // routed pathname keeps matching what the gateway/WAF authorized,
        // matching the Node adapter.
        expect(url.pathname).toBe(pathname);
        expect(url.username).toBe("");
        expect(url.password).toBe("");
      },
    );

    test.each(hostilePaths)(
      "client path %j cannot override the URL authority (v1 path)",
      (path, pathname) => {
        const request = awsRequest(v1EventWith({ path }), createMockContext());
        const url = new URL(request.url);

        expect(url.host).toBe("api.example.com");
        expect(url.origin).toBe("https://api.example.com");
        expect(url.pathname).toBe(pathname);
      },
    );

    test("a path with userinfo no longer fails the invocation", async () => {
      const fetchHandler = vi.fn().mockResolvedValue(new Response("ok"));

      await expect(
        handleLambdaEvent(
          fetchHandler,
          v2EventWith({ rawPath: "//user:pw@evil.com/x" }),
          createMockContext(),
        ),
      ).resolves.toMatchObject({ statusCode: 200 });

      const request = fetchHandler.mock.calls[0][0] as Request;
      expect(new URL(request.url).host).toBe("api.example.com");
    });

    test.each([
      "bad host",
      "a.com/foo?",
      "api.example.com:3000/zzz",
      "evil.com:99999999",
      "evil.com:99999",
      "evil.com:65536",
      "[::1]:99999",
      "256.0.0.1",
      "foo.123",
      "[::::]",
    ])("malformed Host %j becomes `_invalid_` without throwing", (host) => {
      const request = awsRequest(
        v2EventWith({ rawPath: "/x", headers: { host } }),
        createMockContext(),
      );

      expect(new URL(request.url).host).toBe("_invalid_");
    });

    test("a malformed Host does not fail the invocation", async () => {
      const fetchHandler = vi.fn().mockResolvedValue(new Response("ok"));

      await expect(
        handleLambdaEvent(
          fetchHandler,
          v2EventWith({ rawPath: "/x", headers: { host: "bad host" } }),
          createMockContext(),
        ),
      ).resolves.toMatchObject({ statusCode: 200 });
    });

    test("a well-formed Host is still honored", () => {
      const request = awsRequest(
        v2EventWith({ rawPath: "/x", headers: { host: "api.example.com:3000" } }),
        createMockContext(),
      );

      expect(new URL(request.url).host).toBe("api.example.com:3000");
    });

    test("invalid X-Forwarded-Host is ignored even when the proxy is trusted", () => {
      const request = awsRequest(
        v2EventWith({
          rawPath: "/x",
          headers: { host: "real.example.com", "x-forwarded-host": "evil.com/p?" },
        }),
        createMockContext(),
        true,
      );

      expect(new URL(request.url).host).toBe("real.example.com");
    });

    test("missing Host falls back to domainName, then to `_invalid_`", () => {
      const withDomainName = awsRequest(
        v2EventWith({ rawPath: "/x", headers: {} as any, requestContext: {} as any }),
        createMockContext(),
      );
      expect(new URL(withDomainName.url).host).toBe("api.example.com");

      const withoutAnyHost = awsRequest(
        {
          rawPath: "/x",
          rawQueryString: "",
          headers: {},
          requestContext: { http: { method: "GET" } },
        } as any,
        createMockContext(),
      );
      expect(new URL(withoutAnyHost.url).host).toBe("_invalid_");
    });

    test("a missing path falls back to `/` instead of `/undefined`", () => {
      const request = awsRequest(
        { headers: { host: "api.example.com" }, requestContext: {} } as any,
        createMockContext(),
      );

      expect(request.url).toBe("https://api.example.com/");
    });

    test("benign paths and queries are unchanged", () => {
      const request = awsRequest(
        v2EventWith({ rawPath: "/api/users", rawQueryString: "page=1&limit=10" }),
        createMockContext(),
      );

      expect(request.url).toBe("https://api.example.com/api/users?page=1&limit=10");
    });

    // v1/ALB events only expose the parsed `queryStringParameters`, so the raw
    // query has to be rebuilt. `?foo` must not turn into `?foo=`: anything
    // reading the raw URL (route rules, cache keys, canonical URLs, a signature
    // over the query) sees a different string.
    describe("v1 query reconstruction", () => {
      const v1QueryEvent = (
        queryStringParameters: Record<string, unknown> | null,
        multiValueQueryStringParameters?: Record<string, unknown>,
      ) =>
        ({
          httpMethod: "GET",
          path: "/x",
          headers: { host: "api.example.com" },
          body: null,
          isBase64Encoded: false,
          multiValueHeaders: {},
          multiValueQueryStringParameters,
          pathParameters: null,
          stageVariables: null,
          requestContext: {} as any,
          resource: "",
          queryStringParameters,
        }) as unknown as APIGatewayProxyEvent;

      const urlOf = (event: APIGatewayProxyEvent) =>
        awsRequest(event, createMockContext()).url.replace("https://api.example.com", "");

      test("keeps a valueless param bare", () => {
        expect(urlOf(v1QueryEvent({ foo: "" }))).toBe("/x?foo");
      });

      test("keeps valueless and valued params side by side", () => {
        expect(urlOf(v1QueryEvent({ foo: "", page: "1" }))).toBe("/x?foo&page=1");
      });

      test("keeps a null value bare instead of dropping the key", () => {
        expect(urlOf(v1QueryEvent({ foo: null }))).toBe("/x?foo");
      });

      test("preserves valued params and their escaping", () => {
        expect(urlOf(v1QueryEvent({ q: "a b", "&": "=" }))).toBe("/x?q=a+b&%26=%3D");
      });

      test("expands multi-value params, bare entries included", () => {
        expect(urlOf(v1QueryEvent({ tag: "b" }, { tag: ["a", "", "b"] }))).toBe(
          "/x?tag=a&tag&tag=b",
        );
      });

      test("keeps an empty-named param rather than erasing it", () => {
        // `?a=1&=` parses to `{ a: "1", "": "" }`; stripping the `=` off a bare
        // `=` would drop the parameter instead of preserving it.
        expect(urlOf(v1QueryEvent({ a: "1", "": "" }))).toBe("/x?a=1&=");
      });

      test("emits no query at all when there are no params", () => {
        expect(urlOf(v1QueryEvent(null))).toBe("/x");
      });
    });
  });

  describe("awsResponseHeaders", () => {
    test("should convert Response headers to AWS format", () => {
      const headers = new MockHeaders({
        "Content-Type": "application/json",
        "Cache-Control": "no-cache",
        "X-Custom-Header": "custom-value",
      });

      const responseMock = new Response('{"message": "success"}', {
        status: 200,
        headers,
      });

      const response = awsResponseHeaders(responseMock);

      expect(response.headers).toEqual({
        "content-type": "application/json",
        "cache-control": "no-cache",
        "x-custom-header": "custom-value",
      });
      expect(response.cookies).toBeUndefined();
      expect(response.multiValueHeaders).toBeUndefined();
    });

    test("preserves zero and empty header values", () => {
      const response = new Response(null, {
        headers: { "content-length": "0", "x-empty": "" },
      });
      expect(awsResponseHeaders(response).headers).toEqual({
        "content-length": "0",
        "x-empty": "",
      });
    });

    test("should handle cookies for API Gateway compatibility", () => {
      const headers = new MockHeaders({
        "Content-Type": "application/json",
      });
      headers.setCookie("sessionId=abc123; HttpOnly; Secure");
      headers.setCookie("theme=dark; Path=/");

      const response = new Response('{"message": "success"}', {
        status: 200,
        headers,
      });

      // Replace the response.headers with our MockHeaders instance
      Object.defineProperty(response, "headers", {
        value: headers,
        writable: true,
        configurable: true,
      });

      // Verify the mock is working
      expect(headers.getSetCookie()).toEqual([
        "sessionId=abc123; HttpOnly; Secure",
        "theme=dark; Path=/",
      ]);

      const awsResponse = awsResponseHeaders(response);

      // v1: `multiValueHeaders` only, see the "malformed proxy response" tests below.
      expect(awsResponse.cookies).toBeUndefined();
      expect(awsResponse.multiValueHeaders).toEqual({
        "set-cookie": ["sessionId=abc123; HttpOnly; Secure", "theme=dark; Path=/"],
      });
    });

    // API Gateway REST (v1) and ALB accept only `statusCode`, `headers`,
    // `multiValueHeaders`, `body` and `isBase64Encoded`. Any extra top-level
    // key fails the invocation with a 502 "Malformed Lambda proxy response",
    // and `cookies` is a payload 2.0 field. See unjs/nitro#504.
    test("should not put the v2-only `cookies` field on a v1 result", () => {
      const response = new Response("{}", {
        status: 200,
        headers: [["set-cookie", "a=1"]],
      });

      const v1Event = {
        httpMethod: "GET",
        path: "/x",
        headers: {},
        requestContext: {},
      } as unknown as APIGatewayProxyEvent;

      for (const awsResponse of [
        awsResponseHeaders(response),
        awsResponseHeaders(response, v1Event),
      ]) {
        expect(Object.keys(awsResponse).sort()).toEqual(["headers", "multiValueHeaders"]);
        expect(awsResponse.multiValueHeaders).toEqual({ "set-cookie": ["a=1"] });
      }
    });

    // ALB reads `multiValueHeaders` only when the target group has multi-value
    // headers enabled, and `headers` otherwise. The same setting renames the
    // request fields, so `multiValueHeaders` on the event is what tells the two
    // configurations apart.
    describe("ALB (`requestContext.elb`)", () => {
      const albEvent = (multiValue: boolean) =>
        ({
          httpMethod: "GET",
          path: "/",
          headers: { host: "lb.elb.amazonaws.com" },
          body: null,
          isBase64Encoded: false,
          ...(multiValue
            ? { multiValueHeaders: { host: ["lb.elb.amazonaws.com"] } }
            : { queryStringParameters: {} }),
          requestContext: {
            elb: { targetGroupArn: "arn:aws:elasticloadbalancing:us-east-1:0:targetgroup/tg/1" },
          },
        }) as unknown as APIGatewayProxyEvent;

      const responseWith = (...cookies: string[]) =>
        new Response("{}", {
          status: 200,
          headers: [
            ["content-type", "application/json"],
            ...cookies.map((cookie) => ["set-cookie", cookie] as [string, string]),
          ],
        });

      test("keeps a single set-cookie in the flat record when multi-value is off", () => {
        const awsResponse = awsResponseHeaders(responseWith("a=1; Path=/"), albEvent(false));

        // `multiValueHeaders` would be ignored by this target group, so the flat
        // record is the only way the cookie reaches the client.
        expect(Object.keys(awsResponse).sort()).toEqual(["headers"]);
        expect(awsResponse.headers?.["set-cookie"]).toBe("a=1; Path=/");
        expect(awsResponse.headers?.["content-type"]).toBe("application/json");
      });

      test("keeps the last cookie when multi-value is off, matching ALB's own last-wins rule", () => {
        const awsResponse = awsResponseHeaders(responseWith("a=1", "b=2"), albEvent(false));

        expect(awsResponse.headers?.["set-cookie"]).toBe("b=2");
        expect(awsResponse.cookies).toBeUndefined();
        expect(awsResponse.multiValueHeaders).toBeUndefined();
      });

      // A multi-value target group ignores the flat `headers` record, so every
      // header (not only `set-cookie`) has to go into `multiValueHeaders`.
      test("returns every header in multiValueHeaders when the event carries them", () => {
        const awsResponse = awsResponseHeaders(responseWith("a=1", "b=2"), albEvent(true));

        expect(Object.keys(awsResponse)).toEqual(["multiValueHeaders"]);
        expect(awsResponse.multiValueHeaders).toEqual({
          "content-type": ["application/json"],
          "set-cookie": ["a=1", "b=2"],
        });
      });

      test("returns multiValueHeaders for cookie-less multi-value responses too", () => {
        const awsResponse = awsResponseHeaders(
          new Response("{}", { headers: { "content-type": "application/json", "x-a": "1" } }),
          albEvent(true),
        );

        expect(Object.keys(awsResponse)).toEqual(["multiValueHeaders"]);
        expect(awsResponse.multiValueHeaders).toEqual({
          "content-type": ["application/json"],
          "x-a": ["1"],
        });
      });

      test("leaves cookie-less single-value ALB responses untouched", () => {
        const awsResponse = awsResponseHeaders(new Response("{}"), albEvent(false));

        expect(awsResponse.headers?.["set-cookie"]).toBeUndefined();
        expect(Object.keys(awsResponse).sort()).toEqual(["headers"]);
      });
    });

    test("should not put the v1-only `multiValueHeaders` field on a v2 result", () => {
      const response = new Response("{}", {
        status: 200,
        headers: [["set-cookie", "a=1"]],
      });

      const fromVersion = awsResponseHeaders(response, {
        version: "2.0",
      } as APIGatewayProxyEventV2);
      const fromRequestContext = awsResponseHeaders(response, {
        requestContext: { http: { method: "GET" } },
      } as APIGatewayProxyEventV2);

      for (const awsResponse of [fromVersion, fromRequestContext]) {
        expect(Object.keys(awsResponse).sort()).toEqual(["cookies", "headers"]);
        expect(awsResponse.cookies).toEqual(["a=1"]);
      }
    });

    // `Headers` iteration yields one entry per `set-cookie`, so a flat record
    // keeps only the last one - and AWS applies `headers` on top of
    // `cookies`/`multiValueHeaders`, sending that last cookie twice.
    test("should not leak set-cookie into the flat headers record", () => {
      const response = new Response("{}", {
        status: 200,
        headers: [
          ["content-type", "application/json"],
          ["set-cookie", "a=1; Path=/"],
          ["set-cookie", "b=2; HttpOnly"],
        ],
      });

      const v1 = awsResponseHeaders(response);
      expect(v1.headers?.["set-cookie"]).toBeUndefined();
      expect(v1.headers?.["content-type"]).toBe("application/json");
      expect(v1.multiValueHeaders).toEqual({ "set-cookie": ["a=1; Path=/", "b=2; HttpOnly"] });

      const v2 = awsResponseHeaders(response, { version: "2.0" } as APIGatewayProxyEventV2);
      expect(v2.headers?.["set-cookie"]).toBeUndefined();
      expect(v2.cookies).toEqual(["a=1; Path=/", "b=2; HttpOnly"]);
      expect(v2.multiValueHeaders).toBeUndefined();
    });

    test("should keep a single set-cookie out of the flat record too", () => {
      const response = new Response("{}", { status: 200, headers: [["set-cookie", "a=1"]] });

      const awsResponse = awsResponseHeaders(response, {
        version: "2.0",
      } as APIGatewayProxyEventV2);

      expect(awsResponse.headers?.["set-cookie"]).toBeUndefined();
      expect(awsResponse.cookies).toEqual(["a=1"]);
    });

    test("should handle array headers by joining with commas", () => {
      const headers = new MockHeaders();
      headers.set("Accept", "application/json");
      headers.append("Accept", "text/html");
      headers.append("Accept", "text/plain");

      const response = new Response("content", {
        status: 200,
        headers,
      });

      const awsResponse = awsResponseHeaders(response);

      expect(awsResponse.headers?.accept).toBe("application/json, text/html, text/plain");
    });

    test("should handle null/undefined header values", () => {
      const headers = new MockHeaders({
        "Valid-Header": "valid-value",
        "Null-Header": null as any,
        "Undefined-Header": undefined as any,
      });

      const response = new Response("content", {
        status: 200,
        headers,
      });

      const awsResponse = awsResponseHeaders(response);

      expect(awsResponse.headers?.["valid-header"]).toBe("valid-value");
      expect(awsResponse.headers?.["null-header"]).toBe("null");
      expect(awsResponse.headers?.["undefined-header"]).toBe("undefined");
    });

    test("should throw error for invalid response", () => {
      expect(() => {
        awsResponseHeaders(null as any);
      }).toThrow();

      expect(() => {
        awsResponseHeaders(undefined as any);
      }).toThrow();
    });

    test("should handle response without headers", () => {
      const response = new Response("content", { status: 200 });

      // Mock the headers property to be null
      Object.defineProperty(response, "headers", {
        value: null,
        writable: true,
      });

      expect(() => awsResponseHeaders(response)).toThrow();
    });
  });

  describe("awsResponseBody", () => {
    test("should convert text response to UTF-8 string", async () => {
      const response = new Response("Hello, World!", {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      });

      const awsBody = await awsResponseBody(response);

      expect(awsBody.body).toBe("Hello, World!");
      expect(awsBody.isBase64Encoded).toBe(false);
    });

    test("should convert JSON response to UTF-8 string", async () => {
      const jsonData = { message: "success", data: { id: 1, name: "John" } };
      const response = new Response(JSON.stringify(jsonData), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

      const awsBody = await awsResponseBody(response);

      expect(awsBody.body).toBe(JSON.stringify(jsonData));
      expect(awsBody.isBase64Encoded).toBe(false);
    });

    test("should convert binary response to base64", async () => {
      const binaryData = Buffer.from("Hello, Binary World!");
      const response = new Response(binaryData, {
        status: 200,
        headers: { "Content-Type": "application/octet-stream" },
      });

      const awsBody = await awsResponseBody(response);

      expect(awsBody.body).toBe(binaryData.toString("base64"));
      expect(awsBody.isBase64Encoded).toBe(true);
    });

    test("should handle empty response body", async () => {
      const response = new Response(null, { status: 204 });

      const awsBody = await awsResponseBody(response);

      expect(awsBody.body).toBe("");
      expect(awsBody.isBase64Encoded).toBe(false);
    });

    test("should handle response without body", async () => {
      const response = new Response(undefined, { status: 204 });

      const awsBody = await awsResponseBody(response);

      expect(awsBody.body).toBe("");
      expect(awsBody.isBase64Encoded).toBe(false);
    });

    test("should identify binary content types correctly", async () => {
      const binaryContentTypes = [
        "application/octet-stream",
        "image/png",
        "image/jpeg",
        "application/pdf",
        "video/mp4",
        "audio/mpeg",
      ];

      const binaryData = Buffer.from("binary content");

      for (const contentType of binaryContentTypes) {
        const response = new Response(binaryData, {
          status: 200,
          headers: { "Content-Type": contentType },
        });

        const awsBody = await awsResponseBody(response);

        expect(awsBody.body).toBe(binaryData.toString("base64"));
        expect(awsBody.isBase64Encoded).toBe(true);
      }
    });

    test("should not treat a charset/boundary parameter as the MIME type", async () => {
      // `; charset=utf-8` and a boundary containing `utf8` used to match the
      // content type as text, so the payload was UTF-8 decoded and every
      // invalid byte was replaced with U+FFFD — unrecoverable.
      const binaryData = Buffer.from([0xff, 0xfe, 0x00, 0x80, 0x01]);

      for (const contentType of [
        "application/octet-stream; charset=utf-8",
        "multipart/form-data; boundary=--utf8x",
      ]) {
        const response = new Response(binaryData, {
          status: 200,
          headers: { "Content-Type": contentType },
        });

        const awsBody = await awsResponseBody(response);

        expect(awsBody.isBase64Encoded).toBe(true);
        expect(Buffer.from(awsBody.body, "base64")).toEqual(binaryData);
      }
    });

    test("should treat +json/+xml structured syntax suffixes as text", async () => {
      const content = '<svg xmlns="http://www.w3.org/2000/svg" />';

      for (const contentType of [
        "image/svg+xml",
        "application/xhtml+xml",
        "application/ld+json",
        "application/manifest+json; charset=utf-8",
      ]) {
        const response = new Response(content, {
          status: 200,
          headers: { "Content-Type": contentType },
        });

        const awsBody = await awsResponseBody(response);

        expect(awsBody.body).toBe(content);
        expect(awsBody.isBase64Encoded).toBe(false);
      }
    });

    test("should keep binary types with a `+` suffix binary", async () => {
      const binaryData = Buffer.from([0x00, 0x61, 0x73, 0x6d]);
      const response = new Response(binaryData, {
        status: 200,
        headers: { "Content-Type": "application/wasm" },
      });

      const awsBody = await awsResponseBody(response);

      expect(awsBody.isBase64Encoded).toBe(true);
      expect(Buffer.from(awsBody.body, "base64")).toEqual(binaryData);
    });

    test("should still detect text types carrying parameters", async () => {
      const response = new Response("Hello, World!", {
        status: 200,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });

      const awsBody = await awsResponseBody(response);

      expect(awsBody.body).toBe("Hello, World!");
      expect(awsBody.isBase64Encoded).toBe(false);
    });

    test("should handle missing content-type header", async () => {
      const response = new Response("content", { status: 200 });

      const awsBody = await awsResponseBody(response);

      expect(awsBody.body).toBe("content");
      expect(awsBody.isBase64Encoded).toBe(false);
    });

    test("should throw error for invalid response", async () => {
      await expect(awsResponseBody(null as any)).rejects.toThrow();

      await expect(awsResponseBody(undefined as any)).rejects.toThrow();
    });

    test("should handle stream errors gracefully", async () => {
      // Create a response with a problematic body stream
      const response = new Response("content", { status: 200 });

      // Mock the body to throw an error
      const mockBody = {
        pipeTo: vi.fn().mockRejectedValue(new Error("Stream error")),
      };
      Object.defineProperty(response, "body", {
        value: mockBody,
        writable: true,
      });

      await expect(awsResponseBody(response)).rejects.toThrow();
    });

    test("should handle large response bodies", async () => {
      const largeContent = "x".repeat(10_000);
      const response = new Response(largeContent, {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      });

      const awsBody = await awsResponseBody(response);

      expect(awsBody.body).toBe(largeContent);
      expect(awsBody.body.length).toBe(10_000);
    });
  });

  describe("handleLambdaEvent", () => {
    test("should convert AWS event to Response via fetch handler", async () => {
      const fetchHandler = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ message: "success" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

      const event: APIGatewayProxyEvent = {
        httpMethod: "GET",
        path: "/api/test",
        headers: { host: "api.example.com" },
        body: null,
        isBase64Encoded: false,
        multiValueHeaders: {},
        multiValueQueryStringParameters: {},
        pathParameters: null,
        stageVariables: null,
        requestContext: {} as any,
        resource: "",
        queryStringParameters: null,
      };

      const result = (await handleLambdaEvent(
        fetchHandler,
        event,
        createMockContext(),
      )) as APIGatewayProxyResult;

      expect(fetchHandler).toHaveBeenCalledTimes(1);
      expect(result.statusCode).toBe(200);
      expect(result.body).toBe(JSON.stringify({ message: "success" }));
      expect(result.headers?.["content-type"]).toBe("application/json");
    });

    test("should handle POST request with body", async () => {
      const fetchHandler = vi.fn().mockImplementation(async (req: Request) => {
        const body = await req.json();
        return new Response(JSON.stringify({ received: body }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      });

      const event: APIGatewayProxyEvent = {
        httpMethod: "POST",
        path: "/api/users",
        headers: { host: "api.example.com", "content-type": "application/json" },
        body: JSON.stringify({ name: "John" }),
        isBase64Encoded: false,
        multiValueHeaders: {},
        multiValueQueryStringParameters: {},
        pathParameters: null,
        stageVariables: null,
        requestContext: {} as any,
        resource: "",
        queryStringParameters: null,
      };

      const result = (await handleLambdaEvent(
        fetchHandler,
        event,
        createMockContext(),
      )) as APIGatewayProxyResult;

      expect(result.statusCode).toBe(201);
      expect(JSON.parse(result.body)).toEqual({ received: { name: "John" } });
    });

    test("should handle error responses", async () => {
      const fetchHandler = vi.fn().mockResolvedValue(new Response("Not Found", { status: 404 }));

      const event: APIGatewayProxyEvent = {
        httpMethod: "GET",
        path: "/api/missing",
        headers: { host: "api.example.com" },
        body: null,
        isBase64Encoded: false,
        multiValueHeaders: {},
        multiValueQueryStringParameters: {},
        pathParameters: null,
        stageVariables: null,
        requestContext: {} as any,
        resource: "",
        queryStringParameters: null,
      };

      const result = (await handleLambdaEvent(
        fetchHandler,
        event,
        createMockContext(),
      )) as APIGatewayProxyResult;

      expect(result.statusCode).toBe(404);
      expect(result.body).toBe("Not Found");
    });

    test("should handle binary response", async () => {
      const binaryData = Buffer.from("binary content");
      const fetchHandler = vi.fn().mockResolvedValue(
        new Response(binaryData, {
          status: 200,
          headers: { "Content-Type": "application/octet-stream" },
        }),
      );

      const event: APIGatewayProxyEvent = {
        httpMethod: "GET",
        path: "/api/binary",
        headers: { host: "api.example.com" },
        body: null,
        isBase64Encoded: false,
        multiValueHeaders: {},
        multiValueQueryStringParameters: {},
        pathParameters: null,
        stageVariables: null,
        requestContext: {} as any,
        resource: "",
        queryStringParameters: null,
      };

      const result = (await handleLambdaEvent(
        fetchHandler,
        event,
        createMockContext(),
      )) as APIGatewayProxyResult;

      expect(result.statusCode).toBe(200);
      expect(result.isBase64Encoded).toBe(true);
      expect(result.body).toBe(binaryData.toString("base64"));
    });

    test("should handle v2 event format", async () => {
      const fetchHandler = vi.fn().mockResolvedValue(new Response("OK", { status: 200 }));

      const v2Event: APIGatewayProxyEventV2 = {
        version: "2.0",
        routeKey: "GET /api/test",
        rawPath: "/api/test",
        rawQueryString: "",
        headers: { host: "api.example.com" },
        body: undefined,
        isBase64Encoded: false,
        requestContext: {
          http: { method: "GET", path: "/api/test" },
          domainName: "api.example.com",
        } as any,
      };

      const result = (await handleLambdaEvent(
        fetchHandler,
        v2Event,
        createMockContext(),
      )) as APIGatewayProxyResult;

      expect(result.statusCode).toBe(200);
      const request = fetchHandler.mock.calls[0][0] as Request;
      expect(request.method).toBe("GET");
    });

    // The sample events from the AWS docs, typed as DefinitelyTyped `ALBEvent`
    // so passing them in also checks that it is assignable to the handler.
    // https://docs.aws.amazon.com/elasticloadbalancing/latest/application/lambda-functions.html#receive-event-from-load-balancer
    describe("ALB (`requestContext.elb`)", () => {
      const requestContext = {
        elb: {
          targetGroupArn:
            "arn:aws:elasticloadbalancing:us-east-2:123456789012:targetgroup/lambda-279XGJDqGZ5rsrHC2Fjr/49e9d65c45c6791a",
        },
      };

      const echo = async (req: Request) =>
        Response.json({
          method: req.method,
          url: req.url,
          ip: (req as ServerRequest).ip,
          body: req.body ? await req.text() : null,
        });

      test("single-value sample event", async () => {
        const event: ALBEvent = {
          requestContext,
          httpMethod: "GET",
          path: "/lambda",
          queryStringParameters: { query: "1234ABCD" },
          headers: {
            accept:
              "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,image/apng,*/*;q=0.8",
            "accept-encoding": "gzip",
            "accept-language": "en-US,en;q=0.9",
            connection: "keep-alive",
            host: "lambda-alb-123578498.us-east-2.elb.amazonaws.com",
            "upgrade-insecure-requests": "1",
            "user-agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/71.0.3578.98 Safari/537.36",
            "x-amzn-trace-id": "Root=1-5c536348-3d683b8b04734faae651f476",
            "x-forwarded-for": "72.12.164.125",
            "x-forwarded-port": "80",
            "x-forwarded-proto": "http",
            "x-imforwards": "20",
          },
          body: "Test",
          isBase64Encoded: false,
        };

        const result = (await handleLambdaEvent(echo, event, createMockContext())) as ALBResult;

        expect(result.statusCode).toBe(200);
        expect(JSON.parse(result.body!)).toEqual({
          method: "GET",
          url: "https://lambda-alb-123578498.us-east-2.elb.amazonaws.com/lambda?query=1234ABCD",
          ip: "72.12.164.125",
          body: null,
        });
      });

      test("multi-value sample event", async () => {
        const event: ALBEvent = {
          requestContext,
          httpMethod: "GET",
          path: "/lambda",
          multiValueQueryStringParameters: {},
          multiValueHeaders: {
            accept: ["*/*"],
            host: ["alb-c-LoadB-14POFKYCLBNSF-1815800096.eu-central-1.elb.amazonaws.com"],
            "user-agent": ["curl/7.79.1"],
            "x-amzn-trace-id": ["Root=1-62fa9327-21cdd4da4c6db451490a5fb7"],
            "x-forwarded-for": ["123.123.123.123"],
            "x-forwarded-port": ["80"],
            "x-forwarded-proto": ["http"],
          },
          body: "Test",
          isBase64Encoded: false,
        };

        const handler = toLambdaHandler({ fetch: echo });
        const result = (await handler(event, createMockContext())) as ALBResult;

        expect(result.statusCode).toBe(200);
        expect(JSON.parse(result.body!)).toEqual({
          method: "GET",
          url: "https://alb-c-loadb-14pofkyclbnsf-1815800096.eu-central-1.elb.amazonaws.com/lambda",
          ip: "123.123.123.123",
          body: null,
        });
      });

      test("encoded multi-value query and POST body", async () => {
        const event: ALBEvent = {
          requestContext,
          httpMethod: "POST",
          path: "/lambda",
          multiValueQueryStringParameters: { q: ["a%20b", "c%26d"] },
          multiValueHeaders: {
            host: ["lb.elb.amazonaws.com"],
            "content-type": ["text/plain"],
            "x-forwarded-for": ["10.0.0.1, 123.123.123.123:5555"],
          },
          body: Buffer.from("Test").toString("base64"),
          isBase64Encoded: true,
        };

        const result = (await handleLambdaEvent(echo, event, createMockContext())) as ALBResult;
        const seen = JSON.parse(result.body!);

        expect(seen.url).toBe("https://lb.elb.amazonaws.com/lambda?q=a%20b&q=c%26d");
        expect(new URL(seen.url).searchParams.getAll("q")).toEqual(["a b", "c&d"]);
        expect(seen.ip).toBe("123.123.123.123");
        expect(seen.body).toBe("Test");
      });

      // "You must use `multiValueHeaders` if you have enabled multi-value
      // headers and `headers` otherwise", and the result "must include the
      // Base64 encoding status, status code, and headers".
      // https://docs.aws.amazon.com/elasticloadbalancing/latest/application/lambda-functions.html#respond-to-load-balancer
      describe("result shape", () => {
        const multiValueEvent: ALBEvent = {
          requestContext,
          httpMethod: "GET",
          path: "/lambda",
          multiValueQueryStringParameters: {},
          multiValueHeaders: {
            host: ["lb.elb.amazonaws.com"],
            "x-forwarded-for": ["123.123.123.123"],
          },
          body: null,
          isBase64Encoded: false,
        };

        test("multi-value: every header in multiValueHeaders, no flat headers", async () => {
          const fetch = () => {
            const headers = new Headers({ "content-type": "text/plain; charset=utf-8" });
            headers.append("set-cookie", "a=1; Path=/");
            headers.append("set-cookie", "b=2; HttpOnly");
            return new Response("hello", { status: 201, headers });
          };

          const result = (await handleLambdaEvent(
            fetch,
            multiValueEvent,
            createMockContext(),
          )) as ALBResult;

          expect(result).toEqual({
            statusCode: 201,
            multiValueHeaders: {
              "content-type": ["text/plain; charset=utf-8"],
              "set-cookie": ["a=1; Path=/", "b=2; HttpOnly"],
            },
            body: "hello",
            isBase64Encoded: false,
          });
          expect(result).not.toHaveProperty("headers");
        });

        test("multi-value: binary body is base64-encoded", async () => {
          const bytes = Buffer.from([0x00, 0xff, 0x10]);
          const fetch = () =>
            new Response(bytes, { headers: { "content-type": "application/octet-stream" } });

          const result = (await handleLambdaEvent(
            fetch,
            multiValueEvent,
            createMockContext(),
          )) as ALBResult;

          expect(result).toEqual({
            statusCode: 200,
            multiValueHeaders: { "content-type": ["application/octet-stream"] },
            body: bytes.toString("base64"),
            isBase64Encoded: true,
          });
        });

        test("single-value: flat headers with the last cookie", async () => {
          const fetch = () => {
            const headers = new Headers({ "content-type": "text/plain" });
            headers.append("set-cookie", "a=1");
            headers.append("set-cookie", "b=2");
            return new Response("hello", { headers });
          };

          const result = (await handleLambdaEvent(
            fetch,
            {
              requestContext,
              httpMethod: "GET",
              path: "/lambda",
              queryStringParameters: {},
              headers: { host: "lb.elb.amazonaws.com" },
              body: "",
              isBase64Encoded: false,
            } satisfies ALBEvent,
            createMockContext(),
          )) as ALBResult;

          expect(result).toEqual({
            statusCode: 200,
            headers: { "content-type": "text/plain", "set-cookie": "b=2" },
            body: "hello",
            isBase64Encoded: false,
          });
        });
      });
    });
  });

  // #340: `FastResponse` validates headers only once they are read, so a
  // malformed one fails while the adapter builds the result. Answer a bare 500
  // and log the cause, as the Node adapter does, instead of failing the
  // invocation.
  describe("unserializable response", () => {
    const v2Event = {
      version: "2.0",
      rawPath: "/",
      rawQueryString: "",
      headers: { host: "x.test" },
      requestContext: { http: { method: "GET", path: "/" }, domainName: "x.test" },
      isBase64Encoded: false,
    } as unknown as APIGatewayProxyEventV2;

    const badHeader = () => new FastResponse("x", { headers: { "x-bad": "a\nb" } });

    test("handleLambdaEvent answers a bare 500 and logs", async () => {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const result = await handleLambdaEvent(badHeader, v2Event, createMockContext());
        expect(result).toMatchObject({ statusCode: 500, body: "" });
        expect(consoleError).toHaveBeenCalledWith(
          "[srvx] Failed to send response:",
          expect.any(TypeError),
        );
      } finally {
        consoleError.mockRestore();
      }
    });

    test("handleLambdaEventWithStream answers a bare 500 and logs", async () => {
      let metadata: any;
      const writer = { write: vi.fn(), end: vi.fn(), once: vi.fn(), removeListener: vi.fn() };
      (globalThis as any).awslambda = {
        HttpResponseStream: {
          from: (_: unknown, meta: unknown) => {
            metadata = meta;
            return writer;
          },
        },
      };
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await handleLambdaEventWithStream(
          badHeader,
          v2Event,
          {} as AWSLambdaResponseStream,
          createMockContext(),
        );
        expect(metadata.statusCode).toBe(500);
        expect(writer.end).toHaveBeenCalled();
        expect(consoleError).toHaveBeenCalledWith(
          "[srvx] Failed to send response:",
          expect.any(TypeError),
        );
      } finally {
        consoleError.mockRestore();
        delete (globalThis as any).awslambda;
      }
    });
  });

  describe("invokeLambdaHandler", () => {
    test("should convert Request to AWS event and invoke handler", async () => {
      const handler: AWSLambdaHandler = vi.fn().mockResolvedValue({
        statusCode: 200,
        body: JSON.stringify({ message: "success" }),
        headers: { "Content-Type": "application/json" },
      });

      const request = new Request("https://api.example.com/api/test", {
        method: "GET",
      });

      const response = await invokeLambdaHandler(handler, request);

      expect(handler).toHaveBeenCalledTimes(1);
      expect(response).toBeInstanceOf(Response);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ message: "success" });
    });

    test("should handle POST request with body", async () => {
      const handler: AWSLambdaHandler = vi.fn().mockImplementation(async (event) => {
        const body = JSON.parse(event.body || "{}");
        return {
          statusCode: 201,
          body: JSON.stringify({ received: body }),
          headers: { "Content-Type": "application/json" },
        };
      });

      const request = new Request("https://api.example.com/api/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "John" }),
      });

      const response = await invokeLambdaHandler(handler, request);

      expect(response.status).toBe(201);
      expect(await response.json()).toEqual({ received: { name: "John" } });
    });

    test("should pass query parameters", async () => {
      const handler: AWSLambdaHandler = vi.fn().mockImplementation(async (event) => {
        return {
          statusCode: 200,
          body: JSON.stringify({
            page: event.queryStringParameters?.page,
            limit: event.queryStringParameters?.limit,
          }),
          headers: { "Content-Type": "application/json" },
        };
      });

      const request = new Request("https://api.example.com/api/items?page=2&limit=10");

      const response = await invokeLambdaHandler(handler, request);

      expect(await response.json()).toEqual({ page: "2", limit: "10" });
    });

    test("should handle cookies in request", async () => {
      const handler: AWSLambdaHandler = vi.fn().mockImplementation(async (event) => {
        return {
          statusCode: 200,
          body: JSON.stringify({ cookies: event.cookies }),
          headers: { "Content-Type": "application/json" },
        };
      });

      const request = new Request("https://api.example.com/api/test", {
        headers: { Cookie: "sessionId=abc123" },
      });

      const response = await invokeLambdaHandler(handler, request);

      const body = await response.json();
      expect(body.cookies).toContain("sessionId=abc123");
    });

    test("should handle handler returning cookies", async () => {
      const handler: AWSLambdaHandler = vi.fn().mockResolvedValue({
        statusCode: 200,
        body: "OK",
        cookies: ["sessionId=xyz789; HttpOnly", "theme=dark"],
      });

      const request = new Request("https://api.example.com/api/login");

      const response = await invokeLambdaHandler(handler, request);

      expect(response.status).toBe(200);
      expect(response.headers.getSetCookie()).toContain("sessionId=xyz789; HttpOnly");
      expect(response.headers.getSetCookie()).toContain("theme=dark");
    });

    test("should handle binary response from handler", async () => {
      const binaryData = Buffer.from("binary content");
      const handler: AWSLambdaHandler = vi.fn().mockResolvedValue({
        statusCode: 200,
        body: binaryData.toString("base64"),
        isBase64Encoded: true,
        headers: { "Content-Type": "application/octet-stream" },
      });

      const request = new Request("https://api.example.com/api/binary");

      const response = await invokeLambdaHandler(handler, request);

      expect(response.status).toBe(200);
      const arrayBuffer = await response.arrayBuffer();
      expect(Buffer.from(arrayBuffer).toString()).toBe("binary content");
    });

    test("should handle error status codes", async () => {
      const handler: AWSLambdaHandler = vi.fn().mockResolvedValue({
        statusCode: 500,
        body: "Internal Server Error",
      });

      const request = new Request("https://api.example.com/api/error");

      const response = await invokeLambdaHandler(handler, request);

      expect(response.status).toBe(500);
      expect(await response.text()).toBe("Internal Server Error");
    });

    test("should handle null-body status responses (204, 205, 304) with empty string body", async () => {
      for (const statusCode of [204, 205, 304]) {
        const handler: AWSLambdaHandler = vi.fn().mockResolvedValue({
          statusCode,
          headers: { "x-status": String(statusCode) },
          body: "",
        });

        const response = await invokeLambdaHandler(
          handler,
          new Request("https://api.example.com/"),
        );

        expect(response.status).toBe(statusCode);
        expect(response.headers.get("x-status")).toBe(String(statusCode));
        expect(response.body).toBeNull();
      }
    });

    test("should round-trip 204 responses through toLambdaHandler and invokeLambdaHandler", async () => {
      const handler = toLambdaHandler({
        fetch: () => new Response(null, { status: 204, headers: { "x-empty": "1" } }),
      });

      const response = await invokeLambdaHandler(handler, new Request("https://api.example.com/"));

      expect(response.status).toBe(204);
      expect(response.headers.get("x-empty")).toBe("1");
      expect(response.body).toBeNull();
    });

    test("should handle multiValueHeaders from handler (v1)", async () => {
      const handler: AWSLambdaHandler = vi.fn().mockResolvedValue({
        statusCode: 200,
        body: "OK",
        multiValueHeaders: {
          "Set-Cookie": ["a=1", "b=2"],
          "X-Custom": ["value1", "value2"],
        },
      });

      const request = new Request("https://api.example.com/api/test");

      const response = await invokeLambdaHandler(handler, request);

      expect(response.status).toBe(200);
      expect(response.headers.getSetCookie()).toContain("a=1");
      expect(response.headers.getSetCookie()).toContain("b=2");
    });

    test("should handle string response (v2 simple format)", async () => {
      const handler: AWSLambdaHandler = vi.fn().mockResolvedValue("Hello World" as any);

      const request = new Request("https://api.example.com/api/simple");

      const response = await invokeLambdaHandler(handler, request);

      expect(response.status).toBe(200);
      expect(await response.text()).toBe("Hello World");
    });

    test("a `//`-prefixed path round-trips without hijacking the origin", async () => {
      // `requestToAwsEvent` puts `url.pathname` into `rawPath`/`path`, so this
      // reaches the same sink as a real gateway event, with no AWS involvement.
      // Before the fix the handler observed `https://evil.com/x`.
      const observed: string[] = [];
      const handler: AWSLambdaHandler = (event, context) => {
        observed.push(awsRequest(event, context).url);
        return { statusCode: 200, body: "OK" };
      };

      const response = await invokeLambdaHandler(
        handler,
        new Request("http://localhost:3000//evil.com/x"),
      );

      expect(response.status).toBe(200);
      const url = new URL(observed[0]);
      expect(url.host).toBe("localhost");
      expect(url.pathname).toBe("//evil.com/x");
    });
  });

  describe("awsStreamResponse", () => {
    function createMockResponseStream() {
      const chunks: unknown[] = [];
      let metadata: unknown;
      let endCalled = false;
      let drainCallback: (() => void) | null = null;

      const mockWriter = {
        write: vi.fn((chunk: unknown) => {
          chunks.push(chunk);
          return true; // No backpressure by default
        }),
        end: vi.fn(() => {
          endCalled = true;
        }),
        once: vi.fn((event: string, callback: () => void) => {
          if (event === "drain") {
            drainCallback = callback;
          }
        }),
        removeListener: vi.fn(),
      };

      const mockStream = {} as AWSLambdaResponseStream;

      // Mock the awslambda global
      (globalThis as any).awslambda = {
        HttpResponseStream: {
          from: vi.fn((stream: unknown, meta: unknown) => {
            metadata = meta;
            return mockWriter;
          }),
        },
      };

      return {
        mockStream,
        mockWriter,
        getChunks: () => chunks,
        getMetadata: () => metadata,
        isEndCalled: () => endCalled,
        triggerDrain: () => drainCallback?.(),
      };
    }

    afterEach(() => {
      delete (globalThis as any).awslambda;
    });

    test("should stream response body to writer", async () => {
      const { mockStream, mockWriter, getChunks, getMetadata, isEndCalled } =
        createMockResponseStream();

      const response = new Response("Hello, Stream!", {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      });

      await awsStreamResponse(response, mockStream);

      expect(getMetadata()).toMatchObject({
        statusCode: 200,
        headers: expect.objectContaining({
          "content-type": "text/plain",
          "transfer-encoding": "chunked",
        }),
      });
      expect(getChunks().length).toBeGreaterThan(0);
      expect(isEndCalled()).toBe(true);
      expect(mockWriter.end).toHaveBeenCalled();
    });

    // ALB cannot stream, but a multi-value event (no flat `headers` in the
    // metadata) handed here must not crash.
    test("should not crash on an ALB multi-value event", async () => {
      const { mockStream, getMetadata, isEndCalled } = createMockResponseStream();

      const event = {
        requestContext: { elb: { targetGroupArn: "arn:aws:elasticloadbalancing:::tg" } },
        httpMethod: "GET",
        path: "/",
        multiValueHeaders: { host: ["lb.elb.amazonaws.com"] },
        body: null,
        isBase64Encoded: false,
      } satisfies ALBEvent;

      await awsStreamResponse(
        new Response("hi", { headers: { "content-type": "text/plain" } }),
        mockStream,
        event,
      );

      expect(getMetadata()).toEqual({
        statusCode: 200,
        multiValueHeaders: {
          "content-type": ["text/plain"],
          "transfer-encoding": ["chunked"],
        },
      });
      expect(isEndCalled()).toBe(true);
    });

    test("should handle empty response body", async () => {
      const { mockStream, mockWriter, getChunks, isEndCalled } = createMockResponseStream();

      const response = new Response(null, { status: 204 });

      await awsStreamResponse(response, mockStream);

      expect(getChunks()).toEqual([""]);
      expect(isEndCalled()).toBe(true);
      expect(mockWriter.write).toHaveBeenCalledWith("");
      expect(mockWriter.end).toHaveBeenCalled();
    });

    test("should set transfer-encoding to chunked by default", async () => {
      const { mockStream, getMetadata } = createMockResponseStream();

      const response = new Response("content", { status: 200 });

      await awsStreamResponse(response, mockStream);

      expect((getMetadata() as any).headers["transfer-encoding"]).toBe("chunked");
    });

    test("should preserve existing transfer-encoding header", async () => {
      const { mockStream, getMetadata } = createMockResponseStream();

      const response = new Response("content", {
        status: 200,
        headers: { "Transfer-Encoding": "gzip" },
      });

      await awsStreamResponse(response, mockStream);

      expect((getMetadata() as any).headers["transfer-encoding"]).toBe("gzip");
    });

    test("should call writer.end even when streaming fails", async () => {
      const { mockStream, mockWriter } = createMockResponseStream();

      // Create a response with a body that will error during streaming
      const errorStream = new ReadableStream({
        start(controller) {
          controller.error(new Error("Stream error"));
        },
      });

      const response = new Response(errorStream, { status: 200 });

      await expect(awsStreamResponse(response, mockStream)).rejects.toThrow("Stream error");
      expect(mockWriter.end).toHaveBeenCalled();
    });

    test("should handle backpressure from writer", async () => {
      const { mockStream, mockWriter, triggerDrain } = createMockResponseStream();

      let writeCount = 0;
      mockWriter.write.mockImplementation(() => {
        writeCount++;
        // Simulate backpressure on first write
        if (writeCount === 1) {
          // Trigger drain after a microtask
          Promise.resolve().then(() => triggerDrain());
          return false;
        }
        return true;
      });

      const response = new Response("AB", { status: 200 });

      await awsStreamResponse(response, mockStream);

      expect(mockWriter.once).toHaveBeenCalledWith("drain", expect.any(Function));
      expect(mockWriter.end).toHaveBeenCalled();
    });

    test("should pass event to awsResponseHeaders for v2 format", async () => {
      const { mockStream, getMetadata } = createMockResponseStream();

      const headers = new MockHeaders({ "Content-Type": "application/json" });
      headers.setCookie("session=abc");

      const response = new Response("{}", { status: 200, headers });
      Object.defineProperty(response, "headers", { value: headers });

      const v2Event: APIGatewayProxyEventV2 = {
        version: "2.0",
        routeKey: "GET /test",
        rawPath: "/test",
        rawQueryString: "",
        headers: { host: "example.com" },
        isBase64Encoded: false,
        requestContext: { http: { method: "GET", path: "/test" } } as any,
      };

      await awsStreamResponse(response, mockStream, v2Event);

      const metadata = getMetadata() as any;
      expect(metadata.cookies).toEqual(["session=abc"]);
    });

    // `drain` is only emitted by a live stream. If the response stream is torn
    // down while buffered above its high-water mark, waiting on `drain` alone
    // never settles and the invocation hangs until the Lambda timeout.
    describe("backpressure teardown", () => {
      function useWriter(writer: Writable) {
        (globalThis as any).awslambda = {
          HttpResponseStream: { from: () => writer },
        };
        return {} as AWSLambdaResponseStream;
      }

      function stalledWriter() {
        // Never invokes the write callback, so the stream stays backpressured.
        const writer = new Writable({ highWaterMark: 1, write() {} });
        writer.on("error", () => {});
        return writer;
      }

      function chunkedResponse(count = 2) {
        return new Response(
          new ReadableStream({
            start(controller) {
              for (let i = 0; i < count; i++) {
                controller.enqueue(new Uint8Array(64).fill(i));
              }
              controller.close();
            },
          }),
        );
      }

      test("rejects instead of hanging when the stream errors mid-backpressure", async () => {
        const writer = stalledWriter();
        const streaming = awsStreamResponse(chunkedResponse(), useWriter(writer));

        await vi.waitFor(() => expect(writer.listenerCount("drain")).toBe(1));
        writer.destroy(new Error("ECONNRESET"));

        await expect(streaming).rejects.toThrow("ECONNRESET");
        expect(writer.listenerCount("drain")).toBe(0);
        expect(writer.listenerCount("close")).toBe(0);
      });

      test("rejects when the stream closes without an error mid-backpressure", async () => {
        const writer = stalledWriter();
        const streaming = awsStreamResponse(chunkedResponse(), useWriter(writer));

        await vi.waitFor(() => expect(writer.listenerCount("drain")).toBe(1));
        writer.destroy();

        await expect(streaming).rejects.toThrow("Response stream closed before it could drain");
        expect(writer.listenerCount("drain")).toBe(0);
      });

      test("rejects when the stream is already gone before the wait starts", async () => {
        // Destroyed with no error, so `close` has already fired and there is
        // nothing left to wait for and no underlying error to report.
        const writer = new Writable({
          highWaterMark: 1,
          write() {
            this.destroy();
          },
        });

        await expect(awsStreamResponse(chunkedResponse(), useWriter(writer))).rejects.toThrow(
          "Response stream closed before it could drain",
        );
      });

      test("reports the stream's own error when it is already gone", async () => {
        const writer = new Writable({
          highWaterMark: 1,
          write() {
            this.destroy(new Error("ECONNRESET"));
          },
        });
        writer.on("error", () => {});

        // The generic "closed before it could drain" message would hide why.
        await expect(awsStreamResponse(chunkedResponse(), useWriter(writer))).rejects.toThrow(
          "ECONNRESET",
        );
      });

      test("cancels the response body so the source stops producing", async () => {
        const writer = stalledWriter();
        let cancelledWith: unknown;

        const response = new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(64));
              controller.enqueue(new Uint8Array(64));
            },
            cancel(reason) {
              cancelledWith = reason;
            },
          }),
        );

        const streaming = awsStreamResponse(response, useWriter(writer));
        await vi.waitFor(() => expect(writer.listenerCount("drain")).toBe(1));
        writer.destroy(new Error("ECONNRESET"));

        await expect(streaming).rejects.toThrow("ECONNRESET");
        expect((cancelledWith as Error)?.message).toBe("ECONNRESET");
      });

      test("resumes on drain and leaves no listeners behind", async () => {
        const chunks: Buffer[] = [];
        const writer = new Writable({
          highWaterMark: 1,
          write(chunk, _encoding, callback) {
            chunks.push(Buffer.from(chunk));
            // Flush asynchronously so every write is followed by a real `drain`.
            setTimeout(callback, 0);
          },
        });

        const response = new Response(
          new ReadableStream({
            start(controller) {
              const encoder = new TextEncoder();
              controller.enqueue(encoder.encode("chunk-1"));
              controller.enqueue(encoder.encode("chunk-2"));
              controller.enqueue(encoder.encode("chunk-3"));
              controller.close();
            },
          }),
        );

        await awsStreamResponse(response, useWriter(writer));

        expect(Buffer.concat(chunks).toString()).toBe("chunk-1chunk-2chunk-3");
        for (const event of ["drain", "error", "close"]) {
          expect(writer.listenerCount(event)).toBe(0);
        }
      });
    });

    // The prelude metadata headers become the response headers the Function URL
    // puts on the wire. `transfer-encoding: chunked` on a response that never
    // writes a byte promises a chunked body that never arrives: behind
    // CloudFront the client waits until the Lambda timeout, and for a 204 it is
    // illegal outright (RFC 9112 §6.1). Reported downstream as
    // https://github.com/nitrojs/nitro/issues/4417
    describe("bodyless responses", () => {
      function useWriter() {
        const written: Buffer[] = [];
        let metadata: any;
        let finished = 0;

        const writer = new Writable({
          write(chunk, _encoding, callback) {
            written.push(Buffer.from(chunk));
            callback();
          },
        });
        writer.on("finish", () => finished++);

        const writeSpy = vi.spyOn(writer, "write");
        const endSpy = vi.spyOn(writer, "end");

        (globalThis as any).awslambda = {
          HttpResponseStream: {
            from: vi.fn((_stream: unknown, meta: unknown) => {
              metadata = meta;
              return writer;
            }),
          },
        };

        return {
          stream: {} as AWSLambdaResponseStream,
          writeSpy,
          endSpy,
          getMetadata: () => metadata,
          getHeaders: () => metadata.headers as Record<string, string | undefined>,
          getBody: () => Buffer.concat(written).toString(),
          getFinished: () => finished,
        };
      }

      // Hanging is the failure being guarded against, so cap the wait here
      // instead of leaving it to the runner's suite-wide timeout.
      async function completes(streaming: Promise<void>) {
        let timer: ReturnType<typeof setTimeout>;
        const hang = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("stream did not complete")), 1000);
        });
        try {
          await Promise.race([streaming, hang]);
        } finally {
          clearTimeout(timer!);
        }
      }

      function eventFor(method: string): APIGatewayProxyEvent {
        return {
          httpMethod: method,
          path: "/resource",
          headers: { host: "api.example.com" },
          body: null,
          isBase64Encoded: false,
          multiValueHeaders: {},
          multiValueQueryStringParameters: {},
          pathParameters: null,
          stageVariables: null,
          requestContext: {} as any,
          resource: "",
          queryStringParameters: null,
        };
      }

      test("a 204 declares neither a chunked body nor a content-length", async () => {
        const stream = useWriter();

        await completes(awsStreamResponse(new Response(null, { status: 204 }), stream.stream));

        expect(stream.getMetadata().statusCode).toBe(204);
        // RFC 9112 §6.1 (transfer-encoding) and RFC 9110 §8.6 (content-length)
        // both forbid framing headers on a 204.
        expect(stream.getHeaders()["transfer-encoding"]).toBeUndefined();
        expect(stream.getHeaders()["content-length"]).toBeUndefined();
        expect(stream.getBody()).toBe("");
        expect(stream.endSpy).toHaveBeenCalledTimes(1);
        await vi.waitFor(() => expect(stream.getFinished()).toBe(1));
      });

      test("a 304 keeps its validators and the length of the representation", async () => {
        const stream = useWriter();

        const response = new Response(null, {
          status: 304,
          // A 304 carries the header fields the 200 would have sent, so its
          // `content-length` describes the cached representation and must not
          // be rewritten to 0.
          headers: { etag: '"v1"', "content-length": "1234" },
        });

        await completes(awsStreamResponse(response, stream.stream));

        expect(stream.getMetadata().statusCode).toBe(304);
        expect(stream.getHeaders()).toMatchObject({ etag: '"v1"', "content-length": "1234" });
        expect(stream.getHeaders()["transfer-encoding"]).toBeUndefined();
        expect(stream.getBody()).toBe("");
        expect(stream.endSpy).toHaveBeenCalledTimes(1);
        await vi.waitFor(() => expect(stream.getFinished()).toBe(1));
      });

      test("a redirect still flushes its prelude, without declaring a body", async () => {
        const stream = useWriter();

        const response = new Response(null, {
          status: 307,
          headers: { location: "/elsewhere" },
        });

        await completes(awsStreamResponse(response, stream.stream));

        // The zero-length write is load-bearing: it is what makes the runtime
        // flush the prelude, so dropping it would cost this redirect both its
        // status and its `Location`.
        expect(stream.writeSpy).toHaveBeenCalledTimes(1);
        expect(stream.writeSpy).toHaveBeenCalledWith("");
        expect(stream.getMetadata().statusCode).toBe(307);
        expect(stream.getHeaders().location).toBe("/elsewhere");
        expect(stream.getHeaders()["transfer-encoding"]).toBeUndefined();
        expect(stream.getBody()).toBe("");
        expect(stream.endSpy).toHaveBeenCalledTimes(1);
        await vi.waitFor(() => expect(stream.getFinished()).toBe(1));
      });

      test("a redirect that already declares `content-length: 0` keeps it", async () => {
        const stream = useWriter();

        const response = new Response(null, {
          status: 308,
          headers: { location: "https://example.com/moved", "content-length": "0" },
        });

        await completes(awsStreamResponse(response, stream.stream));

        expect(stream.getHeaders()["content-length"]).toBe("0");
        expect(stream.getHeaders()["transfer-encoding"]).toBeUndefined();
        expect(stream.getBody()).toBe("");
        expect(stream.endSpy).toHaveBeenCalledTimes(1);
        await vi.waitFor(() => expect(stream.getFinished()).toBe(1));
      });

      test("a HEAD reply keeps the length of the representation it stands in for", async () => {
        const stream = useWriter();

        const fetchHandler = vi.fn().mockResolvedValue(
          new Response(null, {
            headers: { "content-type": "text/plain", "content-length": "1024" },
          }),
        );

        await completes(
          handleLambdaEventWithStream(
            fetchHandler,
            eventFor("HEAD"),
            stream.stream,
            createMockContext(),
          ),
        );

        expect(fetchHandler.mock.calls[0][0].method).toBe("HEAD");
        expect(stream.getMetadata().statusCode).toBe(200);
        expect(stream.getHeaders()).toMatchObject({
          "content-type": "text/plain",
          "content-length": "1024",
        });
        expect(stream.getHeaders()["transfer-encoding"]).toBeUndefined();
        expect(stream.getBody()).toBe("");
        expect(stream.endSpy).toHaveBeenCalledTimes(1);
        await vi.waitFor(() => expect(stream.getFinished()).toBe(1));
      });

      // `new Response("")` carries a body that yields no bytes at all, so it
      // reaches the wire exactly like a bodyless response and has to be framed
      // like one. Only a read can tell the two apart.
      test("an empty body is framed like no body at all", async () => {
        const stream = useWriter();

        const response = new Response("", { headers: { "content-type": "text/plain" } });
        expect(response.body).not.toBeNull();

        await completes(awsStreamResponse(response, stream.stream));

        expect(stream.getHeaders()["transfer-encoding"]).toBeUndefined();
        expect(stream.writeSpy).toHaveBeenCalledTimes(1);
        expect(stream.writeSpy).toHaveBeenCalledWith("");
        expect(stream.getBody()).toBe("");
        expect(stream.endSpy).toHaveBeenCalledTimes(1);
        await vi.waitFor(() => expect(stream.getFinished()).toBe(1));
      });

      test("a stream that closes without emitting is framed like no body at all", async () => {
        const stream = useWriter();

        const response = new Response(
          new ReadableStream({
            start(controller) {
              controller.close();
            },
          }),
        );

        await completes(awsStreamResponse(response, stream.stream));

        expect(stream.getHeaders()["transfer-encoding"]).toBeUndefined();
        expect(stream.getBody()).toBe("");
        expect(stream.endSpy).toHaveBeenCalledTimes(1);
        await vi.waitFor(() => expect(stream.getFinished()).toBe(1));
      });

      // The body is only read one chunk deep before the prelude is assembled,
      // so a handler that enqueues an empty chunk to push its headers out early
      // still starts the response there instead of waiting for real bytes.
      test("an empty first chunk still starts a chunked response", async () => {
        const stream = useWriter();

        let sendRest: () => void;
        const rest = new Promise<void>((resolve) => {
          sendRest = resolve;
        });

        const response = new Response(
          new ReadableStream({
            async start(controller) {
              controller.enqueue(new Uint8Array(0));
              await rest;
              controller.enqueue(new TextEncoder().encode("late"));
              controller.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );

        const streaming = awsStreamResponse(response, stream.stream);

        // The prelude is out and the headers are committed before the first
        // real byte exists.
        await vi.waitFor(() => expect(stream.getMetadata()).toBeDefined());
        expect(stream.getHeaders()["transfer-encoding"]).toBe("chunked");
        expect(stream.getBody()).toBe("");

        sendRest!();
        await completes(streaming);

        expect(stream.getBody()).toBe("late");
        expect(stream.endSpy).toHaveBeenCalledTimes(1);
        await vi.waitFor(() => expect(stream.getFinished()).toBe(1));
      });

      // The other half of the contract: suppressing the framing header for
      // bodyless responses must not touch responses that do carry bytes.
      test("a response with a body still declares a chunked body", async () => {
        const stream = useWriter();

        const response = new Response("Hello, Stream!", {
          headers: { "content-type": "text/plain" },
        });

        await completes(awsStreamResponse(response, stream.stream));

        expect(stream.getHeaders()["transfer-encoding"]).toBe("chunked");
        expect(stream.getBody()).toBe("Hello, Stream!");
        expect(stream.endSpy).toHaveBeenCalledTimes(1);
        await vi.waitFor(() => expect(stream.getFinished()).toBe(1));
      });

      test("a multi-chunk body arrives whole and the stream ends exactly once", async () => {
        const stream = useWriter();

        const response = new Response(
          new ReadableStream({
            async start(controller) {
              const encoder = new TextEncoder();
              for (const chunk of ["chunk-1", "chunk-2", "chunk-3"]) {
                controller.enqueue(encoder.encode(chunk));
                await new Promise((resolve) => setTimeout(resolve, 0));
              }
              controller.close();
            },
          }),
        );

        await completes(awsStreamResponse(response, stream.stream));

        expect(stream.getHeaders()["transfer-encoding"]).toBe("chunked");
        expect(stream.getBody()).toBe("chunk-1chunk-2chunk-3");
        expect(stream.writeSpy).toHaveBeenCalledTimes(3);
        expect(stream.endSpy).toHaveBeenCalledTimes(1);
        await vi.waitFor(() => expect(stream.getFinished()).toBe(1));
      });
    });
  });

  describe("handleLambdaEventWithStream", () => {
    function createMockResponseStream() {
      const chunks: unknown[] = [];
      let metadata: unknown;

      const mockWriter = {
        write: vi.fn((chunk: unknown) => {
          chunks.push(chunk);
          return true;
        }),
        end: vi.fn(),
        once: vi.fn(),
        removeListener: vi.fn(),
      };

      const mockStream = {} as AWSLambdaResponseStream;

      (globalThis as any).awslambda = {
        HttpResponseStream: {
          from: vi.fn((stream: unknown, meta: unknown) => {
            metadata = meta;
            return mockWriter;
          }),
        },
      };

      return {
        mockStream,
        mockWriter,
        getChunks: () => chunks,
        getMetadata: () => metadata,
      };
    }

    afterEach(() => {
      delete (globalThis as any).awslambda;
    });

    test("should convert event to request and stream response", async () => {
      const { mockStream, mockWriter, getMetadata } = createMockResponseStream();

      const fetchHandler = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ message: "streamed" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

      const event: APIGatewayProxyEvent = {
        httpMethod: "GET",
        path: "/api/stream",
        headers: { host: "api.example.com" },
        body: null,
        isBase64Encoded: false,
        multiValueHeaders: {},
        multiValueQueryStringParameters: {},
        pathParameters: null,
        stageVariables: null,
        requestContext: {} as any,
        resource: "",
        queryStringParameters: null,
      };

      await handleLambdaEventWithStream(fetchHandler, event, mockStream, createMockContext());

      expect(fetchHandler).toHaveBeenCalledTimes(1);
      const request = fetchHandler.mock.calls[0][0] as Request;
      expect(request.method).toBe("GET");
      expect(request.url).toContain("/api/stream");

      expect((getMetadata() as any).statusCode).toBe(200);
      expect(mockWriter.end).toHaveBeenCalled();
    });

    test("should handle POST request with body", async () => {
      const { mockStream } = createMockResponseStream();

      const fetchHandler = vi.fn().mockImplementation(async (req: Request) => {
        const body = await req.json();
        return new Response(JSON.stringify({ received: body }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      });

      const event: APIGatewayProxyEvent = {
        httpMethod: "POST",
        path: "/api/data",
        headers: { host: "api.example.com", "content-type": "application/json" },
        body: JSON.stringify({ name: "Test" }),
        isBase64Encoded: false,
        multiValueHeaders: {},
        multiValueQueryStringParameters: {},
        pathParameters: null,
        stageVariables: null,
        requestContext: {} as any,
        resource: "",
        queryStringParameters: null,
      };

      await handleLambdaEventWithStream(fetchHandler, event, mockStream, createMockContext());

      expect(fetchHandler).toHaveBeenCalledTimes(1);
    });

    test("should handle v2 event format", async () => {
      const { mockStream, getMetadata } = createMockResponseStream();

      const fetchHandler = vi.fn().mockResolvedValue(new Response("OK", { status: 200 }));

      const v2Event: APIGatewayProxyEventV2 = {
        version: "2.0",
        routeKey: "GET /api/v2",
        rawPath: "/api/v2",
        rawQueryString: "foo=bar",
        headers: { host: "api.example.com" },
        isBase64Encoded: false,
        requestContext: {
          http: { method: "GET", path: "/api/v2" },
          domainName: "api.example.com",
        } as any,
      };

      await handleLambdaEventWithStream(fetchHandler, v2Event, mockStream, createMockContext());

      const request = fetchHandler.mock.calls[0][0] as Request;
      expect(request.method).toBe("GET");
      expect(request.url).toContain("/api/v2");
      expect(request.url).toContain("foo=bar");
      expect((getMetadata() as any).statusCode).toBe(200);
    });

    test("should close the stream for redirects without a response body", async () => {
      const { mockStream, mockWriter, getChunks, getMetadata } = createMockResponseStream();

      const fetchHandler = vi.fn().mockResolvedValue(
        new Response(null, {
          status: 302,
          headers: {
            location: "/",
          },
        }),
      );

      const event: APIGatewayProxyEvent = {
        httpMethod: "GET",
        path: "/redirect",
        headers: { host: "api.example.com" },
        body: null,
        isBase64Encoded: false,
        multiValueHeaders: {},
        multiValueQueryStringParameters: {},
        pathParameters: null,
        stageVariables: null,
        requestContext: {} as any,
        resource: "",
        queryStringParameters: null,
      };

      await handleLambdaEventWithStream(fetchHandler, event, mockStream, createMockContext());

      expect((getMetadata() as any).statusCode).toBe(302);
      expect((getMetadata() as any).headers.location).toBe("/");
      expect(getChunks()).toEqual([""]);
      expect(mockWriter.write).toHaveBeenCalledWith("");
      expect(mockWriter.end).toHaveBeenCalled();
    });

    test("should handle fetch handler errors", async () => {
      const { mockStream, mockWriter } = createMockResponseStream();

      const fetchHandler = vi.fn().mockRejectedValue(new Error("Handler error"));

      const event: APIGatewayProxyEvent = {
        httpMethod: "GET",
        path: "/api/error",
        headers: { host: "api.example.com" },
        body: null,
        isBase64Encoded: false,
        multiValueHeaders: {},
        multiValueQueryStringParameters: {},
        pathParameters: null,
        stageVariables: null,
        requestContext: {} as any,
        resource: "",
        queryStringParameters: null,
      };

      await expect(
        handleLambdaEventWithStream(fetchHandler, event, mockStream, createMockContext()),
      ).rejects.toThrow("Handler error");

      // writer.end should NOT be called since error happened before streaming
      expect(mockWriter.end).not.toHaveBeenCalled();
    });

    // API Gateway REST APIs (v1) now support response streaming via
    // `responseTransferMode: STREAM` + the `InvokeWithResponseStream` API,
    // using the same `APIGatewayProxyEvent` input shape as buffered proxy
    // integrations. See: https://github.com/h3js/srvx/issues/184 and
    // https://docs.aws.amazon.com/apigateway/latest/developerguide/response-transfer-mode-lambda.html
    describe("API Gateway REST API (v1) streaming", () => {
      test("delivers chunks to the writer progressively instead of buffering the full body", async () => {
        const { mockStream, mockWriter, getChunks } = createMockResponseStream();

        const fetchHandler = vi.fn().mockImplementation(async () => {
          const encoder = new TextEncoder();
          const stream = new ReadableStream({
            async start(controller) {
              controller.enqueue(encoder.encode("chunk-1"));
              await Promise.resolve();
              controller.enqueue(encoder.encode("chunk-2"));
              await Promise.resolve();
              controller.enqueue(encoder.encode("chunk-3"));
              controller.close();
            },
          });
          return new Response(stream, { headers: { "content-type": "text/plain" } });
        });

        const v1Event: APIGatewayProxyEvent = {
          httpMethod: "GET",
          path: "/stream",
          headers: { host: "api.example.com" },
          body: null,
          isBase64Encoded: false,
          multiValueHeaders: {},
          multiValueQueryStringParameters: {},
          pathParameters: null,
          stageVariables: null,
          requestContext: {} as any,
          resource: "",
          queryStringParameters: null,
        };

        await handleLambdaEventWithStream(fetchHandler, v1Event, mockStream, createMockContext());

        // Each chunk must reach the writer as a separate write, otherwise
        // API Gateway can't start forwarding bytes before the body is complete.
        const decoder = new TextDecoder();
        expect(getChunks().map((chunk) => decoder.decode(chunk as Uint8Array))).toEqual([
          "chunk-1",
          "chunk-2",
          "chunk-3",
        ]);
        expect(mockWriter.end).toHaveBeenCalled();
      });

      test("emits a metadata prelude matching the API Gateway stream-response format", async () => {
        const { mockStream, getMetadata } = createMockResponseStream();

        const fetchHandler = vi.fn().mockResolvedValue(
          new Response("ok", {
            status: 201,
            headers: { "content-type": "text/plain" },
          }),
        );

        const v1Event: APIGatewayProxyEvent = {
          httpMethod: "GET",
          path: "/stream",
          headers: { host: "api.example.com" },
          body: null,
          isBase64Encoded: false,
          multiValueHeaders: {},
          multiValueQueryStringParameters: {},
          pathParameters: null,
          stageVariables: null,
          requestContext: {} as any,
          resource: "",
          queryStringParameters: null,
        };

        await handleLambdaEventWithStream(fetchHandler, v1Event, mockStream, createMockContext());

        const metadata = getMetadata() as any;

        // AWS only accepts `headers`, `multiValueHeaders`, `cookies` and
        // `statusCode` in the JSON prelude - no v2-only fields should leak in.
        expect(Object.keys(metadata).sort()).toEqual(["headers", "statusCode"]);
        expect(metadata.statusCode).toBe(201);

        // API Gateway requires either `Transfer-Encoding: chunked` or a
        // `Content-Length` header on the prelude, or it rejects the stream.
        expect(
          metadata.headers["transfer-encoding"] || metadata.headers["content-length"],
        ).toBeTruthy();
      });

      test("carries cookies in the prelude as multiValueHeaders, never as `cookies`", async () => {
        const { mockStream, getMetadata } = createMockResponseStream();

        const fetchHandler = vi.fn().mockResolvedValue(
          new Response("ok", {
            headers: [
              ["content-type", "text/plain"],
              ["set-cookie", "a=1"],
              ["set-cookie", "b=2"],
            ],
          }),
        );

        const v1Event: APIGatewayProxyEvent = {
          httpMethod: "GET",
          path: "/stream",
          headers: { host: "api.example.com" },
          body: null,
          isBase64Encoded: false,
          multiValueHeaders: {},
          multiValueQueryStringParameters: {},
          pathParameters: null,
          stageVariables: null,
          requestContext: {} as any,
          resource: "",
          queryStringParameters: null,
        };

        await handleLambdaEventWithStream(fetchHandler, v1Event, mockStream, createMockContext());

        const metadata = getMetadata() as any;

        expect(Object.keys(metadata).sort()).toEqual([
          "headers",
          "multiValueHeaders",
          "statusCode",
        ]);
        expect(metadata.multiValueHeaders).toEqual({ "set-cookie": ["a=1", "b=2"] });
        expect(metadata.headers["set-cookie"]).toBeUndefined();
      });
    });
  });
});
