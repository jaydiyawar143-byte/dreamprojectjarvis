// ---------------------------------------------------------------------------
// n8n Phase B.4-1.1 — where an n8n request may go, and how it gets there.
//
// TWO PATHS. The operator's own connection (`createN8nConfigFromEnv`) is dialled
// with ordinary `fetch`, as before: it is often a private address on purpose.
// A CUSTOMER's connection (`createCustomerN8nConfig`) goes through the guarded
// transport here, and nowhere else.
//
// THE GUARDED PATH, per request:
//   1. the URL is judged as written: HTTPS, no credentials, an allowed port,
//      a host spelled the one canonical way, a name the public internet can own;
//   2. the name is resolved once, and EVERY answer must be a public address;
//   3. the socket is opened to those addresses only: Node's connection is given
//      them through its `lookup` hook, so no second resolution happens;
//   4. TLS is verified against the HOST NAME (SNI and certificate), always.
// Nothing is cached and no connection is reused, so the next request resolves
// and judges again. Redirects are never followed (node's client does not), and
// no environment proxy is used: each request has its own agent.
//
// WHAT A FAILURE SAYS: one of three fixed sentences. No address, no resolver
// answer and no system error text leaves this file.
// ---------------------------------------------------------------------------

import { lookup } from "node:dns/promises";
import { Agent, request as httpsRequest } from "node:https";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { isBlockedAddress, isBlockedHostname, parseIpAddress } from "@jarvis/core";

/** HTTPS, a reverse proxy's alternative, and n8n's own default behind TLS. */
export const N8N_ALLOWED_PORTS: readonly number[] = [443, 5678, 8443];

const MAX_URL_LENGTH = 2048;

export interface N8nOutboundInit {
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
}

/**
 * How a request leaves. `prepare` decides whether and where, `send` goes there.
 * They are separate so a destination is refused BEFORE a run is marked as sent.
 */
export interface N8nOutbound {
  prepare(url: string, signal: AbortSignal): Promise<(init: N8nOutboundInit) => Promise<Response>>;
}

export type N8nDestinationKind = "prohibited" | "dns" | "connection";

const SAYS: Readonly<Record<N8nDestinationKind, string>> = {
  prohibited: "The n8n address is not one JARVIS is allowed to connect to.",
  dns: "The n8n address could not be found.",
  connection: "A secure connection to n8n could not be made.",
};

export class N8nDestinationError extends Error {
  override readonly name = "N8nDestinationError";
  constructor(readonly kind: N8nDestinationKind) {
    super(SAYS[kind]);
  }
}

export type N8nUrlRefusal =
  | "invalid-url"
  | "not-https"
  | "credentials"
  | "port"
  | "ambiguous-address"
  | "address"
  | "host-name";

export type N8nUrlCheck =
  | { ok: true; url: URL; hostname: string; literal: boolean }
  | { ok: false; refusal: N8nUrlRefusal };

/**
 * Whether a customer connection may not use an address. The shared deny tables,
 * and for IPv6 only global unicast (2000::/3): mapped, compatible and NAT64
 * forms are refused even where the IPv4 inside them is public.
 */
export function isProhibitedN8nAddress(address: string): boolean {
  if (address.includes("%")) return true;
  const parsed = parseIpAddress(address);
  if (!parsed || isBlockedAddress(address) !== null) return true;
  return parsed.family === 6 && (parsed.bytes[0]! & 0xe0) !== 0x20;
}

function hasControlSpaceOrBackslash(text: string): boolean {
  for (const character of text) {
    const code = character.codePointAt(0)!;
    if (code <= 0x20 || code === 0x7f || character === "\\") return true;
  }
  return false;
}

