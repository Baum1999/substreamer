/**
 * Eingabevalidierung für alles, was ein Peer über den WebRTC-Mesh schickt
 * (PROTOCOL.md v1.3, P2P-Data-Plane) — Pendant zu Feishins validate.ts.
 *
 * Ein Peer gilt als potenziell böswillig: Jede Nachricht wird gegen ein
 * festes Schema geprüft, bevor sie irgendwo Zustand verändert. Für die
 * WebRTC-Signaling-Payload gilt dasselbe — sie kommt zwar über das Relay,
 * ist aber Peer-kontrolliert (das Relay leitet sie uninterpretiert weiter).
 */

// Größenlimits (Zeichen des JSON-Strings bzw. SDP/ICE-Felder)
export const MAX_MESH_MESSAGE_CHARS = 1_000_000; // state inkl. voller Queue
export const MAX_SDP_CHARS = 20_000;
export const MAX_CANDIDATE_CHARS = 2_000;
export const MAX_DEVICE_ID_CHARS = 128;
/** Obergrenze für Queue-Indizes (play_index/remove) — plausible Playlisten. */
const MAX_QUEUE_INDEX = 100_000;
/** Obergrenze der play_tracks-Queue — deckt sich mit MAX_QUEUE_LENGTH des Relays (PROTOCOL.md v2.5). */
export const MAX_PLAY_TRACKS_QUEUE = 20_000;
// seek-Ziel in ms: nicht negativ, höchstens 7 Tage
const MAX_SEEK_MS = 7 * 24 * 60 * 60 * 1000;
// Lautstärke ist 0..1 (PROTOCOL.md v1.2)
const MAX_VOLUME = 1;
// Obergrenze für eine plausible epoch (Relay zählt bei jedem Takeover +1)
const MAX_EPOCH = 1_000_000_000;

/**
 * Kommando-Aktionen des Mesh — derselbe Satz wie das Relay-`command`
 * (PROTOCOL.md v1.2), nur ohne Umweg über das Relay.
 */
export type MeshCommandAction =
  | 'next'
  | 'pause'
  | 'play'
  | 'previous'
  | 'seek'
  | 'volume'
  | 'play_index'
  | 'remove'
  | 'add';

export type MeshMessage =
  | { action: MeshCommandAction; type: 'command'; value?: number | string }
  // play_tracks (v2.5): Queue-Fernstart — queue/queueIndex statt value.
  // Eigene Variante, damit sich die Union per action taggen lässt.
  | { action: 'play_tracks'; queue: string[]; queueIndex: number; type: 'command' }
  | { activeDeviceId: string; epoch: number; type: 'state' }
  | { t0: number; type: 'clock_ping' }
  | { t0: number; t1: number; type: 'clock_pong' };

/**
 * Strukturelle WebRTC-Typen statt der Browser-DOM-Definitionen: Der Mesh
 * läuft unter react-native-webrtc, dessen API dieselbe Form hat. So bleibt
 * das Modul ohne `lib.dom`-Abhängigkeit testbar.
 */
export interface RtcSessionDescriptionInit {
  sdp: string;
  type: string;
}

export interface RtcIceCandidateInit {
  candidate: string;
  sdpMid?: string;
  sdpMLineIndex?: number;
}

export type SignalPayload =
  | { candidate: RtcIceCandidateInit; kind: 'candidate' }
  | { description: RtcSessionDescriptionInit; kind: 'answer' }
  | { description: RtcSessionDescriptionInit; kind: 'offer' };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

export const isValidDeviceId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_DEVICE_ID_CHARS;

/** Token-Bucket: `burst` Nachrichten sofort, danach `perSecond` nachlaufend. */
export class RateLimiter {
  private last = Date.now();
  private tokens: number;

  constructor(
    private readonly perSecond: number,
    private readonly burst: number,
  ) {
    this.tokens = burst;
  }

