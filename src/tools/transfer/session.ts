import { useSyncExternalStore } from 'react';

import {
  CHUNK_SIZE,
  DATA_CHANNEL_LABEL,
  HIGH_WATER_MARK,
  LOW_WATER_MARK,
  MAX_FILE_SIZE,
  MAX_TEXT_LENGTH,
  generateTransferId,
  parseControlMessage,
  sanitizeFileName,
  serializeControlMessage,
} from '@/lib/transfer/protocol';
import { encodeSignal, extractCandidates, parseSignal } from '@/lib/transfer/signal';

export type ConnectionPhase =
  | 'idle'
  | 'gathering-offer'
  | 'waiting-answer'
  | 'gathering-answer'
  | 'waiting-connect'
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'failed';

export type Role = 'initiator' | 'responder' | null;

export type SessionFailureReason = 'unsupported' | 'gatherFailed' | 'iceFailed' | 'connectTimeout' | 'peerError';

export interface TextItem {
  kind: 'text';
  id: string;
  direction: 'sent' | 'received';
  text: string;
  at: Date;
}

export interface FileItem {
  kind: 'file';
  id: string;
  direction: 'sent' | 'received';
  name: string;
  size: number;
  mime: string;
  url: string;
  blob: Blob;
  at: Date;
}

export type TransferItem = TextItem | FileItem;

export interface ActiveTransfer {
  id: string;
  direction: 'sending' | 'receiving';
  name: string;
  size: number;
  transferred: number;
  speed: number;
}

export interface TransferSnapshot {
  phase: ConnectionPhase;
  role: Role;
  offerToken: string | null;
  answerToken: string | null;
  localCandidateCount: number;
  remoteCandidateCount: number;
  slowConnect: boolean;
  failureReason: SessionFailureReason | null;
  items: readonly TransferItem[];
  activeTransfer: ActiveTransfer | null;
  queuedFiles: number;
}

interface IncomingFileState {
  id: string;
  name: string;
  size: number;
  mime: string;
  chunks: ArrayBuffer[];
  received: number;
  startedAt: number;
  lastProgressAt: number;
}

const ICE_GATHER_TIMEOUT_MS = 3000;
const SLOW_CONNECT_HINT_MS = 8000;
const CONNECT_TIMEOUT_MS = 25_000;
const PROGRESS_THROTTLE_MS = 100;

/**
 * Peer connection and transfer items live in module memory only:
 * they survive switching between tools and disappear completely when the tab closes or reloads.
 */
function initialSnapshot(): TransferSnapshot {
  return {
    phase: 'idle',
    role: null,
    offerToken: null,
    answerToken: null,
    localCandidateCount: 0,
    remoteCandidateCount: 0,
    slowConnect: false,
    failureReason: null,
    items: [],
    activeTransfer: null,
    queuedFiles: 0,
  };
}

let snapshot: TransferSnapshot = initialSnapshot();
const listeners = new Set<() => void>();

let pc: RTCPeerConnection | null = null;
let dc: RTCDataChannel | null = null;
let sessionSeq = 0;
let slowTimer: ReturnType<typeof setTimeout> | undefined;
let failTimer: ReturnType<typeof setTimeout> | undefined;

let incomingFile: IncomingFileState | null = null;
const outgoingQueue: File[] = [];
let sending = false;
let cancelledTransferId: string | null = null;
/** All blob URLs created in the current session, revoked together on full reset. */
const createdBlobUrls = new Set<string>();

