/**
 * Tests für LiveSyncService (PROTOCOL.md v1.3)
 *
 * Testet: hello mit Credential + sessionId, welcome/state-Anwendung inkl.
 * sessions-Übersicht, Owner-Heartbeat mit Queue-Passthrough, impliziten
 * Takeover, nahtlosen Resume-Takeover, command_forward, das Stoppen nach
 * Duplikat-Kick und die Multi-Play-Sessions (create/switch).
 */

import type { LiveSyncGroupState } from '../../store/liveSyncStore';

// --- Mocks an den Modulgrenzen (hoeisted) ---

const mockAuthState = {
  isLoggedIn: true,
  serverUrl: 'https://music.lenkenhoff.de',
  username: 'andi',
  password: 'geheim',
  legacyAuth: false,
};
const mockIdentityState = { deviceId: 'device-uuid-1', deviceLabel: 'Pixel 8' };
const mockPlayerState = {
  currentTrack: { id: 'track-42' } as any,
  currentTrackIndex: 0,
  playbackState: 'playing',
  position: 12.5,
  queue: [{ id: 'track-42' }, { id: 'track-43' }] as any[],
};
const mockLiveSyncState = {
  enabled: true,
  sessionId: 'default',
  connected: false,
  isOwner: false,
  group: null as LiveSyncGroupState | null,
  sessions: [] as any[],
  peerRoutes: {} as Record<string, any[]>,
  setEnabled: jest.fn((v: boolean) => {
    mockLiveSyncState.enabled = v;
  }),
  setSessionId: jest.fn((id: string) => {
    mockLiveSyncState.sessionId = id;
  }),
  setSessions: jest.fn((s: any[]) => {
    mockLiveSyncState.sessions = s;
  }),
  setConnected: jest.fn((v: boolean) => {
    mockLiveSyncState.connected = v;
  }),
  setOwner: jest.fn((v: boolean) => {
    mockLiveSyncState.isOwner = v;
  }),
  setGroup: jest.fn((g: LiveSyncGroupState) => {
    mockLiveSyncState.group = g;
  }),
  setPeerRoutes: jest.fn((deviceId: string, routes: any[]) => {
    mockLiveSyncState.peerRoutes = { ...mockLiveSyncState.peerRoutes, [deviceId]: routes };
  }),
  prunePeerRoutes: jest.fn((knownDeviceIds: string[]) => {
    const known = new Set(knownDeviceIds);
    const next: Record<string, any[]> = {};
    for (const [deviceId, routes] of Object.entries(mockLiveSyncState.peerRoutes)) {
      if (known.has(deviceId)) next[deviceId] = routes;
    }
    mockLiveSyncState.peerRoutes = next;
  }),
  clearPeerRoutes: jest.fn(() => {
    mockLiveSyncState.peerRoutes = {};
  }),
  reset: jest.fn(() => {}),
};
const mockControls = {
  togglePlayPause: jest.fn(() => Promise.resolve()),
  skipToNext: jest.fn(() => Promise.resolve()),
  skipToPrevious: jest.fn(() => Promise.resolve()),
  seekTo: jest.fn(() => Promise.resolve()),
  restoreServerQueue: jest.fn(() => Promise.resolve(true)),
  setVolume: jest.fn(() => Promise.resolve()),
  getVolume: jest.fn(() => 0.55),
  skipToTrack: jest.fn(() => Promise.resolve()),
  addToQueue: jest.fn(() => Promise.resolve()),
  removeFromQueue: jest.fn(() => Promise.resolve()),
};

/** Per Test konfigurierbarer Subsonic-API-Mock (null = kein API/offline). */
let mockApi: {
  getSong: (args: { id: string }) => Promise<{ status: string; song?: any }>;
} | null = null;

jest.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { MD5: 'MD5' },
  CryptoEncoding: { HEX: 'hex' },
  getRandomBytesAsync: jest.fn(async () => new Uint8Array([0xaa, 0xbb])),
  digestStringAsync: jest.fn(async () => 'deadbeef'),
}));

