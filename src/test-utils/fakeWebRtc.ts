/**
 * Jest-Fake für react-native-webrtc, formgetreu zur Browser-API, die das
 * Paket seit v118 nachbildet. Er verdrahtet die beteiligten Verbindungen
 * NICHT selbst — Tests reichen die Signaling-Payloads (offer/answer/
 * candidate) zwischen zwei LivesyncMesh-Instanzen weiter, genau wie das
 * Relay es tut. Erst wenn beide Descriptions stehen, verbindet der Fake
 * die DataChannels der beiden Seiten und öffnet sie.
 *
 * Registrierung im Test per
 *   jest.mock('react-native-webrtc', () => require('./pfad/zu/fakeWebRtc').webRtcModule)
 * plus resetFakeWebRtc() im beforeEach.
 */

export class FakeDataChannel {
  label: string;
  readyState = 'connecting';
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  /** Gesendete Roh-Nachrichten — für Assertions über den Mesh-Transport. */
  sent: string[] = [];
  private linked: FakeDataChannel | null = null;

  constructor(label: string) {
    this.label = label;
  }

  /** Beide Seiten verbinden: send() kommt synchron beim Gegenstück an. */
  static link(a: FakeDataChannel, b: FakeDataChannel): void {
    a.linked = b;
    b.linked = a;
  }

  open(): void {
    if (this.readyState === 'open') return;
    this.readyState = 'open';
    this.onopen?.();
  }

  send(data: string): void {
    if (this.readyState !== 'open') throw new Error('data channel is not open');
    this.sent.push(data);
    this.linked?.onmessage?.({ data });
  }

  close(): void {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.onclose?.();
  }
}

interface FakeDescription {
  sdp: string;
  type: string;
}

/** Kanalpaar (Initiator-Seite, Antwort-Seite) für die spätere Verdrahtung. */
const channelPairs: Array<{ answerer: FakeDataChannel; initiator: FakeDataChannel }> = [];

export class FakeRTCPeerConnection {
  /** Alle lebenden Verbindungen — ein Test mit zwei Meshes hat genau zwei. */
  static instances: FakeRTCPeerConnection[] = [];

  signalingState = 'stable';
  localDescription: FakeDescription | null = null;
  remoteDescription: FakeDescription | null = null;
  connectionState = 'new';
  iceConnectionState = 'new';
  onicecandidate: ((event: { candidate?: unknown }) => void) | null = null;
  ondatachannel: ((event: { channel: FakeDataChannel }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  oniceconnectionstatechange: ((event: { iceConnectionState?: string }) => void) | null = null;
  /** Alle beim Answerer über setRemoteDescription(offer) erscheinenden Kanäle. */
  createdChannels: FakeDataChannel[] = [];
  /** Via addIceCandidate hereingekommene Kandidaten (auch gepufferte). */
  receivedCandidates: Array<Record<string, unknown>> = [];
  closed = false;

  constructor(_configuration?: unknown) {
    if (constructionFails) throw new Error('WebRTC native module missing');
    FakeRTCPeerConnection.instances.push(this);
  }

  createDataChannel(label: string): FakeDataChannel {
    const channel = new FakeDataChannel(label);
    this.createdChannels.push(channel);
    return channel;
  }

  async createOffer(): Promise<FakeDescription> {
    if (this.signalingState !== 'stable') throw new Error('createOffer requires stable');
    return { sdp: 'v=0 fake offer', type: 'offer' };
  }

  async createAnswer(): Promise<FakeDescription> {
    if (this.signalingState !== 'have-remote-offer') throw new Error('createAnswer requires remote offer');
    return { sdp: 'v=0 fake answer', type: 'answer' };
  }

  async setLocalDescription(description: FakeDescription): Promise<void> {
    this.localDescription = description;
    if (description.type === 'offer') this.signalingState = 'have-local-offer';
    if (description.type === 'answer') this.signalingState = 'stable';
    // ICE-Sammlung: ein Kandidat wird gemeldet (mit toJSON wie in
    // react-native-webrtc) — als Promise-Microtask, damit er wie im echten ICE
    // erst NACH dem Offer-Signal beim Gegenstück ankommt (und dort gepuffert
    // wird). Bewusst kein queueMicrotask: Jest-Fake-Timer faken auch das, dann
    // liefe der Kandidat erst mit advanceTimersByTimeAsync.
    const connection = this;
    void Promise.resolve().then(() => {
      const candidate = {
        candidate: 'candidate-1 udp 2122262542 typ host',
        sdpMid: '0',
        sdpMLineIndex: 0,
        toJSON() {
          return {
            candidate: 'candidate-1 udp 2122262542 typ host',
            sdpMid: '0',
            sdpMLineIndex: 0,
          };
        },
      };
      connection.onicecandidate?.({ candidate });
    });
  }

  async setRemoteDescription(description: FakeDescription): Promise<void> {
    this.remoteDescription = description;
    if (description.type === 'offer') {
      this.signalingState = 'have-remote-offer';
      // Die Kanäle des Initiators erscheinen beim Antwortenden — die andere
      // Verbindung ist die mit einem lokalen Offer ohne Remote-Antwort.
      const initiator = FakeRTCPeerConnection.instances.find(
        (pc) => pc !== this && pc.localDescription?.type === 'offer' && !pc.remoteDescription,
      );
      if (initiator) {
        for (const channel of initiator.createdChannels) {
          const mirror = new FakeDataChannel(channel.label);
          this.createdChannels.push(mirror);
          channelPairs.push({ answerer: mirror, initiator: channel });
          this.ondatachannel?.({ channel: mirror });
        }
      }
    } else if (description.type === 'answer') {
      this.signalingState = 'stable';
      this.connect();
    }
  }

  async addIceCandidate(candidate: Record<string, unknown>): Promise<void> {
    this.receivedCandidates.push(candidate);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.connectionState = 'closed';
    this.iceConnectionState = 'closed';
    for (const channel of this.createdChannels) channel.close();
  }

  /** Verbinden: Kanalpaare verdrahten und alles öffnen (beide Seiten). */
  private connect(): void {
    this.connectionState = 'connected';
    this.iceConnectionState = 'connected';
    this.onconnectionstatechange?.();
    for (const { answerer, initiator } of channelPairs) {
      if (answerer.readyState === 'closed' || initiator.readyState === 'closed') continue;
      FakeDataChannel.link(initiator, answerer);
      answerer.open();
      initiator.open();
    }
    // Kanäle ohne Antwort-Seite (die Answer kam direkt, ohne Fake-Antworter):
    // trotzdem öffnen — die Mesh-Seite hängt nur am readyState.
    for (const channel of this.createdChannels) channel.open();
  }
}

/** Zustand zwischen Tests zurücksetzen (jest.resetModules frisst die Klassen nicht automatisch). */
export function resetFakeWebRtc(): void {
  FakeRTCPeerConnection.instances = [];
  channelPairs.length = 0;
  constructionFails = false;
}

/**
 * true = der Konstruktor wirft (Expo Go / JS-Only-Umgebung: das native
 * Modul fehlt). Simuliert den Pfad, auf dem LivesyncMesh.create null liefert.
 */
let constructionFails = false;
export function setConstructionFails(fails: boolean): void {
  constructionFails = fails;
}

/** Modul-Form, die jest.mock('react-native-webrtc', ...) erwartet. */
export const webRtcModule = {
  RTCPeerConnection: FakeRTCPeerConnection,
};

/** Microtask-Pumpe: reicht für die Promise-Ketten des Handshakes. */
export async function flushAsync(ticks = 8): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
  }
}