function commit(patch: Partial<TransferSnapshot>): void {
  snapshot = { ...snapshot, ...patch };
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTransferSession(): TransferSnapshot {
  return useSyncExternalStore(subscribe, () => snapshot);
}

export function isWebRtcSupported(): boolean {
  return typeof RTCPeerConnection === 'function';
}

function clearTimers(): void {
  clearTimeout(slowTimer);
  clearTimeout(failTimer);
  slowTimer = undefined;
  failTimer = undefined;
}

function teardownTransport(sendBye: boolean, deferClose = false): void {
  clearTimers();
  const prevDc = dc;
  const prevPc = pc;
  dc = null;
  pc = null;

  let sentBye = false;
  if (sendBye && prevDc && prevDc.readyState === 'open') {
    try {
      prevDc.send(serializeControlMessage({ t: 'bye' }));
      sentBye = true;
    } catch {
      // Best-effort notice before closing.
    }
  }
  if (prevDc) {
    prevDc.onopen = null;
    prevDc.onclose = null;
    prevDc.onerror = null;
    prevDc.onmessage = null;
  }
  if (prevPc) {
    prevPc.oniceconnectionstatechange = null;
    prevPc.onconnectionstatechange = null;
    prevPc.ondatachannel = null;
  }

  const closeNow = () => {
    try {
      prevDc?.close();
    } catch {
      // Ignore already-closed channels.
    }
    try {
      prevPc?.close();
    } catch {
      // Ignore already-closed peer connections.
    }
  };

  // Give the SCTP/UDP thread a brief moment to flush `{ t: 'bye' }` before tearing down the socket.
  if (sentBye && deferClose) {
    setTimeout(closeNow, 120);
  } else {
    closeNow();
  }

  incomingFile = null;
  outgoingQueue.length = 0;
  sending = false;
  cancelledTransferId = null;
}

function revokeAllBlobUrls(): void {
  for (const url of createdBlobUrls) {
    URL.revokeObjectURL(url);
  }
  createdBlobUrls.clear();
}

function trackBlobUrl(blob: Blob): string {
  const url = URL.createObjectURL(blob);
  createdBlobUrls.add(url);
  return url;
}

function waitForIceGathering(peer: RTCPeerConnection, timeoutMs: number): Promise<void> {
  if (peer.iceGatheringState === 'complete') {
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
  });
}

function startConnectTimers(seq: number): void {
  clearTimers();
  slowTimer = setTimeout(() => {
    if (seq === sessionSeq && (snapshot.phase === 'connecting' || snapshot.phase === 'waiting-connect')) {
      commit({ slowConnect: true });
    }
  }, SLOW_CONNECT_HINT_MS);
  failTimer = setTimeout(() => {
    if (seq === sessionSeq && snapshot.phase === 'connecting') {
      teardownTransport(false);
      commit({
        phase: 'failed',
        slowConnect: false,
        failureReason: 'connectTimeout',
        activeTransfer: null,
        queuedFiles: 0,
      });
    }
  }, CONNECT_TIMEOUT_MS);
}

function createPeer(seq: number): RTCPeerConnection {
  // Strictly empty iceServers: zero STUN/TURN, zero remote servers.
  const peer = new RTCPeerConnection({ iceServers: [] });
  pc = peer;

  const handleState = () => {
    if (seq !== sessionSeq) {
      return;
    }
    const ice = peer.iceConnectionState;
    const conn = peer.connectionState;
    if (ice === 'failed' || conn === 'failed') {
      teardownTransport(false);
      commit({
        phase: 'failed',
        slowConnect: false,
        failureReason: 'iceFailed',
        activeTransfer: null,
        queuedFiles: 0,
      });
    } else if (conn === 'closed' && snapshot.phase === 'connected') {
      teardownTransport(false);
      commit({
        phase: 'disconnected',
        slowConnect: false,
        activeTransfer: null,
        queuedFiles: 0,
      });
    }
  };

  peer.oniceconnectionstatechange = handleState;
  peer.onconnectionstatechange = handleState;
  return peer;
}