jest.mock('../../store/authStore', () => ({
  authStore: { getState: () => mockAuthState },
}));

jest.mock('../../store/deviceIdentityStore', () => ({
  deviceIdentityStore: { getState: () => mockIdentityState },
}));

jest.mock('../../store/playerStore', () => ({
  playerStore: {
    getState: () => mockPlayerState,
    subscribe: jest.fn(),
  },
}));

jest.mock('../../store/liveSyncStore', () => ({
  liveSyncStore: { getState: () => mockLiveSyncState },
}));

jest.mock('../subsonicService', () => ({
  getApi: jest.fn(() => mockApi),
  normalizeServerUrl: (url: string) => url,
}));

// --- WebSocket-Mock ---

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;
  readyState = MockWebSocket.CONNECTING;
  sent: string[] = [];
  closed = false;

  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
    this.readyState = MockWebSocket.CLOSED;
  }
}

let mockWs: MockWebSocket;
const originalWebSocket = global.WebSocket;

// Frische Modul-Instanz pro Test — der Service haelt Zustand in Modul-Variablen.
let service: typeof import('../liveSyncService');

beforeEach(() => {
  jest.useFakeTimers();
  jest.resetModules();
  mockLiveSyncState.enabled = true;
  mockLiveSyncState.isOwner = false;
  mockLiveSyncState.group = null;
  mockApi = null;
  mockLiveSyncState.sessionId = 'default';
  mockLiveSyncState.sessions = [];
  mockLiveSyncState.peerRoutes = {};
  // Cross-Test-Leak verhindern: Tests duerfen den Player-Zustand mutieren.
  mockPlayerState.playbackState = 'playing';
  mockPlayerState.currentTrack = { id: 'track-42' } as any;
  mockPlayerState.currentTrackIndex = 0;
  mockPlayerState.position = 12.5;
  mockPlayerState.queue = [{ id: 'track-42' }, { id: 'track-43' }] as any[];
  jest.clearAllMocks();

  mockWs = new MockWebSocket();
  const mockWsCtor = jest.fn(() => mockWs) as unknown as {
    CONNECTING: number;
    OPEN: number;
    CLOSING: number;
    CLOSED: number;
  };
  mockWsCtor.CONNECTING = MockWebSocket.CONNECTING;
  mockWsCtor.OPEN = MockWebSocket.OPEN;
  mockWsCtor.CLOSING = MockWebSocket.CLOSING;
  mockWsCtor.CLOSED = MockWebSocket.CLOSED;
  (global.WebSocket as unknown) = mockWsCtor;

  service = require('../liveSyncService');
});

afterEach(() => {
  service.cleanupLiveSyncService();
  (global.WebSocket as unknown) = originalWebSocket;
  jest.useRealTimers();
});

function openSocket() {
  mockWs.readyState = MockWebSocket.OPEN;
  mockWs.onopen?.();
}

function receive(msg: Record<string, unknown>) {
  mockWs.onmessage?.({ data: JSON.stringify(msg) });
}

function lastSent(): any {
  const raw = mockWs.sent[mockWs.sent.length - 1];
  return raw ? JSON.parse(raw) : null;
}

