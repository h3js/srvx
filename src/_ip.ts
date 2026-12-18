const MAPPED_DOTTED_RE: RegExp = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;
const MAPPED_HEX_RE: RegExp = /^::ffff:([\da-f]{1,4}):([\da-f]{1,4})$/i;

/**
 * Bare IPv4 form of an IPv4-mapped IPv6 address (`::ffff:1.2.3.4` or
 * `::ffff:102:304` -> `1.2.3.4`). Any other value is returned unchanged.
 *
 * A dual-stack (`::`) listener reports IPv4 clients in the mapped form, so
 * without this `request.ip` would depend on how the server listens.
 */
export function normalizeIP<T extends string | null | undefined>(address: T): T | string {
  if (!address || !address.startsWith("::")) {
    return address;
  }
  const dotted = MAPPED_DOTTED_RE.exec(address);
  if (dotted) {
    return dotted[1]!;
  }
  const hex = MAPPED_HEX_RE.exec(address);
  if (hex) {
    const high = Number.parseInt(hex[1]!, 16);
    const low = Number.parseInt(hex[2]!, 16);
    return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }
  return address;
}
