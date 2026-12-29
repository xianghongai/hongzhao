import { isLoopback, siteBase } from '@/lib/share/link';
import { encodeSignal, extractCandidates, parseSignal } from '@/lib/transfer/signal';

export type BrowserEngine = 'firefox' | 'safari' | 'chromium' | 'other';

export type CheckStatus = 'pass' | 'warn' | 'fail' | 'info';

export type EnvironmentOverall = 'ready' | 'warning' | 'blocked';

export type WebrtcCheckReason = 'supported' | 'unsupported' | 'initFailed';

export type CandidateCheckReason =
  | 'directIp'
  | 'mdnsOnly'
  | 'mdnsOnlyFirefox'
  | 'noCandidates'
  | 'noUsableCandidates'
  | 'skipped';

export type LoopbackCheckReason = 'connected' | 'iceFailed' | 'timeout' | 'error' | 'skipped';

export type CameraCheckReason = 'available' | 'insecureContext' | 'unavailable';

export type AdviceCode =
  | 'webrtcDisabled'
  | 'firefoxMdns'
  | 'firefoxBlocked'
  | 'safariHiddenCandidates'
  | 'candidatesBlocked'
  | 'loopbackFailed'
  | 'localhostUrl';

export interface CandidateSummary {
  total: number;
  usableCount: number;
  udpCount: number;
  mdnsCount: number;
  ipv4Count: number;
  ipv6Count: number;
}

export type LoopbackProbeResult =
  | { state: 'passed'; latencyMs: number }
  | { state: 'failed'; reason: 'iceFailed' | 'timeout' | 'error' }
  | { state: 'skipped' };

export interface EnvironmentProbeInput {
  browser: BrowserEngine;
  webrtcSupported: boolean;
  webrtcInitFailed?: boolean;
  candidates: CandidateSummary;
  loopback: LoopbackProbeResult;
  isSecureContext: boolean;
  hasGetUserMedia: boolean;
  isLoopbackUrl: boolean;
}

export interface TransferEnvironmentReport {
  overall: EnvironmentOverall;
  browser: BrowserEngine;
  candidates: CandidateSummary;
  latencyMs: number | null;
  checks: {
    webrtc: { status: CheckStatus; reason: WebrtcCheckReason };
    candidates: { status: CheckStatus; reason: CandidateCheckReason };
    loopback: { status: CheckStatus; reason: LoopbackCheckReason };
    camera: { status: CheckStatus; reason: CameraCheckReason };
  };
  advice: AdviceCode[];
}

export const EMPTY_CANDIDATE_SUMMARY: CandidateSummary = {
  total: 0,
  usableCount: 0,
  udpCount: 0,
  mdnsCount: 0,
  ipv4Count: 0,
  ipv6Count: 0,
};

const PROBE_CHANNEL_LABEL = 'hongzhao-env-probe';
const PROBE_PING = 'ping';
const PROBE_GATHER_TIMEOUT_MS = 2500;
const PROBE_LOOPBACK_TIMEOUT_MS = 4000;

/** Identifies the underlying browser engine so diagnostics can surface engine-specific WebRTC quirks. */
export function detectBrowserEngine(userAgent: string): BrowserEngine {
  // iOS browsers (FxiOS, CriOS, EdgiOS) all run on WebKit rather than Gecko/Blink.
  if (/\b(?:FxiOS|CriOS|EdgiOS)\//i.test(userAgent)) {
    return 'safari';
  }
  if (/\bFirefox\//i.test(userAgent) && !/\bSeamonkey\//i.test(userAgent)) {
    return 'firefox';
  }
  if (/\b(?:Chrome|Chromium|Edg|OPR|Brave)\//i.test(userAgent)) {
    return 'chromium';
  }
  if (/\bSafari\//i.test(userAgent)) {
    return 'safari';
  }
  return 'other';
}

function isLoopbackIp(address: string): boolean {
  const lower = address.toLowerCase();
  return lower === '::1' || lower === '0.0.0.0' || lower.startsWith('127.');
}

function isIpv6Address(address: string): boolean {
  return address.includes(':');
}