/** The URL as written, judged without any network. */
export function checkN8nUrl(
  raw: unknown,
  allowedPorts: readonly number[] = N8N_ALLOWED_PORTS,
  isProhibited: (address: string) => boolean = isProhibitedN8nAddress
): N8nUrlCheck {
  const no = (refusal: N8nUrlRefusal): N8nUrlCheck => ({ ok: false, refusal });
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_URL_LENGTH || hasControlSpaceOrBackslash(raw)) {
    return no("invalid-url");
  }
  if (!/^https:\/\//i.test(raw)) return no("not-https");
  const authority = raw.slice("https://".length).split(/[/?#]/)[0]!;
  if (authority.length === 0) return no("invalid-url");
  if (authority.includes("@")) return no("credentials");

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return no("invalid-url");
  }
  if (url.protocol !== "https:") return no("not-https");
  if (url.username || url.password) return no("credentials");

  // The parser rewrites many spellings (decimal, octal, hex, "127.1", encoded
  // or full-width characters). Only the spelling it would write itself is taken.
  const written = authority.startsWith("[") ? authority.slice(0, authority.indexOf("]") + 1) : authority.split(":")[0]!;
  if (written.toLowerCase() !== url.hostname) return no("ambiguous-address");

  if (!allowedPorts.includes(url.port ? Number(url.port) : 443)) return no("port");

  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (parseIpAddress(hostname)) {
    return isProhibited(hostname) ? no("address") : { ok: true, url, hostname, literal: true };
  }
  if (isBlockedHostname(url.hostname) !== null) return no("host-name");
  return { ok: true, url, hostname, literal: false };
}

/**
 * TEST SEAM. Production builds the transport with no argument, from
 * `createCustomerN8nConfig` only; a test pins that.
 */
export interface GuardedOutboundSeam {
  resolve?: (hostname: string) => Promise<string[]>;
  isProhibited?: (address: string) => boolean;
  allowedPorts?: readonly number[];
  ca?: string | undefined;
}

async function resolveWithSystem(hostname: string): Promise<string[]> {
  return (await lookup(hostname, { all: true, verbatim: true })).map((record) => record.address);
}

const aborted = (): Error => Object.assign(new Error("The request was aborted"), { name: "AbortError" });

/** The resolver cannot be cancelled, so waiting for it can. */
function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(aborted());
    const stop = () => reject(aborted());
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

export function createGuardedOutbound(seam: GuardedOutboundSeam = {}): N8nOutbound {
  const resolve = seam.resolve ?? resolveWithSystem;
  const isProhibited = seam.isProhibited ?? isProhibitedN8nAddress;
  const ports = seam.allowedPorts ?? N8N_ALLOWED_PORTS;

  return {
    async prepare(rawUrl, signal) {
      const checked = checkN8nUrl(rawUrl, ports, isProhibited);
      if (!checked.ok) throw new N8nDestinationError("prohibited");
      const { url, hostname, literal } = checked;

      let addresses: string[] = [hostname];
      if (!literal) {
        try {
          addresses = await unlessAborted(resolve(hostname), signal);
        } catch (err) {
          if ((err as Error).name === "AbortError") throw err;
          throw new N8nDestinationError("dns");
        }
        if (!Array.isArray(addresses) || addresses.length === 0) throw new N8nDestinationError("dns");
        // EVERY answer: one private address among public ones refuses the lot.
        if (addresses.some((address) => isProhibited(address))) throw new N8nDestinationError("prohibited");
      }

      const pinned = addresses.map((address) => ({ address, family: parseIpAddress(address)!.family }));
      return (init) => dial(url, hostname, literal, pinned, seam.ca, init);
    },
  };
}

type Pinned = Array<{ address: string; family: 4 | 6 }>;

/** One request over its own connection, to the judged addresses only. */
function dial(url: URL, hostname: string, literal: boolean, pinned: Pinned, ca: string | undefined, init: N8nOutboundInit): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const fail = () => reject(init.signal.aborted ? aborted() : new N8nDestinationError("connection"));
    try {
      const request = httpsRequest(
        {
          protocol: "https:",
          host: hostname,
          port: url.port ? Number(url.port) : 443,
          path: `${url.pathname}${url.search}`,
          method: init.method,
          headers: {
            ...init.headers,
            host: url.host,
            // Nothing is decompressed, so a small reply cannot expand.
            "accept-encoding": "identity",
            ...(init.body !== undefined ? { "content-length": String(Buffer.byteLength(init.body)) } : {}),
          },
          ...(literal ? {} : { servername: hostname.replace(/\.$/, "") }),
          agent: new Agent({ keepAlive: false }),
          rejectUnauthorized: true,
          ...(ca ? { ca } : {}),
          signal: init.signal,
          // THE PIN. Whatever the socket layer asks, it is told what was judged.
          lookup: (_name, options, callback) => {
            const done = callback as unknown as (err: null, address: string | Pinned, family?: number) => void;
            if ((options as { all?: boolean }).all) done(null, pinned);
            else done(null, pinned[0]!.address, pinned[0]!.family);
          },
        },
        (response) => {
          try {
            resolve(asResponse(response));
          } catch {
            response.destroy();
            fail();
          }
        }
      );
      request.on("error", fail);
      request.end(init.body);
    } catch {
      // Node rejects some header values here, quoting them: nothing is repeated.
      fail();
    }
  });
}

/** The reply as a `Response`, still streaming, so the size limits apply to it. */
function asResponse(response: IncomingMessage): Response {
  const status = response.statusCode ?? 0;
  const encoding = response.headers["content-encoding"];
  if (encoding && encoding.toLowerCase() !== "identity") throw new Error("encoded reply");
  const headers = new Headers();
  const length = response.headers["content-length"];
  if (length) headers.set("content-length", length);
  const empty = status === 204 || status === 205 || status === 304;
  if (empty) response.resume();
  return new Response(empty ? null : (Readable.toWeb(response) as unknown as ReadableStream<Uint8Array>), { status, headers });
}

/** The operator's own connection: ordinary `fetch`, redirects never followed. */
export const directOutbound: N8nOutbound = {
  async prepare(url) {
    return (init) =>
      fetch(url, {
        method: init.method,
        headers: init.headers,
        ...(init.body !== undefined ? { body: init.body } : {}),
        redirect: "manual",
        signal: init.signal,
      });
  },
};
