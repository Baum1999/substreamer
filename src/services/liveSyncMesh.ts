/**
 * WebRTC-Mesh für Live-Sync (PROTOCOL.md v1.3, P2P-Data-Plane) — Pendant zu
 * Feishins webrtc.ts, portiert auf react-native-webrtc. Kommandos und State
 * laufen direkt zwischen den Geräten, das Relay macht nur Signaling und
 * Fallback. Signaling läuft über die bestehende livesync-WebSocket
 * (`signal`-Nachrichten); das Relay leitet die Payload uninterpretiert weiter.
 *
 * Ohne natives WebRTC-Modul (z.B. Expo Go oder JS-Only-Testumgebung) liefert
 * create() null zurück — der Aufrufer bleibt dann beim Relay-Weg wie vor v1.3
 * (PROTOCOL.md: der Mesh ist eine Ergänzung, keine Pflicht).
 */

import { RTCPeerConnection } from 'react-native-webrtc';

import {
  isValidDeviceId,
  MAX_MESH_MESSAGE_CHARS,
  parseSignalPayload,
  RateLimiter,
  type RtcIceCandidateInit,
  type RtcSessionDescriptionInit,
  type SignalPayload,
} from './liveSyncValidate';

export type MeshChannelName = 'command' | 'state';

export interface MeshMessageEvent {
  channel: MeshChannelName;
  data: unknown;
  fromDeviceId: string;
}

/**
 * Strukturelle Minimal-Typen für die react-native-webrtc-Objekte, damit Tests
 * eine Fake-Implementierung einschleusen können, ohne das native Paket zu
 * brauchen. Die Form ist identisch mit der Browser-WebRTC-API, die
 * react-native-webrtc v118+ nachbildet.
 */
export interface RtcDataChannelLike {
  close(): void;
  label: string;
  readyState: string;
  send(data: string): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onopen: (() => void) | null;
}

export interface RtcPeerConnectionLike {
  addIceCandidate(candidate: RtcIceCandidateInit): Promise<void>;
  close(): void;
  connectionState?: string;
  createAnswer(): Promise<RtcSessionDescriptionInit>;
  createDataChannel(label: string, options?: Record<string, unknown>): RtcDataChannelLike;
  createOffer(): Promise<RtcSessionDescriptionInit>;
  localDescription: null | RtcSessionDescriptionInit;
  onconnectionstatechange: (() => void) | null;
  ondatachannel: ((event: { channel: RtcDataChannelLike }) => void) | null;
  onicecandidate: ((event: { candidate?: RtcIceCandidateLike | null }) => void) | null;
  oniceconnectionstatechange: ((event: { iceConnectionState?: string }) => void) | null;
  remoteDescription: null | RtcSessionDescriptionInit;
  setLocalDescription(description: RtcSessionDescriptionInit): Promise<void>;
  setRemoteDescription(description: RtcSessionDescriptionInit): Promise<void>;
  signalingState: string;
}

/** ICE-Kandidat wie er im onicecandidate-Event ankommt (mit toJSON in RN). */
export interface RtcIceCandidateLike {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  toJSON?(): RtcIceCandidateInit;
}

export interface MeshOptions {
  localDeviceId: string;
  onMessage: (event: MeshMessageEvent) => void;
  onPeerOpen: (deviceId: string) => void;
  onSignal: (toDeviceId: string, payload: SignalPayload) => void;
}

interface MeshPeer {
  command: null | RtcDataChannelLike;
  initiator: boolean;
  pc: RtcPeerConnectionLike;
  pendingCandidates: RtcIceCandidateInit[];
  signalLimiter: RateLimiter;
  state: null | RtcDataChannelLike;
}

const MAX_PENDING_CANDIDATES = 100;

// LAN-Geräte finden sich auch ohne STUN (Host-Kandidaten); STUN hilft nur in
// fremden Netzen. Später optional coturn auf dem eigenen VPS.
const ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }];

const CHANNEL_BY_LABEL: Record<string, MeshChannelName> = {
  'livesync-command': 'command',
  'livesync-state': 'state',
};

/**
 * Verfügbarkeit des nativen WebRTC-Moduls prüfen, ohne an der Produktion zu
 * hängen: Probeweise eine PeerConnection bauen und sofort schließen. Wirft
 * der Konstruktor (Expo Go, JS-Only-Jest ohne Mock), ist der Mesh aus und das
 * Relay trägt weiter alles.
 */
