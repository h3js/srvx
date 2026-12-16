import { lazyInherit } from "./_inherit.ts";

export type URLInit = {
  protocol: string;
  host: string;
  pathname: string;
  search: string;
};

// Matches paths that need native URL normalization (i.e. where the verbatim
// fast path would diverge from `new URL()` for a target Node can actually
// deliver). Native percent-encodes/rewrites these in the path; the fast path
// would not:
// - dot segments (. / .. / %2e variants)
// - backslashes (rewritten to `/` for special schemes)
// - fragment delimiter (#) which the fast path does not split on
// - path percent-encode set chars: ^ " < > ` { }
// - control chars, space, and DEL (\x00-\x20, \x7f)
// - non-ASCII characters
// (HTTP/1's parser rejects control chars and space, but the Node adapter also
// serves HTTP/2, where a raw `:path` reaches the handler verbatim, so they must
// trigger normalization too \u2014 native percent-encodes/strips them.)
const _needsNormRE =
  // oxlint-disable-next-line no-control-regex -- control chars/DEL are intentional (HTTP/2-reachable)
  /(?:(?:^|\/)(?:\.|\.\.|%2e|%2e\.|\.%2e|%2e%2e)(?:\/|$))|[\\^#"<>{}`\x00-\x20\x7f-\uffff]/i;

// Query percent-encode set chars the WHATWG URL parser rewrites but the verbatim
// fast path would keep raw. Native percent-encodes `" ' < >` in the query (note
// this set is narrower than the path set: `` ` `` `{` `}` are NOT encoded in the
// query); `#` starts a fragment the fast path must not fold into search. When any
// appears in the query we deopt to native parsing. Over HTTP/2 (also
// served by the Node adapter) control chars, space, and DEL reach the handler
// raw, so the class covers `\x00-\x20` and `\x7f-\uffff` (DEL + all non-ASCII)
// too \u2014 native percent-encodes/strips these.
// oxlint-disable-next-line no-control-regex -- control chars/DEL are intentional (HTTP/2-reachable)
const _searchNeedsNormRE = /[#"'<>\x00-\x20\x7f-\uffff]/;

// A raw origin-form string (`/path?query`) needs both sets above: the union of
// the path and query chars, plus dot segments (`.`, `..`, `%2e` spellings)
// terminated by `/`, `?` or end of string. Tested on the whole target without
// splitting off the query, so a path-only char or a dot segment in the query
// also deopts: rare there, and native parsing is always correct.
// oxlint-disable-next-line no-control-regex -- control chars/DEL are intentional (HTTP/2-reachable)
const _originFormNeedsNormRE = /[\\^#"'<>{}`\x00-\x20\x7f-￿]|\/(?:\.|%2e)(?:\.|%2e)?(?:[/?]|$)/i;

// Host chars the WHATWG URL parser rewrites or rejects but the verbatim fast
// path would keep raw in `href`: uppercase (the host is lowercased), non-ASCII
// (IDNA/punycode), whitespace and the authority delimiters `@#/\`. `%` is
// checked separately below, since a percent-encoded hostname is decoded
// (`%65xample.com` -> `example.com`) but an IPv6 zone id (`[fe80::1%lo0]`)
// must stay verbatim.
// oxlint-disable-next-line no-control-regex -- DEL + non-ASCII are intentional
const _hostNeedsNormRE = /[A-Z\s@#/\\\x7f-\uffff]/;

const _canonicalIPv4RE =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]\d|\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]\d|\d)$/;

/**
 * Whether an object-form `host` would serialize differently under native
 * `URL` parsing, so the fast path must deopt instead of keeping it verbatim
 * in `href` (where it would change as soon as something deopts, and differ
 * from the native `URL` other runtimes build for the same request):
 *
 * - uppercase / non-ASCII / percent-encoded hostnames (see above)
 * - a default port (`example.com:80` on http), a port with leading zeros
 *   (`:08080`), an empty or out-of-range port
 * - non-canonical IPv4 (`01.02.03.04`, `1.2.3`, `0x7f.1`) and hosts ending
 *   in a number, which native parsing treats as IPv4 (or rejects)
 * - non-canonical IPv6: an embedded IPv4 address (`[::ffff:127.0.0.1]`) or
 *   a zero group / leading-zero group that native parsing compresses or
 *   strips (`[0:0:0:0:0:0:0:1]`, `[2001:0db8::1]`)
 *
 * Canonical hosts (`example.com`, `example.com:8080`, `127.0.0.1`, `[::1]`)
 * stay on the fast path.
 */
function _hostNeedsNorm(host: string, protocol: string): boolean {
  if (!host) {
    return false;
  }
  if (host[0] === "[" && host.slice(0, host.indexOf("]")).includes("%")) {
    return false; // IPv6 zone id: keep verbatim (see above)
  }
  if (_hostNeedsNormRE.test(host)) {
    return true;
  }
  let hostname = host;
  let port: string | undefined;
  if (host[0] === "[") {
    const end = host.indexOf("]");
    if (end === -1) {
      return true;
    }
    hostname = host.slice(1, end);
    const rest = host.slice(end + 1);
    if (rest) {
      if (!rest.startsWith(":")) {
        return true;
      }
      port = rest.slice(1);
    }
    if (hostname.includes(".") || /(?:^|:)0(?:$|:|[0-9a-f])/.test(hostname)) {
      return true;
    }
  } else {
    const colon = host.lastIndexOf(":");
    if (colon !== -1) {
      hostname = host.slice(0, colon);
      port = host.slice(colon + 1);
      if (hostname.includes(":")) {
        return true;
      }
    }
    if (!hostname || hostname.includes("%")) {
      return true;
    }
    const lastLabel = hostname.slice(hostname.lastIndexOf(".") + 1);
    if (
      (/^\d+$/.test(lastLabel) || /^0x[0-9a-f]*$/.test(lastLabel)) &&
      !_canonicalIPv4RE.test(hostname)
    ) {
      return true;
    }
  }
  if (port !== undefined) {
    if (!/^\d+$/.test(port) || (port.length > 1 && port[0] === "0") || Number(port) > 65_535) {
      return true;
    }
    const defaultPort =
      protocol === "https:" || protocol === "wss:" ? "443" : protocol === "ftp:" ? "21" : "80";
    if (port === defaultPort) {
      return true;
    }
  }
  return false;
}

/**
 * URL wrapper with fast paths to access to the following props:
 *
 *  - `url.pathname`
 *  - `url.search`
 *  - `url.searchParams`
 *  - `url.protocol`
 *  - `url.hash`
 *
 * **NOTES:**
 *
 * - It is assumed that the input URL is **already encoded** and formatted from an HTTP request. A fragment (`#`), while not valid in an origin-form request target, is handled via full URL parsing.
 * - Triggering the setters or getters on other props will deoptimize to full URL parsing.
 * - Mutating `searchParams` deoptimizes to full URL parsing; changes are reflected in `search`/`href` and the same `searchParams` object is kept across deopts (native `URL` semantics).
 */
export const FastURL: { new (url: string | URLInit): URL & { _url: URL } } =
  /* @__PURE__ */ (() => {
    const NativeURL = globalThis.URL;
    const NativeSearchParams = globalThis.URLSearchParams;

    /**
     * Facade handed out by `FastURL`'s `searchParams` getter on the fast path so
     * the spec's "same object for the lifetime of the URL" identity holds across
     * a later deopt. Reads are served from a params object lazily parsed off the
     * owner's search string; mutations materialize the owner's native URL first
     * (the owner then swaps this facade's backing store to that URL's
     * `searchParams` via `_adopt`) so the write lands in the single store
     * `search`/`href` serialize from — matching native `URL` semantics.
     */
    const FastURLSearchParams: {
      new (owner: { search: string; _url: globalThis.URL }): globalThis.URLSearchParams & {
        /** @internal See `_adopt` in the class body. */
        _adopt(params: globalThis.URLSearchParams): void;
      };
    } = class URLSearchParams implements Partial<globalThis.URLSearchParams> {
      #owner: { search: string; _url: globalThis.URL };
      #params?: globalThis.URLSearchParams;

      constructor(owner: { search: string; _url: globalThis.URL }) {
        this.#owner = owner;
      }

      static [Symbol.hasInstance](val: unknown) {
        return val instanceof NativeSearchParams;
      }

      /**
       * Swap the backing store for the materialized native URL's `searchParams`
       * so this facade becomes a pure view over it: previously-taken references
       * stay live and mutations through either view land in the single remaining
       * store (mirrors `NodeRequestHeaders`'s `_adopt`). Called by `FastURL`'s
       * `_url` getter.
       * @internal
       */
      _adopt(params: globalThis.URLSearchParams) {
        this.#params = params;
      }

      get _params(): globalThis.URLSearchParams {
        if (!this.#params) {
          // Read the owner's search BEFORE the `??=` check below: if this read
          // ever deopted the owner, its `_url` getter would `_adopt` into
          // `#params`, and a blind assignment here would overwrite the adopted
          // (URL-linked) store with a detached copy — silently re-detaching the
          // facade. Unreachable today (a facade only exists on the fast path,
          // whose href always contains a `/` so `search` never deopts), but
          // don't rely on that invariant.
          const search = this.#owner.search;
          this.#params ??= new NativeSearchParams(search);
        }
        return this.#params;
      }

      // Writes must be reflected by the owner URL (`search`/`href`) like
      // native. Materializing `_url` makes the owner adopt its native
      // `searchParams` as this facade's store (a pre-adoption `#params` parsed
      // from the same search string is safely discarded — it cannot have been
      // mutated), so the write below lands in the linked store.
      #mutable(): globalThis.URLSearchParams {
        void this.#owner._url;
        return this.#params!;
      }

      append(name: string, value: string): void {
        this.#mutable().append(name, value);
      }

      set(name: string, value: string): void {
        this.#mutable().set(name, value);
      }

      delete(name: string, value?: string): void {
        this.#mutable().delete(name, value);
      }

      sort(): void {
        this.#mutable().sort();
      }
    } as any;

    lazyInherit(FastURLSearchParams.prototype, NativeSearchParams.prototype, "_params");

    Object.setPrototypeOf(FastURLSearchParams.prototype, NativeSearchParams.prototype);
    Object.setPrototypeOf(FastURLSearchParams, NativeSearchParams);

    const FastURL = class URL implements Partial<globalThis.URL> {
      #url?: globalThis.URL;
      #href?: string;
      #protocol?: string;
      #host?: string;
      #pathname?: string;
      #search?: string;
      #searchParams?: InstanceType<typeof FastURLSearchParams>;
      #pos?: [protocol: number, pathname: number, query: number];

      constructor(url: string | URLInit) {
        if (typeof url === "string") {
          const isOriginForm = url[0] === "/";
          if (isOriginForm && !_originFormNeedsNormRE.test(url)) {
            // Store a full absolute href (scheme + host) so `#getPos()` finds
            // `://` and the getters resolve against `http://localhost` semantics,
            // matching the `URLInit` and deopt paths below.
            this.#href = `http://localhost${url}`;
          } else {
            // Absolute-form, or an origin-form target whose path or query needs
            // normalization (see `_originFormNeedsNormRE`).
            this.#url = new NativeURL(isOriginForm ? `http://localhost${url}` : url);
          }
        } else if (
          _needsNormRE.test(url.pathname) ||
          (url.search && _searchNeedsNormRE.test(url.search)) ||
          _hostNeedsNorm(url.host, url.protocol || "http:")
        ) {
          this.#url = new NativeURL(
            `${url.protocol || "http:"}//${url.host || "localhost"}${url.pathname}${url.search || ""}`,
          );
        } else {
          this.#protocol = url.protocol;
          this.#host = url.host;
          this.#pathname = url.pathname;
          this.#search = url.search;
        }
      }

      static [Symbol.hasInstance](val: unknown) {
        return val instanceof NativeURL;
      }

      get _url(): globalThis.URL {
        if (this.#url) {
          return this.#url;
        }
        this.#url = new NativeURL(this.href);
        this.#href = undefined;
        this.#protocol = undefined;
        this.#host = undefined;
        this.#pathname = undefined;
        this.#search = undefined;
        this.#pos = undefined;
        // Keep #searchParams: the handed-out facade stays this URL's
        // `searchParams` identity; it now fronts the native URL's params so
        // previously-taken references stay live and mutations through either
        // view land in the single remaining store.
        this.#searchParams?._adopt(this.#url.searchParams);
        return this.#url;
      }

      get href(): string {
        if (this.#url) {
          return this.#url.href;
        }
        if (!this.#href) {
          this.#href = `${this.#protocol || "http:"}//${this.#host || "localhost"}${this.#pathname || "/"}${this.#search || ""}`;
        }
        return this.#href!;
      }

      #getPos(): [protocol: number, pathname: number, query: number] {
        if (!this.#pos) {
          const url = this.href;
          const protoIndex = url.indexOf("://");
          const pathnameIndex =
            protoIndex === -1 ? -1 /* deoptimize */ : url.indexOf("/", protoIndex + 4);
          const qIndex = pathnameIndex === -1 ? -1 : url.indexOf("?", pathnameIndex);
          this.#pos = [protoIndex, pathnameIndex, qIndex];
        }
        return this.#pos;
      }

      get pathname() {
        if (this.#url) {
          return this.#url.pathname;
        }
        if (this.#pathname === undefined) {
          const [, pathnameIndex, queryIndex] = this.#getPos();
          if (pathnameIndex === -1) {
            return this._url.pathname; // deoptimize
          }
          this.#pathname = this.href.slice(
            pathnameIndex,
            queryIndex === -1 ? undefined : queryIndex,
          );
        }
        return this.#pathname;
      }

      get search() {
        if (this.#url) {
          return this.#url.search;
        }
        if (this.#search === undefined) {
          const [, pathnameIndex, queryIndex] = this.#getPos();
          if (pathnameIndex === -1) {
            return this._url.search; // deoptimize
          }
          const url = this.href;
          this.#search =
            queryIndex === -1 || queryIndex === url.length - 1 ? "" : url.slice(queryIndex);
        }
        // An object-form `search` of just `?` (an empty query, e.g. `GET /path?`)
        // is kept as is for `href`, but like native `URL` it is not part of `search`.
        return this.#search === "?" ? "" : this.#search;
      }

      get searchParams() {
        // The facade (created on the fast path) stays the answer even after a
        // deopt — it fronts the native URL's params from then on (see `_url`).
        if (this.#searchParams) {
          return this.#searchParams;
        }
        if (this.#url) {
          return this.#url.searchParams;
        }
        return (this.#searchParams = new FastURLSearchParams(this));
      }

      get protocol() {
        if (this.#url) {
          return this.#url.protocol;
        }
        if (this.#protocol === undefined) {
          const [protocolIndex] = this.#getPos();
          if (protocolIndex === -1) {
            return this._url.protocol; // deoptimize
          }
          const url = this.href;
          this.#protocol = url.slice(0, protocolIndex + 1);
        }
        return this.#protocol;
      }

      get hash() {
        if (this.#url) {
          return this.#url.hash;
        }
        return "";
      }

      toString(): string {
        return this.href;
      }

      toJSON(): string {
        return this.href;
      }
    };

    lazyInherit(FastURL.prototype, NativeURL.prototype, "_url");

    Object.setPrototypeOf(FastURL.prototype, NativeURL.prototype);
    Object.setPrototypeOf(FastURL, NativeURL);

    return FastURL as any;
  })();
