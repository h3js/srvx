/**
 * Whether `res` is a `fetch()` response whose body the runtime's `fetch()`
 * decoded: `true` drops `content-encoding` and `content-length`, `"maybe"`
 * (Bun, see `detectDecoder`) drops only `content-length`.
 *
 * `fetch()` decodes a compressed body but keeps the upstream's
 * `content-encoding` and `content-length`, so forwarding them would label the
 * decoded bytes as compressed and frame them with the compressed length. Only
 * `fetch()` (and its clones) sets `url`. A HEAD or null-body response has no
 * body, so its headers still describe the upstream's and stay.
 *
 * Which codings `fetch()` decodes differs per runtime, and a body it leaves
 * encoded must keep its headers, so this follows the runtime's own rule.
 */
export function isFetchDecoded(res: Response): boolean | "maybe" {
  if (!res.url || !res.body) {
    return false;
  }
  const contentEncoding = res.headers.get("content-encoding");
  if (!contentEncoding) {
    return false;
  }
  _decodes ??= detectDecoder();
  return _decodes(contentEncoding.toLowerCase().split(","));
}

let _decodes: ((codings: string[]) => boolean | "maybe") | undefined;

function detectDecoder(): (codings: string[]) => boolean | "maybe" {
  const versions = globalThis.process?.versions;
  if (versions?.bun) {
    // Bun's `fetch(url, { decompress: false })` returns the body still encoded,
    // headers and all, and nothing on the response tells it apart from a
    // decoded one. That option is how Bun proxies a compressed body, so keep
    // `content-encoding` on Bun. Drop only `content-length`: the body is sent
    // chunked either way, so a decoded one can't break the framing.
    return (codings) => bunDecodes(codings) && "maybe";
  }
  if (versions?.deno) {
    return denoDecodes;
  }
  // undici decodes zstd from v7.11 (Node 24.4). This reads the undici bundled
  // with Node, which backs the global `fetch()`; a `fetch` imported from the
  // `undici` package may be a different version.
  const [major, minor] = (versions?.undici || "0.0").split(".").map(Number);
  const zstd = major > 7 || (major === 7 && minor >= 11);
  return (codings) => undiciDecodes(codings, zstd);
}

// undici (Node): decodes only when it supports every listed coding, and passes
// the body through untouched otherwise (e.g. `compress`, `identity` or an
// empty token).
/** @internal */
export function undiciDecodes(codings: string[], zstd: boolean): boolean {
  for (const coding of codings) {
    switch (coding.trim()) {
      case "gzip":
      case "x-gzip":
      case "deflate":
      case "br": {
        break;
      }
      case "zstd": {
        if (zstd) {
          break;
        }
        return false;
      }
      default: {
        return false;
      }
    }
  }
  return true;
}

// Bun: decodes exactly one of `gzip`, `x-gzip`, `deflate`, `br` or `zstd`,
// ignoring `identity` and empty tokens, and nothing else (not several codings).
/** @internal */
export function bunDecodes(codings: string[]): boolean {
  let decoded = false;
  for (const coding of codings) {
    switch (coding.trim()) {
      case "":
      case "identity": {
        break;
      }
      case "gzip":
      case "x-gzip":
      case "deflate":
      case "br":
      case "zstd": {
        if (decoded) {
          return false;
        }
        decoded = true;
        break;
      }
      default: {
        return false;
      }
    }
  }
  return decoded;
}

// Deno: decodes a single `gzip` or `br`, and nothing else (not `x-gzip`,
// `deflate`, `zstd` or several codings).
/** @internal */
export function denoDecodes(codings: string[]): boolean {
  if (codings.length !== 1) {
    return false;
  }
  const coding = codings[0]!.trim();
  return coding === "gzip" || coding === "br";
}
