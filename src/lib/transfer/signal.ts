import { base64urlnopad } from '@scure/base';
import { deflateSync, inflateSync, strFromU8, strToU8 } from 'fflate';

import { hashParams, siteBase } from '@/lib/share/link';

/**
 * Compact WebRTC signaling codec for serverless LAN handshakes.
 *
 * Wire payload: `[typeByte, ...deflateRaw(prunedSdp)]` encoded as unpadded Base64URL.
 * - `typeByte`: `0` for offer, `1` for answer.
 * - Offer QR/link: `<siteBase>#/transfer?offer=<token>` (stays in `#` fragment, never sent to a server).
 * - Answer QR/code: `answer=<token>` (bare token without URL prefix to keep QR density low for laptop webcams).
 */

export const TRANSFER_ROUTE = '#/transfer';
export const OFFER_PARAM = 'offer';
export const ANSWER_PARAM = 'answer';

const TYPE_OFFER = 0;
const TYPE_ANSWER = 1;
const MAX_CANDIDATES = 8;

export type SignalType = 'offer' | 'answer';

export type SignalErrorReason =
  | 'empty'
  | 'notSignal'
  | 'notBase64url'
  | 'corrupt'
  | 'invalidSdp'
  | 'expectedOffer'
  | 'expectedAnswer';

export class SignalError extends Error {
  readonly reason: SignalErrorReason;

  constructor(reason: SignalErrorReason) {
    super(reason);
    this.name = 'SignalError';
    this.reason = reason;
  }
}

export interface ParsedCandidate {
  protocol: string;
  address: string;
  port: number;
  isMdns: boolean;
  isIpv4: boolean;
  isTcpActive: boolean;
  line: string;
}

export interface ParsedSignal {
  type: SignalType;
  sdp: string;
  candidateCount: number;
  mdnsCount: number;
}

const CANDIDATE_PREFIX = 'a=candidate:';

/** Parses ICE candidate lines from an SDP string for filtering and diagnostics. */
export function extractCandidates(sdp: string): ParsedCandidate[] {
  const candidates: ParsedCandidate[] = [];
  for (const rawLine of sdp.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith(CANDIDATE_PREFIX)) {
      continue;
    }
    // RFC 5245: a=candidate:<foundation> <component> <transport> <priority> <address> <port> typ <type> ...
    const parts = line.slice(CANDIDATE_PREFIX.length).split(/\s+/);
    if (parts.length < 8) {
      continue;
    }
    const protocol = (parts[2] ?? '').toLowerCase();
    const address = parts[4] ?? '';
    const port = Number(parts[5]);
    if (!address || !Number.isInteger(port) || port < 0 || port > 65535) {
      continue;
    }
    const tcpTypeIndex = parts.indexOf('tcptype');
    const isTcpActive = protocol === 'tcp' && tcpTypeIndex !== -1 && parts[tcpTypeIndex + 1] === 'active';
    const isMdns = address.endsWith('.local');
    const isIpv4 = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(address);
    candidates.push({ protocol, address, port, isMdns, isIpv4, isTcpActive, line });
  }
  return candidates;
}

function candidateRank(candidate: ParsedCandidate): number {
  if (candidate.protocol === 'udp' && candidate.isMdns) {
    return 0;
  }
  if (candidate.protocol === 'udp' && candidate.isIpv4) {
    return 1;
  }
  if (candidate.protocol === 'udp') {
    return 2;
  }
  if (!candidate.isTcpActive) {
    return 3;
  }
  return 4;
}

/**
 * Keeps every non-candidate SDP line intact for cross-browser compatibility,
 * while deduplicating and capping ICE candidates so multi-interface hosts (VPN/Docker)
 * do not bloat the QR code.
 */
export function pruneSdp(sdp: string): string {
  const lines = sdp
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');

  const parsed = extractCandidates(sdp);
  const seen = new Set<string>();
  const unique: ParsedCandidate[] = [];
  for (const candidate of parsed) {
    const key = `${candidate.protocol}:${candidate.address}:${candidate.port}`;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(candidate);
    }
  }

  const nonActive = unique.filter((candidate) => !candidate.isTcpActive);
  const pool = nonActive.length > 0 ? nonActive : unique;
  const keptLines = new Set(
    [...pool]
      .sort((a, b) => candidateRank(a) - candidateRank(b))
      .slice(0, MAX_CANDIDATES)
      .map((candidate) => candidate.line)
  );

  const emitted = new Set<string>();
  const output: string[] = [];
  for (const line of lines) {
    if (!line.startsWith(CANDIDATE_PREFIX)) {
      output.push(line);
    } else if (keptLines.has(line) && !emitted.has(line)) {
      emitted.add(line);
      output.push(line);
    }
  }

  return output.join('\n');
}