describe('liveSyncService (v1.1)', () => {
  it('baut die WS-URL aus der Server-URL und sendet hello mit credential', async () => {
    await service.connect();
    expect(global.WebSocket).toHaveBeenCalledWith('wss://music.lenkenhoff.de/livesync/ws');

    openSocket();
    const hello = lastSent();
    expect(hello.type).toBe('hello');
    expect(hello.deviceId).toBe('device-uuid-1');
    expect(hello.deviceName).toBe('Pixel 8');
    // token/salt-Auth (legacyAuth=false)
    expect(hello.credential).toBe('u=andi&t=deadbeef&s=aabb');
  });

  it('sendet bei legacyAuth den encodierten Passwort-Parameter', async () => {
    mockAuthState.legacyAuth = true;
    await service.connect();
    openSocket();
    expect(lastSent().credential).toBe(`u=andi&p=enc:${mockAuthState.password
      .split('')
      .map((c) => c.charCodeAt(0).toString(16).padStart(2, '0'))
      .join('')}`);
    mockAuthState.legacyAuth = false;
  });

  it('anwendung von welcome: group im Store, owner-erkennung', async () => {
    await service.connect();
    openSocket();

    receive({
      type: 'welcome',
      group: {
        activeDeviceId: 'device-uuid-1',
        epoch: 3,
        trackId: 'track-42',
        positionMs: 5000,
        positionServerTs: Date.now(),
        isPlaying: true,
        queue: ['track-42'],
        queueIndex: 0,
        devices: [{ deviceId: 'device-uuid-1', deviceName: 'Pixel 8', lastSeen: Date.now() }],
      },
    });

    expect(mockLiveSyncState.setGroup).toHaveBeenCalled();
    expect(mockLiveSyncState.setOwner).toHaveBeenCalledWith(true);
  });

  it('heartbeat nur als owner, queue nur bei aenderung (passthrough)', async () => {
    await service.connect();
    openSocket();

    // Owner werden
    receive({
      type: 'welcome',
      group: {
        activeDeviceId: 'device-uuid-1',
        epoch: 1,
        trackId: null,
        positionMs: 0,
        positionServerTs: Date.now(),
        isPlaying: false,
        queue: null,
        queueIndex: null,
        devices: [],
      },
    });

    jest.advanceTimersByTime(3000);
    const first = mockWs.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === 'heartbeat');
    expect(first).toHaveLength(1);
    expect(first[0].epoch).toBe(1);
    expect(first[0].trackId).toBe('track-42');
    expect(first[0].positionMs).toBe(12500);
    expect(first[0].isPlaying).toBe(true);
    expect(first[0].queue).toEqual(['track-42', 'track-43']);
    expect(first[0].queueIndex).toBe(0);

    // Unveraenderte Queue -> Feld bleibt beim naechsten Heartbeat aus
    jest.advanceTimersByTime(3000);
    const second = mockWs.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === 'heartbeat');
    expect(second).toHaveLength(2);
    expect(second[1].queue).toBeUndefined();
  });

  it('impliziter takeover bei lokal abgespielter wiedergabe (nicht-owner)', async () => {
    await service.connect();
    openSocket();
    service.initLiveSyncService(); // watcher starten; connect() sieht offenes Socket

    // Kein lokales Play beim welcome -> kein Resync-Takeover
    mockPlayerState.playbackState = 'paused';
    receive({
      type: 'welcome',
      group: {
        activeDeviceId: 'anderes-geraet',
        epoch: 2,
        trackId: 'x',
        positionMs: 0,
        positionServerTs: Date.now(),
        isPlaying: false,
        queue: null,
        queueIndex: null,
        devices: [],
      },
    });
    expect(mockWs.sent.some((raw) => raw.includes('takeover_request'))).toBe(false);

    // Store-Watcher feuert auf playing-uebergang
    const subscribe = require('../../store/playerStore').playerStore.subscribe as jest.Mock;
    expect(subscribe).toHaveBeenCalled();
    const listener = subscribe.mock.calls[0][0];
    listener({ playbackState: 'playing' }, { playbackState: 'paused' });

    const takeover = mockWs.sent.map((raw) => JSON.parse(raw)).find((m) => m.type === 'takeover_request');
    expect(takeover).toBeDefined();
    expect(takeover.epoch).toBe(2);
    expect(takeover.resume).toBe(false);
  });

  it('takeover_granted an anderes geraet pausiert lokale wiedergabe', async () => {
    service.registerPlayerControls(mockControls);
    await service.connect();
    openSocket();

    receive({
      type: 'welcome',
      group: {
        activeDeviceId: 'device-uuid-1',
        epoch: 1,
        trackId: 'x',
        positionMs: 0,
        positionServerTs: Date.now(),
        isPlaying: true,
        queue: null,
        queueIndex: null,
        devices: [],
      },
    });
    expect(mockLiveSyncState.setOwner).toHaveBeenCalledWith(true);

    receive({
      type: 'takeover_granted',
      epoch: 2,
      activeDeviceId: 'anderes-geraet',
      trackId: 'x',
      positionMs: 1000,
      positionServerTs: Date.now(),
      isPlaying: true,
      queue: null,
      queueIndex: null,
      resume: false,
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(mockLiveSyncState.setOwner).toHaveBeenCalledWith(false);
    expect(mockControls.togglePlayPause).toHaveBeenCalled();
  });

  it('command_forward wird als owner an die player-controls gemappt', async () => {
    service.registerPlayerControls(mockControls);
    await service.connect();
    openSocket();
    receive({
      type: 'welcome',
      group: {
        activeDeviceId: 'device-uuid-1',
        epoch: 1,
        trackId: 'x',
        positionMs: 0,
        positionServerTs: Date.now(),
        isPlaying: false,
        queue: null,
        queueIndex: null,
        devices: [],
      },
    });

    receive({ type: 'command_forward', action: 'next' });
    receive({ type: 'command_forward', action: 'seek', value: 65000 });
    receive({ type: 'command_forward', action: 'pause' }); // playing -> toggle

    expect(mockControls.skipToNext).toHaveBeenCalledTimes(1);
    expect(mockControls.seekTo).toHaveBeenCalledWith(65);
    expect(mockControls.togglePlayPause).toHaveBeenCalledTimes(1);
  });

  it('duplikat-kick trennt und verhindert automatische neuverbindung', async () => {
    await service.connect();
    openSocket();

    receive({ type: 'error', message: 'duplicate device id' });
    expect(mockWs.closed).toBe(true);
    expect(mockLiveSyncState.setConnected).toHaveBeenCalledWith(false);

    // Kein Reconnect-Timer: Zeit verstreichen lassen, nichts passieren lassen
    jest.advanceTimersByTime(120000);
    expect(global.WebSocket).toHaveBeenCalledTimes(1);
  });

  it('requestTakeover mit resume schickt das flag mit', async () => {
    await service.connect();
    openSocket();
    service.requestTakeover({ resume: true });
    const takeover = lastSent();
    expect(takeover.type).toBe('takeover_request');
    expect(takeover.resume).toBe(true);
  });

  it('requestHandoff schickt targetDeviceId und resume (v1.2)', async () => {
    await service.connect();
    openSocket();
    service.requestHandoff('device-C', { resume: true });
    const handoff = lastSent();
    expect(handoff.type).toBe('handoff_request');
    expect(handoff.targetDeviceId).toBe('device-C');
    expect(handoff.resume).toBe(true);
    expect(handoff.epoch).toBe(0);
  });

  it('heartbeat sendet die volume der player-controls (v1.2)', async () => {
    service.registerPlayerControls(mockControls);
    await service.connect();
    openSocket();

    receive({
      type: 'welcome',
      group: {
        activeDeviceId: 'device-uuid-1',
        epoch: 1,
        trackId: null,
        positionMs: 0,
        positionServerTs: Date.now(),
        isPlaying: false,
        volume: null,
        queue: null,
        queueIndex: null,
        devices: [],
      },
    });

    jest.advanceTimersByTime(3000);
    const heartbeats = mockWs.sent
      .map((raw) => JSON.parse(raw))
      .filter((m) => m.type === 'heartbeat');
    expect(heartbeats).toHaveLength(1);
    expect(heartbeats[0].volume).toBe(0.55);
  });

  it('state ohne volume-feld behaelt den letzten bekannten stand', async () => {
    await service.connect();
    openSocket();

    receive({
      type: 'state',
      activeDeviceId: 'anderes-geraet',
      epoch: 3,
      trackId: 'x',
      positionMs: 1000,
      positionServerTs: Date.now(),
      isPlaying: true,
      volume: 0.4,
      queue: null,
      queueIndex: null,
      devices: [],
    });
    expect(mockLiveSyncState.group?.volume).toBe(0.4);

    // volume abwesend = unverändert (gleiche Konvention wie queue)
    receive({
      type: 'state',
      activeDeviceId: 'anderes-geraet',
      epoch: 3,
      trackId: 'x',
      positionMs: 2000,
      positionServerTs: Date.now(),
      isPlaying: true,
      queue: null,
      queueIndex: null,
      devices: [],
    });
    expect(mockLiveSyncState.group?.volume).toBe(0.4);

    receive({
      type: 'state',
      activeDeviceId: 'anderes-geraet',
      epoch: 3,
      trackId: 'x',
      positionMs: 3000,
      positionServerTs: Date.now(),
      isPlaying: true,
      volume: 0.9,
      queue: null,
      queueIndex: null,
      devices: [],
    });
    expect(mockLiveSyncState.group?.volume).toBe(0.9);
  });

  it('command_forward: volume, play_index und remove erreichen die controls (v1.2)', async () => {
    service.registerPlayerControls(mockControls);
    await service.connect();
    openSocket();
    receive({
      type: 'welcome',
      group: {
        activeDeviceId: 'device-uuid-1',
        epoch: 1,
        trackId: 'x',
        positionMs: 0,
        positionServerTs: Date.now(),
        isPlaying: false,
        volume: null,
        queue: null,
        queueIndex: null,
        devices: [],
      },
    });

    receive({ type: 'command_forward', action: 'volume', value: 0.3 });
    receive({ type: 'command_forward', action: 'play_index', value: 2 });
    receive({ type: 'command_forward', action: 'remove', value: 1 });

    expect(mockControls.setVolume).toHaveBeenCalledWith(0.3);
    expect(mockControls.skipToTrack).toHaveBeenCalledWith(2);
    expect(mockControls.removeFromQueue).toHaveBeenCalledWith(1);
  });

  it('command_forward add: trackId wird selbst geladen und angehaengt', async () => {
    service.registerPlayerControls(mockControls);
    const remoteSong = { id: 'track-99', title: 'Neu', artist: 'Wer' };
    mockApi = { getSong: jest.fn(async () => ({ status: 'ok', song: remoteSong })) };
    await service.connect();
    openSocket();
    receive({
      type: 'welcome',
      group: {
        activeDeviceId: 'device-uuid-1',
        epoch: 1,
        trackId: 'x',
        positionMs: 0,
        positionServerTs: Date.now(),
        isPlaying: false,
        volume: null,
        queue: null,
        queueIndex: null,
        devices: [],
      },
    });

    receive({ type: 'command_forward', action: 'add', value: 'track-99' });

    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(mockApi.getSong).toHaveBeenCalledWith({ id: 'track-99' });
    expect(mockControls.addToQueue).toHaveBeenCalledWith([remoteSong]);
  });

  it('takeover_granted an self mit resume stellt die remote-queue wieder her', async () => {
    service.registerPlayerControls(mockControls);
    mockApi = {
      getSong: jest.fn(async ({ id }: { id: string }) => ({
        status: 'ok',
        song: { id, title: `Titel ${id}`, duration: 200 },
      })),
    };
    await service.connect();
    openSocket();
    receive({
      type: 'welcome',
      group: {
        activeDeviceId: 'anderes-geraet',
        epoch: 4,
        trackId: 'track-42',
        positionMs: 5000,
        positionServerTs: Date.now(),
        isPlaying: true,
        volume: null,
        queue: null,
        queueIndex: null,
        devices: [],
      },
    });

    receive({
      type: 'takeover_granted',
      epoch: 5,
      activeDeviceId: 'device-uuid-1',
      trackId: 'track-42',
      positionMs: 5000,
      positionServerTs: Date.now(),
      isPlaying: true,
      queue: ['track-42', 'track-43'],
      queueIndex: 0,
      resume: true,
    });

    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(mockControls.restoreServerQueue).toHaveBeenCalledWith(
      [expect.objectContaining({ id: 'track-42' }), expect.objectContaining({ id: 'track-43' })],
      0,
      expect.any(Number),
    );
  });
});