export function isWebRtcAvailable(): boolean {
  try {
    const probe = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    probe.close();
    return true;
  } catch {
    return false;
  }
}

export class LivesyncMesh {
    private closed = false;
    private peers = new Map<string, MeshPeer>();

    constructor(private readonly options: MeshOptions) {}

    /**
     * Mesh anlegen oder null, wenn react-native-webrtc nicht verfügbar ist.
     * Neu-Beitritte bauen ihn über setPeers selbst wieder auf — create()
     * darf deshalb auch später noch einmal aufgerufen werden.
     */
    public static create(options: MeshOptions): LivesyncMesh | null {
        if (!isWebRtcAvailable()) return null;
        return new LivesyncMesh(options);
    }

    public broadcast(channel: MeshChannelName, data: unknown): boolean {
        let sent = false;
        for (const id of this.peers.keys()) {
            if (this.send(id, channel, data)) sent = true;
        }
        return sent;
    }

    public close() {
        this.closed = true;
        for (const id of [...this.peers.keys()]) this.removePeer(id);
    }

    public handleSignal(fromDeviceId: unknown, rawPayload: unknown) {
        if (!isValidDeviceId(fromDeviceId)) return;
        const peer = this.peers.get(fromDeviceId);
        if (!peer || !peer.signalLimiter.allow()) return;
        const payload = parseSignalPayload(rawPayload);
        if (!payload) return;

        switch (payload.kind) {
            case 'answer': {
                if (!peer.initiator || peer.pc.signalingState === 'stable') return;
                void peer.pc
                    .setRemoteDescription(payload.description)
                    .then(() => this.flushCandidates(peer))
                    .catch(() => this.removePeer(fromDeviceId));
                break;
            }
            case 'candidate': {
                if (!peer.pc.remoteDescription) {
                    // remoteDescription steht noch nicht -> puffern bis dahin
                    if (peer.pendingCandidates.length < MAX_PENDING_CANDIDATES) {
                        peer.pendingCandidates.push(payload.candidate);
                    }
                } else {
                    void peer.pc.addIceCandidate(payload.candidate).catch(() => {});
                }
                break;
            }
            case 'offer': {
                if (peer.initiator) return; // Glare: nur der Initiator offeriert
                void peer.pc
                    .setRemoteDescription(payload.description)
                    .then(() => peer.pc.createAnswer())
                    .then((answer) => peer.pc.setLocalDescription(answer))
                    .then(() => {
                        if (peer.pc.localDescription) {
                            this.options.onSignal(fromDeviceId, {
                                description: this.descriptionToInit(peer.pc.localDescription),
                                kind: 'answer',
                            });
                        }
                    })
                    .then(() => this.flushCandidates(peer))
                    .catch(() => this.removePeer(fromDeviceId));
                break;
            }
        }
    }

    public hasOpenPeer(): boolean {
        for (const peer of this.peers.values()) {
            if (peer.state?.readyState === 'open') return true;
        }
        return false;
    }

    public isOpen(toDeviceId: string): boolean {
        const peer = this.peers.get(toDeviceId);
        return !!peer && peer.command?.readyState === 'open';
    }

    public send(toDeviceId: string, channel: MeshChannelName, data: unknown): boolean {
        const peer = this.peers.get(toDeviceId);
        const dc = channel === 'command' ? peer?.command : peer?.state;
        if (!dc || dc.readyState !== 'open') return false;
        try {
            dc.send(JSON.stringify(data));
            return true;
        } catch {
            return false;
        }
    }

    // Peer-Liste an die bekannten Geräte angleichen (welcome/state-Broadcast).
    public setPeers(deviceIds: string[]) {
        if (this.closed) return;
        const wanted = new Set(deviceIds.filter((id) => id && id !== this.options.localDeviceId));
        for (const id of wanted) {
            if (!this.peers.has(id)) void this.addPeer(id);
        }
        for (const id of [...this.peers.keys()]) {
            if (!wanted.has(id)) this.removePeer(id);
        }
    }

