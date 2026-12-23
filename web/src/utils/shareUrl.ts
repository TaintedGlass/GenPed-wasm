/**
 * Shareable case links.
 *
 * Two forms, both served from the static index.html with no server routing:
 *   ?case=<presetId>   open a teaching preset directly
 *   #v1=<payload>      deflate-raw compressed, base64url-encoded pedigree JSON
 *
 * The encoded payload is produced by the same pedigree writer and validated on
 * decode through the same `parsePedigreeFile` the file importer uses, so a
 * link cannot smuggle a shape the importer would refuse. Giant charts above
 * the size cap fall back to the JSON export instead of producing a URL no one
 * can paste.
 */
import type { CouplePair, Person, SolverConfig } from '../types/genetics';
import { parsePedigreeFile, toPedigreeFile, type PedigreeFile } from './export';

export const SHARE_HASH_PREFIX = '#v1=';
/** Raw JSON byte cap for a share link; larger charts use JSON export. */
export const SHARE_LIMIT_BYTES = 8192;
/** Refuse an absurd decompressed payload before parsing it. */
const SHARE_DECOMPRESSED_LIMIT = 200_000;

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return null;
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((text.length + 3) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/** Encode a chart into the hash payload, or null when it is too large. */
export async function encodeChartShare(
  persons: Person[],
  config: SolverConfig,
  couples: string[] = [],
): Promise<string | null> {
  if (typeof CompressionStream === 'undefined' || typeof TextEncoder === 'undefined') return null;
  let document: ReturnType<typeof toPedigreeFile>;
  try {
    document = toPedigreeFile(persons, config, couples);
  } catch {
    return null;
  }
  const json = JSON.stringify(document);
  const bytes = new TextEncoder().encode(json);
  if (bytes.length > SHARE_LIMIT_BYTES) return null;
  const stream = new Blob([bytes as unknown as BlobPart])
    .stream()
    .pipeThrough(new CompressionStream('deflate-raw'));
  const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
  const token = `${SHARE_HASH_PREFIX}${toBase64Url(compressed)}`;
  return token.length > SHARE_LIMIT_BYTES ? null : token;
}

/** Decode and validate a hash payload through the pedigree-file importer. */
export async function decodeChartShare(hash: string): Promise<PedigreeFile | null> {
  if (!hash.startsWith(SHARE_HASH_PREFIX)) return null;
  if (typeof DecompressionStream === 'undefined') return null;
  const payload = hash.slice(SHARE_HASH_PREFIX.length);
  if (!payload || payload.length > SHARE_LIMIT_BYTES) return null;
  const compressed = fromBase64Url(payload);
  if (!compressed) return null;
  try {
    const stream = new Blob([compressed as unknown as BlobPart])
      .stream()
      .pipeThrough(new DecompressionStream('deflate-raw'));
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const parts: string[] = [];
    let length = 0;
    try {
      // Enforce the cap while reading, not after Response.text() has already
      // materialised a compression bomb. Count decoded text rather than UTF-8
      // bytes so this has exactly the old character-limit semantics even when
      // a multibyte character spans two input chunks.
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        length += chunk.length;
        if (length > SHARE_DECOMPRESSED_LIMIT) {
          await reader.cancel();
          return null;
        }
        parts.push(chunk);
      }
      const finalChunk = decoder.decode();
      length += finalChunk.length;
      if (length > SHARE_DECOMPRESSED_LIMIT) return null;
      parts.push(finalChunk);
    } finally {
      reader.releaseLock();
    }
    return parsePedigreeFile(parts.join(''));
  } catch {
    return null;
  }
}

/** Read the `?case=<presetId>` query param, or null when absent. */
export function readCasePresetId(search: string): string | null {
  const value = new URLSearchParams(search).get('case')?.trim();
  return value ? value : null;
}

/** Encode a chart into a full URL for the current page. */
export async function shareUrlForChart(
  originPath: string,
  persons: Person[],
  config: SolverConfig,
  couples: string[] = [],
): Promise<string | null> {
  const token = await encodeChartShare(persons, config, couples);
  if (!token) return null;
  const withoutHash = originPath.split('#')[0] ?? originPath;
  const [pathname, query] = withoutHash.split('?');
  if (!query) return `${withoutHash}${token}`;
  const kept = query.split('&').filter((part) => part && part.split('=')[0] !== 'case');
  const base = kept.length ? `${pathname}?${kept.join('&')}` : pathname;
  return `${base}${token}`;
}

export type { CouplePair };