/** Summarizes local ICE candidates gathered in an SDP into actionable counts. */
export function summarizeCandidates(sdp: string): CandidateSummary {
  const parsed = extractCandidates(sdp);
  const seen = new Set<string>();
  let total = 0;
  let usableCount = 0;
  let udpCount = 0;
  let mdnsCount = 0;
  let ipv4Count = 0;
  let ipv6Count = 0;

  for (const candidate of parsed) {
    const key = `${candidate.protocol}:${candidate.address}:${candidate.port}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    total += 1;

    if (candidate.isTcpActive || isLoopbackIp(candidate.address)) {
      continue;
    }
    usableCount += 1;
    if (candidate.protocol === 'udp') {
      udpCount += 1;
    }
    if (candidate.isMdns) {
      mdnsCount += 1;
    } else if (candidate.isIpv4) {
      ipv4Count += 1;
    } else if (isIpv6Address(candidate.address)) {
      ipv6Count += 1;
    }
  }

  return { total, usableCount, udpCount, mdnsCount, ipv4Count, ipv6Count };
}

/** Classifies raw environment probe measurements into user-facing statuses and advice reason codes. */
export function evaluateTransferEnvironment(input: EnvironmentProbeInput): TransferEnvironmentReport {
  const cameraCheck: TransferEnvironmentReport['checks']['camera'] = !input.isSecureContext
    ? { status: 'info', reason: 'insecureContext' }
    : input.hasGetUserMedia
      ? { status: 'pass', reason: 'available' }
      : { status: 'info', reason: 'unavailable' };

  if (!input.webrtcSupported || input.webrtcInitFailed) {
    return {
      overall: 'blocked',
      browser: input.browser,
      candidates: EMPTY_CANDIDATE_SUMMARY,
      latencyMs: null,
      checks: {
        webrtc: { status: 'fail', reason: input.webrtcSupported ? 'initFailed' : 'unsupported' },
        candidates: { status: 'info', reason: 'skipped' },
        loopback: { status: 'info', reason: 'skipped' },
        camera: cameraCheck,
      },
      advice: ['webrtcDisabled'],
    };
  }

  const { candidates, browser } = input;
  const directIpCount = candidates.ipv4Count + candidates.ipv6Count;
  const advice: AdviceCode[] = [];

  let candidatesCheck: TransferEnvironmentReport['checks']['candidates'];
  if (candidates.total === 0) {
    candidatesCheck = {
      status: browser === 'safari' ? 'warn' : 'fail',
      reason: 'noCandidates',
    };
  } else if (candidates.usableCount === 0) {
    candidatesCheck = { status: 'fail', reason: 'noUsableCandidates' };
  } else if (directIpCount > 0) {
    candidatesCheck = { status: 'pass', reason: 'directIp' };
  } else if (browser === 'firefox') {
    candidatesCheck = { status: 'warn', reason: 'mdnsOnlyFirefox' };
  } else {
    candidatesCheck = { status: 'pass', reason: 'mdnsOnly' };
  }

  let loopbackCheck: TransferEnvironmentReport['checks']['loopback'];
  let latencyMs: number | null = null;
  if (input.loopback.state === 'passed') {
    loopbackCheck = { status: 'pass', reason: 'connected' };
    latencyMs = input.loopback.latencyMs;
  } else if (input.loopback.state === 'failed') {
    loopbackCheck = { status: 'fail', reason: input.loopback.reason };
  } else {
    loopbackCheck = { status: 'info', reason: 'skipped' };
  }

  let overall: EnvironmentOverall = 'ready';
  if (candidatesCheck.status === 'fail' || loopbackCheck.status === 'fail') {
    overall = 'blocked';
  } else if (candidatesCheck.status === 'warn') {
    overall = 'warning';
  }

  if (candidatesCheck.reason === 'noCandidates' || candidatesCheck.reason === 'noUsableCandidates') {
    if (browser === 'safari') {
      advice.push('safariHiddenCandidates');
    } else if (browser === 'firefox') {
      advice.push('firefoxBlocked');
    } else {
      advice.push('candidatesBlocked');
    }
  } else if (loopbackCheck.status === 'fail') {
    advice.push(browser === 'firefox' ? 'firefoxBlocked' : 'loopbackFailed');
  } else if (candidatesCheck.reason === 'mdnsOnlyFirefox') {
    advice.push('firefoxMdns');
  }

  if (input.isLoopbackUrl) {
    advice.push('localhostUrl');
  }

  return {
    overall,
    browser,
    candidates,
    latencyMs,
    checks: {
      webrtc: { status: 'pass', reason: 'supported' },
      candidates: candidatesCheck,
      loopback: loopbackCheck,
      camera: cameraCheck,
    },
    advice,
  };
}

function waitForProbeGathering(peer: RTCPeerConnection, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  if (peer.iceGatheringState === 'complete' || signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      peer.removeEventListener('icegatheringstatechange', onState);
      peer.removeEventListener('icecandidate', onCandidate);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const onState = () => {
      if (peer.iceGatheringState === 'complete') {
        finish();
      }
    };
    const onCandidate = (event: RTCPeerConnectionIceEvent) => {
      if (event.candidate === null) {
        finish();
      }
    };
    const timer = setTimeout(finish, timeoutMs);
    peer.addEventListener('icegatheringstatechange', onState);
    peer.addEventListener('icecandidate', onCandidate);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

function closePeerQuietly(peer: RTCPeerConnection | null): void {
  if (!peer) {
    return;
  }
  peer.oniceconnectionstatechange = null;
  peer.onconnectionstatechange = null;
  peer.ondatachannel = null;
  try {
    peer.close();
  } catch {
    // Ignore already-closed connections.
  }
}

function closeChannelQuietly(channel: RTCDataChannel | null): void {
  if (!channel) {
    return;
  }
  channel.onopen = null;
  channel.onclose = null;
  channel.onerror = null;
  channel.onmessage = null;
  try {
    channel.close();
  } catch {
    // Ignore already-closed channels.
  }
}

/**
 * Runs a strictly local, zero-network client environment check for LAN Transfer:
 * checks WebRTC support, gathers local ICE candidates with empty `iceServers`,
 * runs an in-tab loopback DataChannel handshake through the real signal codec,
 * and checks camera availability for QR scanning.
 */
export async function probeTransferEnvironment(signal?: AbortSignal): Promise<TransferEnvironmentReport> {
  const browser = detectBrowserEngine(typeof navigator !== 'undefined' ? navigator.userAgent : '');
  const isSecureContext = typeof window !== 'undefined' ? Boolean(window.isSecureContext) : false;
  const hasGetUserMedia =
    typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function';
  const isLoopbackUrl = typeof window !== 'undefined' ? isLoopback(siteBase()) : false;

  if (typeof RTCPeerConnection !== 'function') {
    return evaluateTransferEnvironment({
      browser,
      webrtcSupported: false,
      candidates: EMPTY_CANDIDATE_SUMMARY,
      loopback: { state: 'skipped' },
      isSecureContext,
      hasGetUserMedia,
      isLoopbackUrl,
    });
  }

  let offerPeer: RTCPeerConnection | null = null;
  let answerPeer: RTCPeerConnection | null = null;
  let offerChannel: RTCDataChannel | null = null;
  let answerChannel: RTCDataChannel | null = null;

  try {
    try {
      offerPeer = new RTCPeerConnection({ iceServers: [] });
      offerChannel = offerPeer.createDataChannel(PROBE_CHANNEL_LABEL, { ordered: true });
    } catch {
      return evaluateTransferEnvironment({
        browser,
        webrtcSupported: true,
        webrtcInitFailed: true,
        candidates: EMPTY_CANDIDATE_SUMMARY,
        loopback: { state: 'skipped' },
        isSecureContext,
        hasGetUserMedia,
        isLoopbackUrl,
      });
    }

    const offer = await offerPeer.createOffer();
    await offerPeer.setLocalDescription(offer);
    await waitForProbeGathering(offerPeer, PROBE_GATHER_TIMEOUT_MS, signal);

    if (signal?.aborted) {
      return evaluateTransferEnvironment({
        browser,
        webrtcSupported: true,
        candidates: EMPTY_CANDIDATE_SUMMARY,
        loopback: { state: 'skipped' },
        isSecureContext,
        hasGetUserMedia,
        isLoopbackUrl,
      });
    }

    const offerSdp = offerPeer.localDescription?.sdp ?? '';
    const candidates = summarizeCandidates(offerSdp);

    if (candidates.usableCount === 0) {
      return evaluateTransferEnvironment({
        browser,
        webrtcSupported: true,
        candidates,
        loopback: { state: 'skipped' },
        isSecureContext,
        hasGetUserMedia,
        isLoopbackUrl,
      });
    }

    const loopback = await runLoopbackHandshake(
      offerPeer,
      offerChannel,
      offerSdp,
      (peer) => {
        answerPeer = peer;
      },
      (channel) => {
        answerChannel = channel;
      },
      signal
    );

    return evaluateTransferEnvironment({
      browser,
      webrtcSupported: true,
      candidates,
      loopback,
      isSecureContext,
      hasGetUserMedia,
      isLoopbackUrl,
    });
  } catch {
    return evaluateTransferEnvironment({
      browser,
      webrtcSupported: true,
      webrtcInitFailed: offerPeer === null,
      candidates: EMPTY_CANDIDATE_SUMMARY,
      loopback: { state: 'failed', reason: 'error' },
      isSecureContext,
      hasGetUserMedia,
      isLoopbackUrl,
    });
  } finally {
    closeChannelQuietly(offerChannel);
    closeChannelQuietly(answerChannel);
    closePeerQuietly(offerPeer);
    closePeerQuietly(answerPeer);
  }
}

async function runLoopbackHandshake(
  offerPeer: RTCPeerConnection,
  offerChannel: RTCDataChannel,
  offerSdp: string,
  trackAnswerPeer: (peer: RTCPeerConnection) => void,
  trackAnswerChannel: (channel: RTCDataChannel) => void,
  signal?: AbortSignal
): Promise<LoopbackProbeResult> {
  const startedAt = performance.now();

  try {
    const parsedOffer = parseSignal(encodeSignal('offer', offerSdp), 'offer');
    const answerPeer = new RTCPeerConnection({ iceServers: [] });
    trackAnswerPeer(answerPeer);

    let resolveMessage: ((result: LoopbackProbeResult) => void) | null = null;
    const settledPromise = new Promise<LoopbackProbeResult>((resolve) => {
      let done = false;
      const finish = (result: LoopbackProbeResult) => {
        if (done) {
          return;
        }
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(result);
      };
      const onAbort = () => finish({ state: 'skipped' });
      const timer = setTimeout(() => finish({ state: 'failed', reason: 'timeout' }), PROBE_LOOPBACK_TIMEOUT_MS);
      signal?.addEventListener('abort', onAbort, { once: true });
      resolveMessage = finish;
    });

    const onPeerState = (peer: RTCPeerConnection) => () => {
      if (peer.iceConnectionState === 'failed' || peer.connectionState === 'failed') {
        resolveMessage?.({ state: 'failed', reason: 'iceFailed' });
      }
    };
    offerPeer.oniceconnectionstatechange = onPeerState(offerPeer);
    offerPeer.onconnectionstatechange = onPeerState(offerPeer);
    answerPeer.oniceconnectionstatechange = onPeerState(answerPeer);
    answerPeer.onconnectionstatechange = onPeerState(answerPeer);

    answerPeer.ondatachannel = (event) => {
      const channel = event.channel;
      trackAnswerChannel(channel);
      channel.onmessage = (messageEvent) => {
        if (messageEvent.data === PROBE_PING) {
          const latencyMs = Math.max(1, Math.round(performance.now() - startedAt));
          resolveMessage?.({ state: 'passed', latencyMs });
        }
      };
      channel.onerror = () => resolveMessage?.({ state: 'failed', reason: 'error' });
    };

    const sendPing = () => {
      try {
        offerChannel.send(PROBE_PING);
      } catch {
        resolveMessage?.({ state: 'failed', reason: 'error' });
      }
    };
    if (offerChannel.readyState === 'open') {
      sendPing();
    } else {
      offerChannel.onopen = sendPing;
    }
    offerChannel.onerror = () => resolveMessage?.({ state: 'failed', reason: 'error' });

    await answerPeer.setRemoteDescription({ type: 'offer', sdp: parsedOffer.sdp });
    const answer = await answerPeer.createAnswer();
    await answerPeer.setLocalDescription(answer);
    await waitForProbeGathering(answerPeer, PROBE_GATHER_TIMEOUT_MS, signal);

    if (signal?.aborted) {
      return { state: 'skipped' };
    }

    const answerSdp = answerPeer.localDescription?.sdp ?? '';
    const parsedAnswer = parseSignal(encodeSignal('answer', answerSdp), 'answer');
    await offerPeer.setRemoteDescription({ type: 'answer', sdp: parsedAnswer.sdp });

    return await settledPromise;
  } catch {
    return { state: 'failed', reason: 'error' };
  }
}
