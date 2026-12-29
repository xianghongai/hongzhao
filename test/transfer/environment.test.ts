import { describe, expect, it } from 'vitest';

import {
  EMPTY_CANDIDATE_SUMMARY,
  type EnvironmentProbeInput,
  detectBrowserEngine,
  evaluateTransferEnvironment,
  summarizeCandidates,
} from '@/lib/transfer/environment';

function baseInput(overrides: Partial<EnvironmentProbeInput> = {}): EnvironmentProbeInput {
  return {
    browser: 'chromium',
    webrtcSupported: true,
    candidates: {
      total: 1,
      usableCount: 1,
      udpCount: 1,
      mdnsCount: 1,
      ipv4Count: 0,
      ipv6Count: 0,
    },
    loopback: { state: 'passed', latencyMs: 16 },
    isSecureContext: true,
    hasGetUserMedia: true,
    isLoopbackUrl: false,
    ...overrides,
  };
}

describe('detectBrowserEngine', () => {
  it('identifies Gecko Firefox, Chromium, WebKit Safari and iOS WebKit wrappers', () => {
    expect(
      detectBrowserEngine('Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:136.0) Gecko/20100101 Firefox/136.0')
    ).toBe('firefox');
    expect(
      detectBrowserEngine(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36'
      )
    ).toBe('chromium');
    expect(
      detectBrowserEngine(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36 Edg/134.0.0.0'
      )
    ).toBe('chromium');
    expect(
      detectBrowserEngine(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15'
      )
    ).toBe('safari');
    // Firefox and Chrome on iOS use WebKit under the hood.
    expect(
      detectBrowserEngine(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/136.0 Mobile/15E148 Safari/605.1.15'
      )
    ).toBe('safari');
    expect(
      detectBrowserEngine(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/134.0.6998.33 Mobile/15E148 Safari/604.1'
      )
    ).toBe('safari');
    expect(detectBrowserEngine('CustomAgent/1.0')).toBe('other');
  });
});

describe('summarizeCandidates', () => {
  it('classifies mDNS, IPv4, IPv6, loopback and tcp-active candidates', () => {
    const sdp = [
      'v=0',
      'a=candidate:1 1 UDP 2122187007 8f5a3c12-4d3b-4c2a-9b1a-0123456789ab.local 54321 typ host',
      'a=candidate:1 1 UDP 2122187007 8f5a3c12-4d3b-4c2a-9b1a-0123456789ab.local 54321 typ host',
      'a=candidate:2 1 udp 2122260223 192.168.1.24 54322 typ host',
      'a=candidate:3 1 udp 2122252543 fe80::1 54323 typ host',
      'a=candidate:4 1 udp 2122000000 127.0.0.1 54324 typ host',
      'a=candidate:5 1 tcp 1518280447 192.168.1.24 9 typ host tcptype active',
    ].join('\r\n');

    expect(summarizeCandidates(sdp)).toEqual({
      total: 5,
      usableCount: 3,
      udpCount: 3,
      mdnsCount: 1,
      ipv4Count: 1,
      ipv6Count: 1,
    });
  });

  it('reports zero usable candidates when only loopback or tcp-active candidates exist', () => {
    const sdp = [
      'v=0',
      'a=candidate:1 1 udp 2122000000 127.0.0.1 54324 typ host',
      'a=candidate:2 1 tcp 1518280447 8f5a3c12.local 9 typ host tcptype active',
    ].join('\r\n');

    expect(summarizeCandidates(sdp)).toEqual({
      total: 2,
      usableCount: 0,
      udpCount: 0,
      mdnsCount: 0,
      ipv4Count: 0,
      ipv6Count: 0,
    });
  });
});