function handleIncomingBinary(buffer: ArrayBuffer, seq: number): void {
  if (seq !== sessionSeq || incomingFile === null) {
    return;
  }
  incomingFile.chunks.push(buffer);
  incomingFile.received += buffer.byteLength;

  // Guard against a corrupt/oversized stream exceeding declared file size.
  if (incomingFile.received > incomingFile.size + CHUNK_SIZE || incomingFile.received > MAX_FILE_SIZE) {
    incomingFile = null;
    commit({ activeTransfer: null });
    return;
  }

  const now = Date.now();
  if (now - incomingFile.lastProgressAt >= PROGRESS_THROTTLE_MS || incomingFile.received >= incomingFile.size) {
    incomingFile.lastProgressAt = now;
    const elapsedSec = Math.max(0.05, (now - incomingFile.startedAt) / 1000);
    commit({
      activeTransfer: {
        id: incomingFile.id,
        direction: 'receiving',
        name: incomingFile.name,
        size: incomingFile.size,
        transferred: Math.min(incomingFile.received, incomingFile.size),
        speed: incomingFile.received / elapsedSec,
      },
    });
  }
}

function handleIncomingControl(raw: string, seq: number): void {
  if (seq !== sessionSeq) {
    return;
  }
  const msg = parseControlMessage(raw);
  if (msg === null) {
    return;
  }

  switch (msg.t) {
    case 'text': {
      const item: TextItem = {
        kind: 'text',
        id: msg.id,
        direction: 'received',
        text: msg.text,
        at: new Date(),
      };
      commit({ items: [item, ...snapshot.items] });
      break;
    }
    case 'file-start': {
      incomingFile = {
        id: msg.id,
        name: msg.name,
        size: msg.size,
        mime: msg.mime,
        chunks: [],
        received: 0,
        startedAt: Date.now(),
        lastProgressAt: 0,
      };
      commit({
        activeTransfer: {
          id: msg.id,
          direction: 'receiving',
          name: msg.name,
          size: msg.size,
          transferred: 0,
          speed: 0,
        },
      });
      break;
    }
    case 'file-end': {
      if (incomingFile && incomingFile.id === msg.id) {
        const finished = incomingFile;
        incomingFile = null;
        if (finished.received === finished.size) {
          const blob = new Blob(finished.chunks, { type: finished.mime || 'application/octet-stream' });
          const item: FileItem = {
            kind: 'file',
            id: finished.id,
            direction: 'received',
            name: finished.name,
            size: finished.size,
            mime: finished.mime,
            url: trackBlobUrl(blob),
            blob,
            at: new Date(),
          };
          commit({ items: [item, ...snapshot.items], activeTransfer: null });
        } else {
          commit({ activeTransfer: null });
        }
      }
      break;
    }
    case 'file-cancel': {
      if (incomingFile && incomingFile.id === msg.id) {
        incomingFile = null;
        commit({ activeTransfer: null });
      }
      if (sending && snapshot.activeTransfer?.id === msg.id) {
        cancelledTransferId = msg.id;
      }
      break;
    }
    case 'bye': {
      teardownTransport(false);
      commit({
        phase: 'disconnected',
        slowConnect: false,
        activeTransfer: null,
        queuedFiles: 0,
      });
      break;
    }
  }
}

function attachChannel(channel: RTCDataChannel, seq: number): void {
  dc = channel;
  channel.binaryType = 'arraybuffer';
  channel.bufferedAmountLowThreshold = LOW_WATER_MARK;

  const markOpen = () => {
    if (seq !== sessionSeq) {
      return;
    }
    clearTimers();
    commit({
      phase: 'connected',
      slowConnect: false,
      failureReason: null,
    });
  };

  if (channel.readyState === 'open') {
    markOpen();
  } else {
    channel.onopen = markOpen;
  }

  channel.onclose = () => {
    if (seq !== sessionSeq) {
      return;
    }
    if (snapshot.phase === 'connected') {
      teardownTransport(false);
      commit({
        phase: 'disconnected',
        slowConnect: false,
        activeTransfer: null,
        queuedFiles: 0,
      });
    }
  };

  channel.onmessage = (event) => {
    if (seq !== sessionSeq) {
      return;
    }
    if (typeof event.data === 'string') {
      handleIncomingControl(event.data, seq);
    } else if (event.data instanceof ArrayBuffer) {
      handleIncomingBinary(event.data, seq);
    } else if (event.data instanceof Blob) {
      void event.data.arrayBuffer().then((buffer) => handleIncomingBinary(buffer, seq));
    }
  };
}

