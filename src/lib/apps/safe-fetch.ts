import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import type { LookupFunction } from 'node:net';

/**
 * fetch() for addresses that somebody else supplied: webhooks, manifests, key sets.
 *
 * It connects only to public internet addresses. The host name is resolved once, every answer is checked and the
 * connection is pinned to a checked answer, so a name cannot answer one thing for the check and another for the
 * request. GET and HEAD follow up to three redirects and check each one again; other methods never follow them.
 *
 * SAFE_FETCH_ALLOWED_HOSTS (comma separated 'host' or 'host:port') lists internal hosts that stay reachable.
 * With NODE_ENV=development every address is allowed, so local receivers keep working.
 */

const MAX_REDIRECTS = 3;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BYTES = 1024 * 1024;

const nonPublic = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) {
  nonPublic.addSubnet(network, prefix, 'ipv4');
}
// IPv6 is an allow list: only global unicast, without the ranges inside it that carry or stand for other addresses.
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const nonPublicV6 = new BlockList();
for (const [network, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  nonPublicV6.addSubnet(network, prefix, 'ipv6');
}

export class UnsafeAddressError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeAddressError';
  }
}

export interface SafeFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  /** Largest response body that is read, 1 MiB by default. */
  maxBytes?: number;
  /** Keep the first maxBytes of a larger body instead of failing. For callers that only need the status. */
  truncate?: boolean;
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !nonPublic.check(address, 'ipv4');
  return family === 6 && globalV6.check(address, 'ipv6') && !nonPublicV6.check(address, 'ipv6');
}

/** Refuses the whole answer when any address in it is not public. IPv4 first: containers often have no IPv6 route. */
export function pickPublicAddress(addresses: LookupAddress[]): LookupAddress {
  const chosen = addresses.find((entry) => entry.family === 4) ?? addresses[0];
  if (!chosen || !addresses.every((entry) => isPublicAddress(entry.address))) {
    throw new UnsafeAddressError('The address must be on the public internet');
  }
  return chosen;
}

function isAllowedHost(url: URL): boolean {
  if (process.env.NODE_ENV === 'development') return true;
  const allowed = (process.env.SAFE_FETCH_ALLOWED_HOSTS ?? '').toLowerCase().split(',').map((host) => host.trim());
  return allowed.includes(url.host) || allowed.includes(url.hostname);
}

async function resolve(url: URL): Promise<LookupAddress> {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const family = isIP(hostname);
  const addresses = family ? [{ address: hostname, family }] : await lookup(hostname, { all: true, verbatim: true });
  const first = addresses.find((entry) => entry.family === 4) ?? addresses[0];
  if (first && isAllowedHost(url)) return first;
  return pickPublicAddress(addresses);
}

function parse(input: string | URL): URL {
  const url = new URL(input);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new UnsafeAddressError('Only http and https addresses are allowed');
  }
  if (url.username || url.password) throw new UnsafeAddressError('The address must not contain a user name or password');
  return url;
}

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((done, fail) => {
    const abort = () => fail(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    work.then(done, fail).finally(() => signal.removeEventListener('abort', abort));
  });
}

function send(
  url: URL,
  target: LookupAddress,
  method: string,
  options: SafeFetchOptions,
  signal: AbortSignal,
): Promise<Response> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const pinned: LookupFunction = (_hostname, lookupOptions, callback) => {
    if (lookupOptions.all) callback(null, [target]);
    else callback(null, target.address, target.family);
  };
  return new Promise((done, fail) => {
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
      method,
      // Bun needs the original host spelled out when a lookup pins the address.
      headers: {
        'Accept-Encoding': 'identity',
        ...options.headers,
        ...(options.body !== undefined && { 'Content-Length': String(Buffer.byteLength(options.body)) }),
        Host: url.host,
      },
      agent: false, // a connection of its own, never one that was opened without the address check
      lookup: pinned,
      signal,
      ...(url.protocol === 'https:' && !isIP(url.hostname.replace(/^\[|\]$/g, '')) && { servername: url.hostname }),
    }, (response) => {
      const status = response.statusCode ?? 0;
      const chunks: Buffer[] = [];
      let size = 0;
      const finish = () => {
        const headers = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          for (const item of Array.isArray(value) ? value : [value]) if (item !== undefined) headers.append(name, item);
        }
        const empty = method === 'HEAD' || status === 204 || status === 205 || status === 304;
        try {
          done(new Response(empty ? null : new Uint8Array(Buffer.concat(chunks)), {
            status, statusText: response.statusMessage ?? '', headers,
          }));
        } catch (error) {
          fail(error);
        }
      };
      response.on('data', (chunk: Buffer) => {
        const room = maxBytes - size;
        size += chunk.length;
        if (size <= maxBytes) return void chunks.push(chunk);
        if (options.truncate) {
          chunks.push(chunk.subarray(0, room));
          finish();
        } else {
          fail(new Error(`The response is larger than ${maxBytes} bytes`));
        }
        request.destroy();
      });
      response.on('end', finish);
      response.on('error', fail);
    });
    request.on('error', fail);
    request.end(options.body);
  });
}

export async function safeFetch(input: string | URL, options: SafeFetchOptions = {}): Promise<Response> {
  const signal = options.signal ?? AbortSignal.timeout(DEFAULT_TIMEOUT_MS);
  const method = (options.method ?? 'GET').toUpperCase();
  const follows = method === 'GET' || method === 'HEAD';
  let url = parse(input);
  let headers = options.headers;

  for (let hop = 0; ; hop++) {
    const target = await abortable(resolve(url), signal);
    const response = await abortable(send(url, target, method, { ...options, headers }, signal), signal);
    const location = response.headers.get('location');
    if (!follows || !location || ![301, 302, 303, 307, 308].includes(response.status)) return response;
    if (hop === MAX_REDIRECTS) throw new Error('Too many redirects');
    const next = parse(new URL(location, url));
    if (next.origin !== url.origin && headers) {
      headers = Object.fromEntries(
        Object.entries(headers).filter(([name]) => !/^(authorization|cookie|proxy-authorization)$/i.test(name)),
      );
    }
    url = next;
  }
}