describe('evaluateTransferEnvironment', () => {
  it('marks Chromium with mDNS candidates and passing loopback as ready', () => {
    const report = evaluateTransferEnvironment(baseInput());
    expect(report.overall).toBe('ready');
    expect(report.checks.webrtc).toEqual({ status: 'pass', reason: 'supported' });
    expect(report.checks.candidates).toEqual({ status: 'pass', reason: 'mdnsOnly' });
    expect(report.checks.loopback).toEqual({ status: 'pass', reason: 'connected' });
    expect(report.checks.camera).toEqual({ status: 'pass', reason: 'available' });
    expect(report.latencyMs).toBe(16);
    expect(report.advice).toEqual([]);
  });

  it('warns Firefox users when only mDNS candidates are exposed and clears the warning when direct IP is available', () => {
    const mdnsReport = evaluateTransferEnvironment(baseInput({ browser: 'firefox' }));
    expect(mdnsReport.overall).toBe('warning');
    expect(mdnsReport.checks.candidates).toEqual({ status: 'warn', reason: 'mdnsOnlyFirefox' });
    expect(mdnsReport.advice).toEqual(['firefoxMdns']);

    const directIpReport = evaluateTransferEnvironment(
      baseInput({
        browser: 'firefox',
        candidates: {
          total: 1,
          usableCount: 1,
          udpCount: 1,
          mdnsCount: 0,
          ipv4Count: 1,
          ipv6Count: 0,
        },
      })
    );
    expect(directIpReport.overall).toBe('ready');
    expect(directIpReport.checks.candidates).toEqual({ status: 'pass', reason: 'directIp' });
    expect(directIpReport.advice).toEqual([]);
  });

  it('blocks Firefox and Chromium when zero candidates are gathered, while warning Safari', () => {
    const firefoxReport = evaluateTransferEnvironment(
      baseInput({ browser: 'firefox', candidates: EMPTY_CANDIDATE_SUMMARY, loopback: { state: 'skipped' } })
    );
    expect(firefoxReport.overall).toBe('blocked');
    expect(firefoxReport.checks.candidates).toEqual({ status: 'fail', reason: 'noCandidates' });
    expect(firefoxReport.checks.loopback).toEqual({ status: 'info', reason: 'skipped' });
    expect(firefoxReport.advice).toEqual(['firefoxBlocked']);

    const safariReport = evaluateTransferEnvironment(
      baseInput({ browser: 'safari', candidates: EMPTY_CANDIDATE_SUMMARY, loopback: { state: 'skipped' } })
    );
    expect(safariReport.overall).toBe('warning');
    expect(safariReport.checks.candidates).toEqual({ status: 'warn', reason: 'noCandidates' });
    expect(safariReport.advice).toEqual(['safariHiddenCandidates']);

    const chromeReport = evaluateTransferEnvironment(
      baseInput({ browser: 'chromium', candidates: EMPTY_CANDIDATE_SUMMARY, loopback: { state: 'skipped' } })
    );
    expect(chromeReport.overall).toBe('blocked');
    expect(chromeReport.advice).toEqual(['candidatesBlocked']);
  });

  it('blocks when local loopback fails or WebRTC is unavailable', () => {
    const loopbackFail = evaluateTransferEnvironment(
      baseInput({ browser: 'chromium', loopback: { state: 'failed', reason: 'timeout' } })
    );
    expect(loopbackFail.overall).toBe('blocked');
    expect(loopbackFail.checks.loopback).toEqual({ status: 'fail', reason: 'timeout' });
    expect(loopbackFail.advice).toEqual(['loopbackFailed']);

    const firefoxLoopbackFail = evaluateTransferEnvironment(
      baseInput({ browser: 'firefox', loopback: { state: 'failed', reason: 'iceFailed' } })
    );
    expect(firefoxLoopbackFail.overall).toBe('blocked');
    expect(firefoxLoopbackFail.advice).toEqual(['firefoxBlocked']);

    const unsupported = evaluateTransferEnvironment(
      baseInput({ webrtcSupported: false, candidates: EMPTY_CANDIDATE_SUMMARY, loopback: { state: 'skipped' } })
    );
    expect(unsupported.overall).toBe('blocked');
    expect(unsupported.checks.webrtc).toEqual({ status: 'fail', reason: 'unsupported' });
    expect(unsupported.advice).toEqual(['webrtcDisabled']);
  });

  it('keeps overall ready on plain HTTP while noting camera unavailability and localhost links', () => {
    const report = evaluateTransferEnvironment(
      baseInput({ isSecureContext: false, hasGetUserMedia: false, isLoopbackUrl: true })
    );
    expect(report.overall).toBe('ready');
    expect(report.checks.camera).toEqual({ status: 'info', reason: 'insecureContext' });
    expect(report.advice).toEqual(['localhostUrl']);
  });
});