/** Starts a new LAN session as the initiator and gathers local ICE candidates into an offer token. */
export async function startAsInitiator(): Promise<void> {
  if (!isWebRtcSupported()) {
    commit({ phase: 'failed', failureReason: 'unsupported' });
    return;
  }
  teardownTransport(true);
  sessionSeq += 1;
  const seq = sessionSeq;

  commit({
    phase: 'gathering-offer',
    role: 'initiator',
    offerToken: null,
    answerToken: null,
    localCandidateCount: 0,
    remoteCandidateCount: 0,
    slowConnect: false,
    failureReason: null,
    activeTransfer: null,
    queuedFiles: 0,
  });

  try {
    const peer = createPeer(seq);
    const channel = peer.createDataChannel(DATA_CHANNEL_LABEL, { ordered: true });
    attachChannel(channel, seq);

    const offer = await peer.createOffer();
    await peer.setLocalDescription(offer);
    await waitForIceGathering(peer, ICE_GATHER_TIMEOUT_MS);

    if (seq !== sessionSeq) {
      return;
    }
    const sdp = peer.localDescription?.sdp ?? '';
    const token = encodeSignal('offer', sdp);
    commit({
      phase: 'waiting-answer',
      offerToken: token,
      localCandidateCount: extractCandidates(sdp).length,
    });
  } catch {
    if (seq !== sessionSeq) {
      return;
    }
    teardownTransport(false);
    commit({ phase: 'failed', failureReason: 'gatherFailed' });
  }
}

/**
 * Joins a peer's offer (link, query string or bare token) as the responder and produces an answer token.
 * Throws `SignalError` if the input is not a valid offer.
 */
export async function acceptOffer(rawOffer: string): Promise<void> {
  if (!isWebRtcSupported()) {
    commit({ phase: 'failed', failureReason: 'unsupported' });
    return;
  }
  const parsed = parseSignal(rawOffer, 'offer');

  teardownTransport(true);
  sessionSeq += 1;
  const seq = sessionSeq;

  commit({
    phase: 'gathering-answer',
    role: 'responder',
    offerToken: null,
    answerToken: null,
    localCandidateCount: 0,
    remoteCandidateCount: parsed.candidateCount,
    slowConnect: false,
    failureReason: null,
    activeTransfer: null,
    queuedFiles: 0,
  });

  try {
    const peer = createPeer(seq);
    peer.ondatachannel = (event) => attachChannel(event.channel, seq);

    await peer.setRemoteDescription({ type: 'offer', sdp: parsed.sdp });
    const answer = await peer.createAnswer();
    await peer.setLocalDescription(answer);
    await waitForIceGathering(peer, ICE_GATHER_TIMEOUT_MS);

    if (seq !== sessionSeq) {
      return;
    }
    const sdp = peer.localDescription?.sdp ?? '';
    const token = encodeSignal('answer', sdp);
    commit({
      phase: 'waiting-connect',
      answerToken: token,
      localCandidateCount: extractCandidates(sdp).length,
    });
    startConnectTimers(seq);
  } catch {
    if (seq !== sessionSeq) {
      return;
    }
    teardownTransport(false);
    commit({ phase: 'failed', failureReason: 'peerError' });
  }
}

/**
 * Applies the responder's answer to the initiator's waiting PeerConnection.
 * Throws `SignalError` if the input is not a valid answer.
 */
