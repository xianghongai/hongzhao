import { describe, expect, it } from 'vitest';

import { DENSE_VERSION, encodeQr } from '@/lib/qr/encode';
import {
  SignalError,
  answerCode,
  encodeSignal,
  extractCandidates,
  offerLink,
  parseSignal,
  pruneSdp,
} from '@/lib/transfer/signal';

const SAMPLE_OFFER_SDP = [
  'v=0',
  'o=- 4611731400430051336 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'a=group:BUNDLE 0',
  'a=extmap-allow-mixed',
  'a=msid-semantic: WMS',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 0.0.0.0',
  'a=candidate:28347123 1 udp 2113937151 c6ef2384-5f12-4a1b-8392-1249fa7b1234.local 54321 typ host generation 0 network-cost 999',
  'a=candidate:19283746 1 tcp 1518280447 c6ef2384-5f12-4a1b-8392-1249fa7b1234.local 9 typ host tcptype active generation 0',
  'a=ice-ufrag:abcd',
  'a=ice-pwd:abcdefghijklmnopqrstuvwx',
  'a=ice-options:trickle',
  'a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99',
  'a=setup:actpass',
  'a=mid:0',
  'a=sctp-port:5000',
  'a=max-message-size:262144',
  '',
].join('\r\n');

const SAMPLE_ANSWER_SDP = SAMPLE_OFFER_SDP.replace('a=setup:actpass', 'a=setup:active');

describe('extractCandidates', () => {
  it('parses udp mDNS and tcp active candidates', () => {
    const candidates = extractCandidates(SAMPLE_OFFER_SDP);
    expect(candidates).toHaveLength(2);
    expect(candidates[0]).toMatchObject({
      protocol: 'udp',
      address: 'c6ef2384-5f12-4a1b-8392-1249fa7b1234.local',
      port: 54321,
      isMdns: true,
      isIpv4: false,
      isTcpActive: false,
    });
    expect(candidates[1]).toMatchObject({
      protocol: 'tcp',
      port: 9,
      isTcpActive: true,
    });
  });
});

describe('pruneSdp', () => {
  it('drops tcp active candidates when udp candidates exist and keeps all other lines', () => {
    const pruned = pruneSdp(SAMPLE_OFFER_SDP);
    expect(pruned).toContain('54321 typ host');
    expect(pruned).not.toContain('tcptype active');
    expect(pruned).toContain('a=fingerprint:sha-256');
    expect(pruned).toContain('a=sctp-port:5000');
  });

  it('deduplicates identical candidates and caps total candidates at 8', () => {
    const extraCandidates = Array.from(
      { length: 12 },
      (_, index) => `a=candidate:${index + 1} 1 udp 2122260223 192.168.1.${index + 10} ${50000 + index} typ host`
    );
    const sdpWithMany = [
      'v=0',
      'a=ice-ufrag:abcd',
      'a=ice-pwd:abcdefghijklmnopqrstuvwx',
      'a=fingerprint:sha-256 AA:BB',
      extraCandidates[0],
      ...extraCandidates,
    ].join('\r\n');
    const pruned = pruneSdp(sdpWithMany);
    expect(extractCandidates(pruned)).toHaveLength(8);
  });
});

describe('encodeSignal and parseSignal', () => {
  it('round-trips an offer via bare token, query string and full link', () => {
    const token = encodeSignal('offer', SAMPLE_OFFER_SDP);
    const fullUrl = offerLink(token, 'https://example.com/hongzhao/');

    for (const input of [token, `offer=${token}`, fullUrl, `  ${fullUrl}  `]) {
      const parsed = parseSignal(input, 'offer');
      expect(parsed.type).toBe('offer');
      expect(parsed.candidateCount).toBe(1);
      expect(parsed.mdnsCount).toBe(1);
      expect(parsed.sdp.endsWith('\r\n')).toBe(true);
      expect(parsed.sdp).toContain('a=setup:actpass\r\n');
    }
  });

  it('round-trips an answer via answerCode and bare token', () => {
    const token = encodeSignal('answer', SAMPLE_ANSWER_SDP);
    const code = answerCode(token);
    expect(code).toBe(`answer=${token}`);

    for (const input of [token, code]) {
      const parsed = parseSignal(input, 'answer');
      expect(parsed.type).toBe('answer');
      expect(parsed.sdp).toContain('a=setup:active\r\n');
    }
  });

  it('fits a typical DataChannel offer link and answer code comfortably within a scannable QR code', () => {
    const offerToken = encodeSignal('offer', SAMPLE_OFFER_SDP);
    const answerToken = encodeSignal('answer', SAMPLE_ANSWER_SDP);
    const offerQr = encodeQr(offerLink(offerToken, 'https://example.com/hongzhao/'), 'L', DENSE_VERSION);
    const answerQr = encodeQr(answerCode(answerToken), 'L', DENSE_VERSION);
    expect(offerQr.ok).toBe(true);
    expect(answerQr.ok).toBe(true);
  });

  it('still encodes an 8-candidate mDNS offer link into a QR code without rejecting above DENSE_VERSION', () => {
    const mdnsCandidates = Array.from(
      { length: 8 },
      (_, index) =>
        `a=candidate:${10000000 + index * 1234567} 1 udp ${2113937151 - index * 100} ` +
        `c6ef238${index}-5f12-4a1b-8392-1249fa7b123${index}.local ${50000 + index * 111} typ host generation 0 network-id ${index + 1} network-cost 10`
    );
    const multiNicSdp = SAMPLE_OFFER_SDP.replace(
      /a=candidate:.*\r\na=candidate:.*\r\n/,
      `${mdnsCandidates.join('\r\n')}\r\n`
    );
    const offerToken = encodeSignal('offer', multiNicSdp);
    const qr = encodeQr(offerLink(offerToken, 'https://example.com/hongzhao/'), 'L');
    expect(qr.ok).toBe(true);
  });

  it('rejects mismatched signal types with clear reason codes', () => {
    const offerToken = encodeSignal('offer', SAMPLE_OFFER_SDP);
    const answerToken = encodeSignal('answer', SAMPLE_ANSWER_SDP);

    expect(() => parseSignal(offerToken, 'answer')).toThrowError(SignalError);
    try {
      parseSignal(offerToken, 'answer');
    } catch (error) {
      expect((error as SignalError).reason).toBe('expectedAnswer');
    }

    try {
      parseSignal(answerToken, 'offer');
    } catch (error) {
      expect((error as SignalError).reason).toBe('expectedOffer');
    }
  });

  it('rejects declared parameter mismatch, invalid base64url, unrelated URLs and empty strings', () => {
    const offerToken = encodeSignal('offer', SAMPLE_OFFER_SDP);

    const expectReason = (input: string, reason: string) => {
      try {
        parseSignal(input);
        expect.unreachable('Expected SignalError');
      } catch (error) {
        expect(error).toBeInstanceOf(SignalError);
        expect((error as SignalError).reason).toBe(reason);
      }
    };

    expectReason('   ', 'empty');
    expectReason('https://example.com/not-transfer', 'notSignal');
    expectReason('https://example.com/#/share?public_key=abc', 'notSignal');
    expectReason('not valid base64url!!!', 'notSignal');
    expectReason('answer=' + offerToken, 'corrupt');
    expectReason('!!!!', 'notBase64url');
    expectReason('AA', 'corrupt');
  });
});