  public allow(): boolean {
    const now = Date.now();
    this.tokens = Math.min(
      this.burst,
      this.tokens + ((now - this.last) / 1000) * this.perSecond,
    );
    this.last = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

export function parseMeshMessage(data: unknown): MeshMessage | null {
  if (!isRecord(data)) return null;

  switch (data.type) {
    case 'clock_ping':
      return isFiniteNumber(data.t0) ? { t0: data.t0, type: 'clock_ping' } : null;
    case 'clock_pong':
      return isFiniteNumber(data.t0) && isFiniteNumber(data.t1)
        ? { t0: data.t0, t1: data.t1, type: 'clock_pong' }
        : null;
    case 'command': {
      switch (data.action) {
        case 'next':
        case 'pause':
        case 'play':
        case 'previous':
          return { action: data.action, type: 'command' };
        case 'seek':
          return isFiniteNumber(data.value) &&
            data.value >= 0 &&
            data.value <= MAX_SEEK_MS
            ? { action: 'seek', type: 'command', value: data.value }
            : null;
        case 'volume':
          return isFiniteNumber(data.value) &&
            data.value >= 0 &&
            data.value <= MAX_VOLUME
            ? { action: 'volume', type: 'command', value: data.value }
            : null;
        case 'play_index':
        case 'remove':
          return isFiniteNumber(data.value) &&
            Number.isInteger(data.value) &&
            data.value >= 0 &&
            data.value <= MAX_QUEUE_INDEX
            ? { action: data.action, type: 'command', value: data.value }
            : null;
        case 'add':
          // Metadaten holt der Owner selbst — hier läuft nur die trackId.
          return isValidDeviceId(data.value)
            ? { action: 'add', type: 'command', value: data.value }
            : null;
        case 'play_tracks': {
          // v2.5: Fernstart mit Queue — queue/queueIndex statt value.
          // Relay-Weg: das Relay hat beides bereits validiert. P2P-Weg: wir hier.
          if (
            !Array.isArray(data.queue) ||
            data.queue.length === 0 ||
            data.queue.length > MAX_PLAY_TRACKS_QUEUE ||
            !data.queue.every((id: unknown) => isValidDeviceId(id))
          ) {
            return null;
          }
          const queueIndex =
            typeof data.queueIndex === 'number' &&
            Number.isInteger(data.queueIndex) &&
            data.queueIndex >= 0 &&
            data.queueIndex < data.queue.length
              ? data.queueIndex
              : 0;
          return {
            action: 'play_tracks',
            queue: data.queue,
            queueIndex,
            type: 'command',
          };
        }
        default:
          return null;
      }
    }
    case 'state':
      return typeof data.epoch === 'number' &&
        Number.isSafeInteger(data.epoch) &&
        data.epoch >= 0 &&
        data.epoch <= MAX_EPOCH &&
        isValidDeviceId(data.activeDeviceId)
        ? { activeDeviceId: data.activeDeviceId, epoch: data.epoch, type: 'state' }
        : null;
    default:
      return null;
  }
}

/**
 * Signaling-Payload (offer/answer/candidate) — kommt über das Relay, ist aber
 * Peer-kontrolliert und wird deshalb vor der Verwendung am RTCPeerConnection
 * gegen ein festes Schema geprüft.
 */
export function parseSignalPayload(payload: unknown): SignalPayload | null {
  if (!isRecord(payload)) return null;

  if (payload.kind === 'offer' || payload.kind === 'answer') {
    const description = payload.description;
    if (
      !isRecord(description) ||
      description.type !== payload.kind ||
      typeof description.sdp !== 'string' ||
      description.sdp.length > MAX_SDP_CHARS
    ) {
      return null;
    }
    return {
      description: { sdp: description.sdp, type: payload.kind },
      kind: payload.kind,
    };
  }

  if (payload.kind === 'candidate') {
    const candidate = payload.candidate;
    if (
      !isRecord(candidate) ||
      typeof candidate.candidate !== 'string' ||
      candidate.candidate.length > MAX_CANDIDATE_CHARS
    ) {
      return null;
    }
    const init: RtcIceCandidateInit = { candidate: candidate.candidate };
    if (typeof candidate.sdpMid === 'string' && candidate.sdpMid.length <= 64) {
      init.sdpMid = candidate.sdpMid;
    }
    if (
      typeof candidate.sdpMLineIndex === 'number' &&
      Number.isInteger(candidate.sdpMLineIndex) &&
      candidate.sdpMLineIndex >= 0 &&
      candidate.sdpMLineIndex < 16
    ) {
      init.sdpMLineIndex = candidate.sdpMLineIndex;
    }
    return { candidate: init, kind: 'candidate' };
  }

  return null;
}