export async function acceptAnswer(rawAnswer: string): Promise<void> {
  const parsed = parseSignal(rawAnswer, 'answer');
  if (!pc || snapshot.phase !== 'waiting-answer') {
    return;
  }
  const seq = sessionSeq;

  commit({
    phase: 'connecting',
    remoteCandidateCount: parsed.candidateCount,
    slowConnect: false,
    failureReason: null,
  });
  startConnectTimers(seq);

  try {
    await pc.setRemoteDescription({ type: 'answer', sdp: parsed.sdp });
  } catch {
    if (seq !== sessionSeq) {
      return;
    }
    teardownTransport(false);
    commit({ phase: 'failed', failureReason: 'peerError' });
  }
}

export function sendText(text: string): boolean {
  if (!dc || dc.readyState !== 'open') {
    return false;
  }
  const trimmed = text.slice(0, MAX_TEXT_LENGTH);
  if (trimmed === '') {
    return false;
  }
  const id = generateTransferId();
  dc.send(serializeControlMessage({ t: 'text', id, text: trimmed }));
  const item: TextItem = {
    kind: 'text',
    id,
    direction: 'sent',
    text: trimmed,
    at: new Date(),
  };
  commit({ items: [item, ...snapshot.items] });
  return true;
}

function waitForBufferLow(channel: RTCDataChannel, seq: number): Promise<boolean> {
  if (channel.readyState !== 'open' || seq !== sessionSeq) {
    return Promise.resolve(false);
  }
  if (channel.bufferedAmount <= HIGH_WATER_MARK) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const cleanup = () => {
      channel.removeEventListener('bufferedamountlow', onLow);
      channel.removeEventListener('close', onClose);
    };
    const onLow = () => {
      cleanup();
      resolve(channel.readyState === 'open' && seq === sessionSeq);
    };
    const onClose = () => {
      cleanup();
      resolve(false);
    };
    channel.addEventListener('bufferedamountlow', onLow);
    channel.addEventListener('close', onClose);
  });
}

async function pumpOutgoingQueue(seq: number): Promise<void> {
  if (sending) {
    return;
  }
  sending = true;
  try {
    while (outgoingQueue.length > 0) {
      if (seq !== sessionSeq || !dc || dc.readyState !== 'open') {
        break;
      }
      const file = outgoingQueue.shift()!;
      const id = generateTransferId();
      const safeName = sanitizeFileName(file.name);
      const mime = file.type || '';
      const startedAt = Date.now();
      let lastProgressAt = 0;

      commit({
        queuedFiles: outgoingQueue.length,
        activeTransfer: {
          id,
          direction: 'sending',
          name: safeName,
          size: file.size,
          transferred: 0,
          speed: 0,
        },
      });

      dc.send(
        serializeControlMessage({
          t: 'file-start',
          id,
          name: safeName,
          size: file.size,
          mime,
        })
      );

      let offset = 0;
      let aborted = false;

      while (offset < file.size) {
        if (seq !== sessionSeq || !dc || dc.readyState !== 'open' || cancelledTransferId === id) {
          aborted = true;
          break;
        }
        if (dc.bufferedAmount > HIGH_WATER_MARK) {
          const ok = await waitForBufferLow(dc, seq);
          if (!ok || cancelledTransferId === id) {
            aborted = true;
            break;
          }
        }
        const end = Math.min(offset + CHUNK_SIZE, file.size);
        const chunk = await file.slice(offset, end).arrayBuffer();
        if (seq !== sessionSeq || !dc || dc.readyState !== 'open' || cancelledTransferId === id) {
          aborted = true;
          break;
        }
        dc.send(chunk);
        offset = end;

        const now = Date.now();
        if (now - lastProgressAt >= PROGRESS_THROTTLE_MS || offset >= file.size) {
          lastProgressAt = now;
          const elapsedSec = Math.max(0.05, (now - startedAt) / 1000);
          commit({
            activeTransfer: {
              id,
              direction: 'sending',
              name: safeName,
              size: file.size,
              transferred: offset,
              speed: offset / elapsedSec,
            },
          });
        }
      }

      if (aborted) {
        cancelledTransferId = null;
        if (seq === sessionSeq && dc && dc.readyState === 'open') {
          dc.send(serializeControlMessage({ t: 'file-cancel', id }));
        }
        if (seq === sessionSeq) {
          commit({ activeTransfer: null, queuedFiles: outgoingQueue.length });
        }
        continue;
      }

      if (seq === sessionSeq && dc && dc.readyState === 'open') {
        dc.send(serializeControlMessage({ t: 'file-end', id }));
        const item: FileItem = {
          kind: 'file',
          id,
          direction: 'sent',
          name: safeName,
          size: file.size,
          mime,
          url: trackBlobUrl(file),
          blob: file,
          at: new Date(),
        };
        commit({
          items: [item, ...snapshot.items],
          activeTransfer: null,
          queuedFiles: outgoingQueue.length,
        });
      }
    }
  } finally {
    sending = false;
    if (seq === sessionSeq) {
      commit({ activeTransfer: null, queuedFiles: outgoingQueue.length });
    }
  }
}