    private async addPeer(remoteId: string) {
        // Deterministische Rollen gegen Glare: der lexikographisch kleinere
        // deviceId erstellt das Offer. Der andere antwortet nur.
        const initiator = this.options.localDeviceId < remoteId;
        const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS }) as unknown as RtcPeerConnectionLike;
        const peer: MeshPeer = {
            command: null,
            initiator,
            pc,
            pendingCandidates: [],
            signalLimiter: new RateLimiter(20, 60),
            state: null,
        };
        this.peers.set(remoteId, peer);

        pc.onicecandidate = (event) => {
            if (!event.candidate) return;
            this.options.onSignal(remoteId, {
                candidate: this.candidateToInit(event.candidate),
                kind: 'candidate',
            });
        };
        pc.ondatachannel = (event) => this.attachChannel(peer, remoteId, event.channel);
        pc.onconnectionstatechange = () => {
            if (pc.connectionState === 'failed') {
                console.warn('[LiveSync] Mesh peer connection failed:', remoteId);
                // Nur abräumen; der nächste welcome/state-Broadcast baut den
                // Peer über setPeers wieder auf.
                this.removePeer(remoteId);
            }
        };
        // Ältere react-native-webrtc-Versionen feuern connectionState nicht —
        // der ICE-State ist die zuverlässige Rückfallgröße.
        pc.oniceconnectionstatechange = (event) => {
            if (event.iceConnectionState === 'failed') this.removePeer(remoteId);
        };

        if (!initiator) return;

        // Kanäle vor dem Offer anlegen, damit sie im SDP enthalten sind.
        peer.command = pc.createDataChannel('livesync-command', { ordered: true });
        peer.state = pc.createDataChannel('livesync-state', {
            maxRetransmits: 0,
            ordered: false,
        });
        this.attachChannel(peer, remoteId, peer.command);
        this.attachChannel(peer, remoteId, peer.state);

        try {
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            if (pc.localDescription) {
                this.options.onSignal(remoteId, {
                    description: this.descriptionToInit(pc.localDescription),
                    kind: 'offer',
                });
            }
        } catch {
            this.removePeer(remoteId);
        }
    }

    private attachChannel(peer: MeshPeer, remoteId: string, channel: RtcDataChannelLike) {
        const name = CHANNEL_BY_LABEL[channel.label];
        if (!name) return;
        // Auch die Gegenseite (ondatachannel) muss die Kanäle am Peer merken,
        // sonst schlagen send/isOpen/hasOpenPeer beim Antwortenden fehl.
        if (name === 'command') peer.command = channel;
        else peer.state = channel;
        channel.onopen = () => {
            this.options.onPeerOpen(remoteId);
        };
        // Pro Kanal drosseln: ein Peer darf uns nicht mit Nachrichten fluten.
        const limiter = name === 'command' ? new RateLimiter(10, 30) : new RateLimiter(20, 40);
        channel.onmessage = (event) => {
            if (typeof event.data !== 'string' || event.data.length > MAX_MESH_MESSAGE_CHARS) {
                return;
            }
            if (!limiter.allow()) return;
            let data: unknown;
            try {
                data = JSON.parse(event.data);
            } catch {
                return;
            }
            this.options.onMessage({ channel: name, data, fromDeviceId: remoteId });
        };
    }

    private candidateToInit(candidate: RtcIceCandidateLike): RtcIceCandidateInit {
        if (typeof candidate.toJSON === 'function') return candidate.toJSON();
        return {
            candidate: candidate.candidate,
            ...(typeof candidate.sdpMid === 'string' ? { sdpMid: candidate.sdpMid } : {}),
            ...(typeof candidate.sdpMLineIndex === 'number'
                ? { sdpMLineIndex: candidate.sdpMLineIndex }
                : {}),
        };
    }

    private descriptionToInit(description: RtcSessionDescriptionInit): RtcSessionDescriptionInit {
        return { sdp: description.sdp, type: description.type };
    }

    private flushCandidates(peer: MeshPeer) {
        const pending = peer.pendingCandidates.splice(0);
        for (const candidate of pending) {
            void peer.pc.addIceCandidate(candidate).catch(() => {});
        }
    }

    private removePeer(remoteId: string) {
        const peer = this.peers.get(remoteId);
        if (!peer) return;
        this.peers.delete(remoteId);
        try {
            peer.pc.onicecandidate = null;
            peer.pc.ondatachannel = null;
            peer.pc.onconnectionstatechange = null;
            peer.pc.oniceconnectionstatechange = null;
            peer.command?.close();
            peer.state?.close();
            peer.pc.close();
        } catch {
            // Peer wird ohnehin verworfen
        }
    }
}
