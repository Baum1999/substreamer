/**
 * Tests für den WebRTC-Mesh (PROTOCOL.md v1.3, P2P-Data-Plane) — Pendant zu
 * Feishins webrtc.ts-Verhalten, portiert auf react-native-webrtc.
 *
 * Testet: Handshake zweier Meshes über das (simulierte) Relay-Signaling,
 * Glare-Vermeidung (nur der kleinere deviceId offeriert), Kanal-Öffnen,
 * send/broadcast, ICE-Kandidaten-Pufferung vor der Remote-Description,
 * Rate-Limiting gegen Flut, Validierung von Mesh-Nachrichten und den
 * Rückfall auf null ohne natives WebRTC-Modul.
 */

import { LivesyncMesh, type MeshMessageEvent } from '../liveSyncMesh';
import {
  FakeRTCPeerConnection,
  flushAsync,
  resetFakeWebRtc,
  setConstructionFails,
} from '../../test-utils/fakeWebRtc';

// Factory-Require statt Import-Referenz: jest.mock-Factorys dürfen keine
// Variablen aus dem Test-Scope greifen.
jest.mock('react-native-webrtc', () =>
  require('../../test-utils/fakeWebRtc').webRtcModule,
);

/** Eine Mesh-Seite wie ein Gerät der Session. */
interface MeshSide {
  id: string;
  mesh: LivesyncMesh | null;
  messages: MeshMessageEvent[];
  peerOpen: string[];
  /** kind je Zielgerät — wie die Signale, die das Relay weitergeleitet hätte. */
  signals: Map<string, Set<string>>;
}

/**
 * Zwei Meshes wie zwei Geräte einer Session: Signale werden 1:1
 * weitergeleitet (das Relay interpretiert sie nicht).
 */
function createMeshPair(idA: string, idB: string): { a: MeshSide; b: MeshSide } {
  const side = (id: string): MeshSide => ({
    id,
    mesh: null,
    messages: [],
    peerOpen: [],
    signals: new Map(),
  });
  const a = side(idA);
  const b = side(idB);
  const create = (self: MeshSide, other: MeshSide) => {
    self.mesh = LivesyncMesh.create({
      localDeviceId: self.id,
      onMessage: (event) => self.messages.push(event),
      onPeerOpen: (deviceId) => self.peerOpen.push(deviceId),
      onSignal: (to, payload) => {
        const kinds = self.signals.get(to) ?? new Set<string>();
        kinds.add(payload.kind);
        self.signals.set(to, kinds);
        other.mesh?.handleSignal(self.id, payload);
      },
    });
  };
  create(a, b);
  create(b, a);
  return { a, b };
}

/** Handshake beider Seiten durchführen (setPeers + Microtasks). */
async function connectPair(a: MeshSide, b: MeshSide): Promise<void> {
  a.mesh!.setPeers([b.id]);
  b.mesh!.setPeers([a.id]);
  await flushAsync();
}

beforeEach(() => {
  jest.useFakeTimers();
  resetFakeWebRtc();
});

afterEach(() => {
  jest.useRealTimers();
});