/** Queues one or more files for sequential streaming over the DataChannel. */
export function enqueueFiles(files: Iterable<File>): { accepted: number; tooLarge: string[] } {
  if (!dc || dc.readyState !== 'open') {
    return { accepted: 0, tooLarge: [] };
  }
  const tooLarge: string[] = [];
  let accepted = 0;
  for (const file of files) {
    if (file.size > MAX_FILE_SIZE) {
      tooLarge.push(file.name);
    } else {
      outgoingQueue.push(file);
      accepted += 1;
    }
  }
  if (accepted > 0) {
    commit({ queuedFiles: outgoingQueue.length });
    void pumpOutgoingQueue(sessionSeq);
  }
  return { accepted, tooLarge };
}

export function cancelActiveTransfer(): void {
  const active = snapshot.activeTransfer;
  if (!active) {
    return;
  }
  if (active.direction === 'sending') {
    cancelledTransferId = active.id;
  } else if (incomingFile && incomingFile.id === active.id) {
    incomingFile = null;
    if (dc && dc.readyState === 'open') {
      dc.send(serializeControlMessage({ t: 'file-cancel', id: active.id }));
    }
    commit({ activeTransfer: null });
  }
}

/** Closes the peer connection while keeping already-received items available to copy or download. */
export function disconnectSession(): void {
  teardownTransport(true, true);
  sessionSeq += 1;
  commit({
    phase: snapshot.items.length > 0 ? 'disconnected' : 'idle',
    role: null,
    offerToken: null,
    answerToken: null,
    localCandidateCount: 0,
    remoteCandidateCount: 0,
    slowConnect: false,
    failureReason: null,
    activeTransfer: null,
    queuedFiles: 0,
  });
}

/** Drops the connection and clears every item and object URL from memory. */
export function resetSession(): void {
  teardownTransport(true, true);
  sessionSeq += 1;
  revokeAllBlobUrls();
  snapshot = initialSnapshot();
  listeners.forEach((listener) => listener());
}

export function removeItem(id: string): { item: TransferItem; index: number } | null {
  const index = snapshot.items.findIndex((item) => item.id === id);
  if (index === -1) {
    return null;
  }
  const item = snapshot.items[index]!;
  commit({ items: snapshot.items.filter((entry) => entry.id !== id) });
  return { item, index };
}

export function restoreItem(item: TransferItem, index: number): void {
  if (snapshot.items.some((entry) => entry.id === item.id)) {
    return;
  }
  const next = [...snapshot.items];
  next.splice(Math.min(index, next.length), 0, item);
  commit({ items: next });
}

export function clearItems(): readonly TransferItem[] {
  const previous = snapshot.items;
  commit({ items: [] });
  return previous;
}

export function restoreItems(previous: readonly TransferItem[]): void {
  const seen = new Set(snapshot.items.map((item) => item.id));
  commit({ items: [...previous.filter((item) => !seen.has(item.id)), ...snapshot.items] });
}

// Best-effort goodbye when the user closes or reloads the tab so the peer updates promptly.
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    teardownTransport(true);
  });
}