describe('liveSyncService multi-sessions (v1.3)', () => {
  it('hello schickt die persistierte sessionId mit', async () => {
    mockLiveSyncState.sessionId = 'sabc123';
    await service.connect();
    openSocket();
    const hello = lastSent();
    expect(hello.type).toBe('hello');
    expect(hello.sessionId).toBe('sabc123');
  });

  it('welcome uebernimmt sessionId und sessions-uebersicht in den store', async () => {
    await service.connect();
    openSocket();
    receive({
      type: 'welcome',
      sessionId: 'sxyz789',
      group: {
        sessionId: 'sxyz789',
        activeDeviceId: 'anderes-geraet',
        epoch: 3,
        trackId: 'x',
        positionMs: 0,
        positionServerTs: Date.now(),
        isPlaying: false,
        queue: null,
        queueIndex: null,
        devices: [],
      },
      sessions: [
        { sessionId: 'default', createdAt: 1, activeDeviceId: 'a', isPlaying: true, trackId: 't', devices: [] },
        { sessionId: 'sxyz789', createdAt: 2, activeDeviceId: 'b', isPlaying: false, trackId: null, devices: [] },
      ],
    });
    expect(mockLiveSyncState.setSessionId).toHaveBeenCalledWith('sxyz789');
    expect(mockLiveSyncState.setSessions).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ sessionId: 'default' })]),
    );
  });

  it('sessions-nachricht aktualisiert die uebersicht ohne group', async () => {
    await service.connect();
    openSocket();
    receive({
      type: 'sessions',
      sessions: [
        { sessionId: 'default', createdAt: 1, activeDeviceId: null, isPlaying: false, trackId: null, devices: [] },
      ],
    });
    expect(mockLiveSyncState.setSessions).toHaveBeenCalledTimes(1);
    expect(mockLiveSyncState.group).toBeNull();
  });

  it('createSession sendet session_create; laufende wiedergabe uebernimmt die neue session', async () => {
    await service.connect();
    openSocket();
    service.createSession();
    expect(lastSent().type).toBe('session_create');

    // welcome der frischen session: kein owner, epoch 0 -> impliziter takeover
    receive({
      type: 'welcome',
      sessionId: 'snew01',
      group: {
        sessionId: 'snew01',
        activeDeviceId: null,
        epoch: 0,
        trackId: null,
        positionMs: 0,
        positionServerTs: Date.now(),
        isPlaying: false,
        queue: null,
        queueIndex: null,
        devices: [],
      },
      sessions: [],
    });
    const takeover = mockWs.sent
      .map((raw) => JSON.parse(raw))
      .find((m) => m.type === 'takeover_request');
    expect(takeover).toBeDefined();
    expect(takeover.epoch).toBe(0);
  });

  it('switchSession sendet session_switch und klaut beim ansehen keine ownership', async () => {
    await service.connect();
    openSocket();
    service.initLiveSyncService(); // watcher starten
    service.switchSession('sxyz789');
    const switchMsg = lastSent();
    expect(switchMsg.type).toBe('session_switch');
    expect(switchMsg.sessionId).toBe('sxyz789');

    // welcome der fremden session waehrend lokale wiedergabe laeuft:
    // KEIN impliziter takeover (nur ansehen)
    receive({
      type: 'welcome',
      sessionId: 'sxyz789',
      group: {
        sessionId: 'sxyz789',
        activeDeviceId: 'anderes-geraet',
        epoch: 3,
        trackId: 'x',
        positionMs: 0,
        positionServerTs: Date.now(),
        isPlaying: true,
        queue: null,
        queueIndex: null,
        devices: [],
      },
      sessions: [],
    });
    expect(
      mockWs.sent.some((raw) => raw.includes('takeover_request')),
    ).toBe(false);

    // Aber der naechste play-uebergang uebernimmt dann doch (watcher)
    const subscribe = require('../../store/playerStore').playerStore.subscribe as jest.Mock;
    const listener = subscribe.mock.calls[0][0];
    listener({ playbackState: 'playing' }, { playbackState: 'paused' });
    expect(
      mockWs.sent.map((raw) => JSON.parse(raw)).find((m) => m.type === 'takeover_request'),
    ).toBeDefined();
  });

  it('createSession ohne offenen socket sendet nichts', async () => {
    await service.connect(); // socket nicht geoeffnet
    service.createSession();
    expect(mockWs.sent.some((raw) => raw.includes('session_create'))).toBe(false);
  });
});