describe('LivesyncMesh', () => {
  it('liefert create() null, wenn kein natives WebRTC-Modul verfügbar ist', () => {
    setConstructionFails(true);
    const mesh = LivesyncMesh.create({
      localDeviceId: 'device-aaa',
      onMessage: () => {},
      onPeerOpen: () => {},
      onSignal: () => {},
    });
    expect(mesh).toBeNull();
  });

  it('baut den Handshake zwischen zwei Geräten mit korrekter Glare-Rolle auf', async () => {
    const { a, b } = createMeshPair('device-aaa', 'device-zzz');
    await connectPair(a, b);

    // Nur der lexikographisch kleinere deviceId (aaa) offeriert, der
    // größere antwortet ausschließlich (Glare-Vermeidung, PROTOCOL.md v1.3).
    expect(a.signals.get('device-zzz')).toEqual(new Set(['offer', 'candidate']));
    expect(b.signals.get('device-aaa')).toEqual(new Set(['answer', 'candidate']));

    expect(a.mesh!.isOpen('device-zzz')).toBe(true);
    expect(b.mesh!.isOpen('device-aaa')).toBe(true);
    expect(a.mesh!.hasOpenPeer()).toBe(true);
    expect(a.peerOpen).toContain('device-zzz');
    expect(b.peerOpen).toContain('device-aaa');
  });

  it('puffert ICE-Kandidaten bis die Remote-Description steht', async () => {
    const { a, b } = createMeshPair('device-aaa', 'device-zzz');
    await connectPair(a, b);

    // Der Fake sammelt je Seite genau einen Host-Kandidaten. Der Kandidat des
    // Initiators kam beim Antwortenden VOR dem Offer an (Microtask-Reihenfolge)
    // und wurde gepuffert; nach der Remote-Description ist er geflusht.
    const answerer = FakeRTCPeerConnection.instances.find(
      (pc) => pc.remoteDescription?.type === 'offer',
    );
    expect(answerer).toBeDefined();
    expect(answerer!.receivedCandidates.length).toBeGreaterThan(0);
    expect(answerer!.receivedCandidates[0].candidate).toContain('candidate-1');
  });

  it('stellt send/broadcast erst nach dem Öffnen zu und liefert Nachrichten aus', async () => {
    const { a, b } = createMeshPair('device-aaa', 'device-zzz');

    expect(a.mesh!.send('device-zzz', 'command', { type: 'command', action: 'play' })).toBe(false);
    expect(a.mesh!.broadcast('state', { type: 'state' })).toBe(false);

    await connectPair(a, b);

    expect(a.mesh!.send('device-zzz', 'command', { type: 'command', action: 'play' })).toBe(true);
    expect(b.messages).toContainEqual({
      channel: 'command',
      data: { action: 'play', type: 'command' },
      fromDeviceId: 'device-aaa',
    });

    expect(a.mesh!.broadcast('state', { type: 'state', epoch: 1 })).toBe(true);
    expect(b.messages).toContainEqual({
      channel: 'state',
      data: { epoch: 1, type: 'state' },
      fromDeviceId: 'device-aaa',
    });
  });

  it('verwirft ungültige JSON- und Riesen-Nachrichten', async () => {
    const { a, b } = createMeshPair('device-aaa', 'device-zzz');
    await connectPair(a, b);

    const before = a.messages.length + b.messages.length;
    // Eigene Kanäle des Initiators: onmessage dort empfängt, was der Peer sendet.
    // Schema-Validierung (z.B. negative epoch) ist Sache von parseMeshMessage
    // im Service, nicht des Mesh — hier geht es nur um Transport-Hygiene.
    const initiator = FakeRTCPeerConnection.instances.find(
      (pc) => pc.createdChannels.length > 0,
    )!;
    for (const channel of initiator.createdChannels) {
      expect(channel.onmessage).not.toBeNull();
      channel.onmessage!({ data: 'kein json' });
      channel.onmessage!({ data: 'x'.repeat(1_000_001) });
    }
    expect(a.messages.length + b.messages.length).toBe(before);
  });

  it('drosselt Nachrichten-Flut pro Kanal (Token-Bucket)', async () => {
    const { a, b } = createMeshPair('device-aaa', 'device-zzz');
    await connectPair(a, b);

    const before = a.messages.length;
    const initiator = FakeRTCPeerConnection.instances.find(
      (pc) => pc.createdChannels.length > 0,
    )!;
    const commandChannel = initiator.createdChannels.find((c) => c.label === 'livesync-command')!;
    for (let i = 0; i < 100; i++) {
      commandChannel.onmessage!({ data: JSON.stringify({ type: 'clock_ping', t0: i }) });
    }
    // Fake-Timer frieren Date.now ein: exakt das Burst-Budget kommt durch.
    expect(a.messages.length - before).toBe(30);
  });

  it('räumt Peers ab, die aus der Geräteliste verschwinden', async () => {
    const { a, b } = createMeshPair('device-aaa', 'device-zzz');
    await connectPair(a, b);
    expect(a.mesh!.isOpen('device-zzz')).toBe(true);

    a.mesh!.setPeers([]);
    expect(a.mesh!.isOpen('device-zzz')).toBe(false);

    // Wieder-Anmelden baut die Verbindung neu auf (voller Handshake).
    a.mesh!.setPeers(['device-zzz']);
    await flushAsync();
    expect(a.mesh!.isOpen('device-zzz')).toBe(true);
  });

  it('ignoriert Signale unbekannter Geräte und ungültige Payloads', async () => {
    const { a, b } = createMeshPair('device-aaa', 'device-zzz');
    a.mesh!.setPeers(['device-zzz']);
    await flushAsync();

    // Unbekannter Absender, kaputte Payload und SDP-Riese dürfen niemals werfen
    // und dürfen keine PeerConnection anlegen.
    const peersBefore = FakeRTCPeerConnection.instances.length;
    expect(() =>
      a.mesh!.handleSignal('unknown-device', {
        kind: 'offer',
        description: { sdp: 'v=0', type: 'offer' },
      }),
    ).not.toThrow();
    expect(() => a.mesh!.handleSignal('device-zzz', null)).not.toThrow();
    expect(() =>
      a.mesh!.handleSignal('device-zzz', {
        kind: 'offer',
        description: { sdp: 'x'.repeat(50_000), type: 'offer' },
      }),
    ).not.toThrow();
    expect(FakeRTCPeerConnection.instances.length).toBe(peersBefore);
    expect(b.messages.length).toBe(0);
  });
});