export function encodeSignal(type: SignalType, sdp: string): string {
  const pruned = pruneSdp(sdp);
  const compressed = deflateSync(strToU8(pruned), { level: 9 });
  const payload = new Uint8Array(compressed.length + 1);
  payload[0] = type === 'offer' ? TYPE_OFFER : TYPE_ANSWER;
  payload.set(compressed, 1);
  return base64urlnopad.encode(payload);
}

/** Full fragment link for the initiator's QR code so a phone camera can open the page directly. */
export function offerLink(token: string, base: string = siteBase()): string {
  return `${base}${TRANSFER_ROUTE}?${OFFER_PARAM}=${token}`;
}

/** Bare query-style code for the answerer's QR code (no URL prefix to keep it easy for laptop webcams). */
export function answerCode(token: string): string {
  return `${ANSWER_PARAM}=${token}`;
}

function extractToken(raw: string): { declaredType: SignalType | null; token: string } {
  const trimmed = raw.trim();
  if (trimmed === '') {
    throw new SignalError('empty');
  }

  // Full URL or hash route, e.g. `https://example.com/#/transfer?offer=…`
  const hashIndex = trimmed.indexOf('#');
  if (hashIndex !== -1) {
    const params = hashParams(trimmed.slice(hashIndex));
    const offer = params.get(OFFER_PARAM);
    if (offer) {
      return { declaredType: 'offer', token: offer.trim() };
    }
    const answer = params.get(ANSWER_PARAM);
    if (answer) {
      return { declaredType: 'answer', token: answer.trim() };
    }
    throw new SignalError('notSignal');
  }

  // Bare query string, e.g. `offer=…` or `answer=…`
  if (/^(?:offer|answer)=/.test(trimmed)) {
    const params = new URLSearchParams(trimmed);
    const offer = params.get(OFFER_PARAM);
    if (offer) {
      return { declaredType: 'offer', token: offer.trim() };
    }
    const answer = params.get(ANSWER_PARAM);
    if (answer) {
      return { declaredType: 'answer', token: answer.trim() };
    }
    throw new SignalError('notSignal');
  }

  // Reject unrelated URLs early with a clear reason.
  if (/^https?:\/\//i.test(trimmed) || /\s/.test(trimmed)) {
    throw new SignalError('notSignal');
  }

  return { declaredType: null, token: trimmed };
}

function isValidDataChannelSdp(sdp: string): boolean {
  return (
    sdp.startsWith('v=0\r\n') &&
    sdp.includes('\r\na=ice-ufrag:') &&
    sdp.includes('\r\na=ice-pwd:') &&
    sdp.includes('\r\na=fingerprint:')
  );
}

/** Decodes an offer/answer link, query string or bare token back into an RTCSessionDescriptionInit-ready SDP. */
export function parseSignal(raw: string, expected?: SignalType): ParsedSignal {
  const { declaredType, token } = extractToken(raw);

  let bytes: Uint8Array;
  try {
    bytes = base64urlnopad.decode(token);
  } catch {
    throw new SignalError('notBase64url');
  }

  if (bytes.length < 2) {
    throw new SignalError('corrupt');
  }

  let type: SignalType;
  if (bytes[0] === TYPE_OFFER) {
    type = 'offer';
  } else if (bytes[0] === TYPE_ANSWER) {
    type = 'answer';
  } else {
    throw new SignalError('corrupt');
  }

  if (declaredType !== null && declaredType !== type) {
    throw new SignalError('corrupt');
  }

  if (expected !== undefined && type !== expected) {
    throw new SignalError(expected === 'offer' ? 'expectedOffer' : 'expectedAnswer');
  }

  let text: string;
  try {
    text = strFromU8(inflateSync(bytes.subarray(1)));
  } catch {
    throw new SignalError('corrupt');
  }

  // RFC 4566 requires CRLF line endings; normalize unconditionally.
  const sdp = `${text
    .split(/\r?\n/)
    .filter((line) => line !== '')
    .join('\r\n')}\r\n`;

  if (!isValidDataChannelSdp(sdp)) {
    throw new SignalError('invalidSdp');
  }

  const candidates = extractCandidates(sdp);
  return {
    type,
    sdp,
    candidateCount: candidates.length,
    mdnsCount: candidates.filter((candidate) => candidate.isMdns).length,
  };
}