describe('liveSyncService: hardware-routes (v2.2)', () => {
  /**
   * Verbindung aufbauen, watcher starten (init verbindet nur, wenn noetig).
   * Muss innerhalb des Tests laufen — nach jest.resetModules() im beforeEach,
   * damit der rnqp-Mock dieselbe Instanz ist wie die des frisch geladenen
   * Service.
   */
  async function connectWithWatcher() {
    await service.connect();
    openSocket();
    service.initLiveSyncService();
    return require('react-native-queue-player');
  }

  it('empfaengt routes und legt sie je Peer im Store ab', async () => {
    await connectWithWatcher();
    receive({
      type: 'routes',
      fromDeviceId: 'peer-b',
      routes: [{ name: 'JBL Flip', modelName: '', protocol: 'bluetooth', isActive: true }],
    });
    expect(mockLiveSyncState.setPeerRoutes).toHaveBeenCalledWith('peer-b', [
      { name: 'JBL Flip', modelName: '', protocol: 'bluetooth', isActive: true },
    ]);
    expect(mockLiveSyncState.peerRoutes['peer-b']).toHaveLength(1);
  });

  it('sendet eigene routes nach welcome (force) und bei aenderung', async () => {
    await connectWithWatcher();
    // watcher-start hat einmal die leere Sicht gesendet — ab hier zaehlen
    mockWs.sent.length = 0;

    const rnqp = require('react-native-queue-player');
    rnqp.__cast.setAudioRoute({
      kind: 'bluetoothA2DP',
      name: 'JBL Flip',
      identifier: 'aa:bb:cc:dd:ee:ff',
      isExternal: true,
      isSystemManaged: true,
    });
    let sentRoutes = mockWs.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === 'routes');
    expect(sentRoutes).toHaveLength(1);
    expect(sentRoutes[0].routes).toEqual([
      { name: 'JBL Flip', modelName: '', protocol: 'bluetooth', isActive: true },
    ]);

    receive({
      type: 'welcome',
      group: {
        activeDeviceId: null,
        epoch: 1,
        trackId: null,
        positionMs: 0,
        positionServerTs: Date.now(),
        isPlaying: false,
        queue: null,
        queueIndex: null,
        devices: [],
      },
    });
    // welcome sendet force (dirty-flag bewusst umgangen): Neu-Beitritte
    // erfahren den Stand auch ohne lokale Aenderung
    sentRoutes = mockWs.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === 'routes');
    expect(sentRoutes).toHaveLength(2);
    expect(sentRoutes[1].routes).toEqual([
      { name: 'JBL Flip', modelName: '', protocol: 'bluetooth', isActive: true },
    ]);

    // Aenderung der Sicht -> erneutes Senden
    rnqp.__cast.setReceivers([
      {
        id: 'chromecast:abc',
        castProtocol: 'chromecast',
        name: 'Living Room',
        iconHint: 'speaker',
        capabilities: {},
        protocolVersion: '',
        modelName: 'Google Home',
      },
    ]);
    sentRoutes = mockWs.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === 'routes');
    expect(sentRoutes).toHaveLength(3);
    expect(sentRoutes[2].routes).toHaveLength(2);

    // Unveraenderte Sicht -> kein weiteres Senden (dirty flag)
    rnqp.__cast.setReceivers([
      {
        id: 'chromecast:abc',
        castProtocol: 'chromecast',
        name: 'Living Room',
        iconHint: 'speaker',
        capabilities: {},
        protocolVersion: '',
        modelName: 'Google Home',
      },
    ]);
    sentRoutes = mockWs.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === 'routes');
    expect(sentRoutes).toHaveLength(3);
  });

  it('receiver-isActive folgt der aktiven cast-route', async () => {
    await connectWithWatcher();
    const rnqp = require('react-native-queue-player');
    rnqp.__cast.setReceivers([
      {
        id: 'chromecast:abc',
        castProtocol: 'chromecast',
        name: 'Living Room',
        iconHint: 'speaker',
        capabilities: {},
        protocolVersion: '',
        modelName: 'Google Home',
      },
    ]);
    rnqp.__cast.setRoute({
      castProtocol: 'chromecast',
      receiverId: 'chromecast:abc',
      name: 'Living Room',
      iconHint: 'speaker',
      protocolVersion: '',
    });
    const sentRoutes = mockWs.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === 'routes');
    const last = sentRoutes[sentRoutes.length - 1];
    expect(last.routes[0]).toEqual({
      name: 'Living Room',
      modelName: 'Google Home',
      protocol: 'chromecast',
      isActive: true,
    });
  });

  it('sendet routes erneut, wenn ein geraet der session beitritt (sessions-diff)', async () => {
    await connectWithWatcher();
    const rnqp = require('react-native-queue-player');
    rnqp.__cast.setAudioRoute({
      kind: 'bluetoothA2DP',
      name: 'JBL Flip',
      identifier: '',
      isExternal: true,
      isSystemManaged: true,
    });
    receive({
      type: 'welcome',
      sessionId: 'default',
      group: {
        activeDeviceId: null,
        epoch: 1,
        trackId: null,
        positionMs: 0,
        positionServerTs: Date.now(),
        isPlaying: false,
        queue: null,
        queueIndex: null,
        devices: [{ deviceId: 'device-uuid-1', deviceName: 'Pixel 8', lastSeen: Date.now() }],
      },
      sessions: [
        {
          sessionId: 'default',
          createdAt: 1,
          activeDeviceId: null,
          isPlaying: false,
          trackId: null,
          devices: [{ deviceId: 'device-uuid-1', deviceName: 'Pixel 8' }],
        },
      ],
    });
    const before = mockWs.sent.filter((raw) => raw.includes('"routes"')).length;

    // peer-b tritt der default-session bei -> Neu-Senden der eigenen Sicht
    receive({
      type: 'sessions',
      sessions: [
        {
          sessionId: 'default',
          createdAt: 1,
          activeDeviceId: null,
          isPlaying: false,
          trackId: null,
          devices: [
            { deviceId: 'device-uuid-1', deviceName: 'Pixel 8' },
            { deviceId: 'peer-b', deviceName: 'iPad' },
          ],
        },
      ],
    });
    const after = mockWs.sent.filter((raw) => raw.includes('"routes"')).length;
    expect(after).toBeGreaterThan(before);

    // Play/Pause-Wechsel (sessions ohne Geraet-Diff) -> kein Neu-Senden
    receive({
      type: 'sessions',
      sessions: [
        {
          sessionId: 'default',
          createdAt: 1,
          activeDeviceId: 'device-uuid-1',
          isPlaying: true,
          trackId: 'track-42',
          devices: [
            { deviceId: 'device-uuid-1', deviceName: 'Pixel 8' },
            { deviceId: 'peer-b', deviceName: 'iPad' },
          ],
        },
      ],
    });
    expect(mockWs.sent.filter((raw) => raw.includes('"routes"'))).toHaveLength(after);
  });

  it('entfernt peer-routes beim disconnect', async () => {
    await connectWithWatcher();
    receive({
      type: 'routes',
      fromDeviceId: 'peer-b',
      routes: [{ name: 'JBL Flip', modelName: '', protocol: 'bluetooth', isActive: true }],
    });
    service.disconnect();
    expect(mockLiveSyncState.clearPeerRoutes).toHaveBeenCalled();
    expect(mockLiveSyncState.peerRoutes).toEqual({});
  });
});
