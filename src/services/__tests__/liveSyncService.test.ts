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

/** expo-battery-Mock: PowerState pro Test setzbar, Listener zum Auslösen. */
let mockBatteryListeners: Array<(event: unknown) => void> = [];
const mockPowerState = { batteryLevel: 0.8, batteryState: 2 };

jest.mock('expo-battery', () => ({
  BatteryState: { UNKNOWN: 0, UNPLUGGED: 1, CHARGING: 2, FULL: 3 },
  getPowerStateAsync: jest.fn(async () => mockPowerState),
  addBatteryLevelListener: jest.fn((cb) => {
    mockBatteryListeners.push(cb);
    return { remove: () => {} };
  }),
  addBatteryStateListener: jest.fn((cb) => {
    mockBatteryListeners.push(cb);
    return { remove: () => {} };
  }),
}));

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
  getOrCreateDeviceSecret: jest.fn(() => 'mock-device-secret'),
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

// play_tracks-Toast (v2.5): flashSuccess-Label prüfen ohne die echte Pill.
const mockFlashSuccess = jest.fn();
jest.mock('../../store/playbackToastStore', () => ({
  playbackToastStore: { getState: () => ({ flashSuccess: mockFlashSuccess }) },
}));

jest.mock('../../i18n/i18n', () => ({
  __esModule: true,
  default: {
    t: (key: string, opts?: { device?: string }) =>
      opts?.device != null ? `${key}:${opts.device}` : key,
  },
}));

jest.mock('../subsonicService', () => ({
  getApi: jest.fn(() => mockApi),
  normalizeServerUrl: (url: string) => url,
}));

// WebRTC-Mesh (PROTOCOL.md v1.3): Fake statt natives Modul — ohne Mock würde
// LivesyncMesh.create() null liefern und der P2P-Pfad bliebe ungetestet.
jest.mock('react-native-webrtc', () =>
  require('../../test-utils/fakeWebRtc').webRtcModule,
);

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
  mockLiveSyncState.connected = false;
  mockBatteryListeners = [];
  mockPowerState.batteryLevel = 0.8;
  mockPowerState.batteryState = 2;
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
    expect(hello.client).toBe('substreamer');
    expect(hello.version).toBe(2);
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

  it('geraete-secret-mismatch trennt und verhindert automatische neuverbindung', async () => {
    await service.connect();
    openSocket();

    receive({ type: 'error', message: 'device secret mismatch' });
    expect(mockWs.closed).toBe(true);
    expect(mockLiveSyncState.setConnected).toHaveBeenCalledWith(false);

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

describe('liveSyncService: hardware-failover (Owner verliert Ziel D)', () => {
  const BT_JBL = {
    kind: 'bluetoothA2DP',
    name: 'JBL Flip',
    identifier: '',
    isExternal: true,
    isSystemManaged: true,
  };
  const LOCAL_SPEAKER = {
    kind: 'speaker',
    name: '',
    identifier: '',
    isExternal: false,
    isSystemManaged: true,
  };
  const CC_RECEIVER = {
    id: 'chromecast:abc',
    castProtocol: 'chromecast',
    name: 'Living Room',
    iconHint: 'speaker',
    capabilities: {},
    protocolVersion: '',
    modelName: 'Google Home',
  };

  function sentOf(type: string): any[] {
    return mockWs.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === type);
  }

  function probes(): any[] {
    return sentOf('signal').filter((m) => m.payload?.kind === 'hwFailoverProbe');
  }

  function welcomeAsOwner(peerIds: string[] = []): void {
    receive({
      type: 'welcome',
      group: {
        activeDeviceId: 'device-uuid-1',
        epoch: 1,
        trackId: 'track-42',
        positionMs: 1000,
        positionServerTs: Date.now(),
        isPlaying: true,
        volume: null,
        queue: ['track-42'],
        queueIndex: 0,
        devices: [
          { deviceId: 'device-uuid-1', deviceName: 'Pixel 8', lastSeen: Date.now() },
          ...peerIds.map((id) => ({ deviceId: id, deviceName: id, lastSeen: Date.now() })),
        ],
      },
    });
  }

  async function connectWithWatcher() {
    service.registerPlayerControls(mockControls);
    await service.connect();
    openSocket();
    service.initLiveSyncService();
    return require('react-native-queue-player');
  }

  it('verlorene OS-Route (BT → Lautsprecher) probt alle Session-Peers', async () => {
    const rnqp = await connectWithWatcher();
    welcomeAsOwner(['peer-b', 'peer-c']);
    rnqp.__cast.setAudioRoute(BT_JBL);
    rnqp.__cast.setAudioRoute(LOCAL_SPEAKER);

    const sent = probes();
    expect(sent).toHaveLength(2);
    expect(new Set(sent.map((m) => m.toDeviceId))).toEqual(new Set(['peer-b', 'peer-c']));
    expect(sent[0].payload.route).toEqual({
      name: 'JBL Flip',
      modelName: '',
      protocol: 'bluetooth',
    });
    expect(typeof sent[0].payload.requestId).toBe('string');
    expect(mockControls.togglePlayPause).not.toHaveBeenCalled();
  });

  it('Übergabe an den besten Kandidaten: active schlägt charging-visible', async () => {
    const rnqp = await connectWithWatcher();
    welcomeAsOwner(['peer-b', 'peer-c']);
    rnqp.__cast.setAudioRoute(BT_JBL);
    rnqp.__cast.setAudioRoute(LOCAL_SPEAKER);

    for (const probe of probes()) {
      const isPeerC = probe.toDeviceId === 'peer-c';
      receive({
        type: 'signal',
        fromDeviceId: probe.toDeviceId,
        payload: {
          kind: 'hwFailoverProbeResponse',
          requestId: probe.payload.requestId,
          reachable: isPeerC ? 'active' : 'visible',
          battery: { level: 0.5, charging: !isPeerC },
        },
      });
    }
    await jest.advanceTimersByTimeAsync(5000);

    const handoffs = sentOf('handoff_request');
    expect(handoffs).toHaveLength(1);
    expect(handoffs[0].targetDeviceId).toBe('peer-c');
    expect(handoffs[0].resume).toBe(true);
    expect(mockControls.togglePlayPause).not.toHaveBeenCalled();
  });

  it('Antwort ohne Kandidat: Pause statt Übergabe ("wie bisher")', async () => {
    const rnqp = await connectWithWatcher();
    welcomeAsOwner(['peer-b']);
    rnqp.__cast.setAudioRoute(BT_JBL);
    rnqp.__cast.setAudioRoute(LOCAL_SPEAKER);

    await jest.advanceTimersByTimeAsync(5000);
    expect(sentOf('handoff_request')).toHaveLength(0);
    expect(mockControls.togglePlayPause).toHaveBeenCalledTimes(1);
  });

  it('Antwort nur "no": ebenfalls Pause', async () => {
    const rnqp = await connectWithWatcher();
    welcomeAsOwner(['peer-b']);
    rnqp.__cast.setAudioRoute(BT_JBL);
    rnqp.__cast.setAudioRoute(LOCAL_SPEAKER);

    const probe = probes()[0];
    receive({
      type: 'signal',
      fromDeviceId: 'peer-b',
      payload: {
        kind: 'hwFailoverProbeResponse',
        requestId: probe.payload.requestId,
        reachable: 'no',
        battery: { level: 0.9, charging: true },
      },
    });
    await jest.advanceTimersByTimeAsync(5000);
    expect(sentOf('handoff_request')).toHaveLength(0);
    expect(mockControls.togglePlayPause).toHaveBeenCalledTimes(1);
  });

  it('keine Peers in der Session: sofort pausieren', async () => {
    const rnqp = await connectWithWatcher();
    welcomeAsOwner([]);
    rnqp.__cast.setAudioRoute(BT_JBL);
    rnqp.__cast.setAudioRoute(LOCAL_SPEAKER);

    expect(probes()).toHaveLength(0);
    expect(mockControls.togglePlayPause).toHaveBeenCalledTimes(1);
  });

  it('als Nicht-Owner keinen Failover anstoßen', async () => {
    const rnqp = await connectWithWatcher();
    receive({
      type: 'welcome',
      group: {
        activeDeviceId: 'peer-b',
        epoch: 1,
        trackId: 'track-42',
        positionMs: 1000,
        positionServerTs: Date.now(),
        isPlaying: true,
        volume: null,
        queue: null,
        queueIndex: null,
        devices: [
          { deviceId: 'device-uuid-1', deviceName: 'Pixel 8', lastSeen: Date.now() },
          { deviceId: 'peer-b', deviceName: 'iPad', lastSeen: Date.now() },
        ],
      },
    });
    rnqp.__cast.setAudioRoute(BT_JBL);
    rnqp.__cast.setAudioRoute(LOCAL_SPEAKER);

    expect(probes()).toHaveLength(0);
    expect(mockControls.togglePlayPause).not.toHaveBeenCalled();
  });

  it('Zielwechsel extern → extern ist kein Verlust von D', async () => {
    const rnqp = await connectWithWatcher();
    welcomeAsOwner(['peer-b']);
    rnqp.__cast.setAudioRoute(BT_JBL);
    rnqp.__cast.setAudioRoute({
      kind: 'bluetoothA2DP',
      name: 'Sony SRS',
      identifier: '',
      isExternal: true,
      isSystemManaged: true,
    });
    expect(probes()).toHaveLength(0);
  });

  it('Cast-Session-Tod mit networkLoss probt die Peers', async () => {
    const rnqp = await connectWithWatcher();
    welcomeAsOwner(['peer-b']);
    rnqp.__cast.setReceivers([CC_RECEIVER]);
    rnqp.__cast.setRoute({
      castProtocol: 'chromecast',
      receiverId: 'chromecast:abc',
      name: 'Living Room',
      iconHint: 'speaker',
      protocolVersion: '',
    });
    expect(probes()).toHaveLength(0);

    rnqp.__cast.emitSessionDied({ receiverId: 'chromecast:abc', reason: 'networkLoss' });
    const sent = probes();
    expect(sent).toHaveLength(1);
    expect(sent[0].payload.route).toEqual({
      name: 'Living Room',
      modelName: 'Google Home',
      protocol: 'chromecast',
    });
  });

  it('bewusstes Trennen (userDisconnect) löst nichts aus', async () => {
    const rnqp = await connectWithWatcher();
    welcomeAsOwner(['peer-b']);
    rnqp.__cast.setReceivers([CC_RECEIVER]);
    rnqp.__cast.setRoute({
      castProtocol: 'chromecast',
      receiverId: 'chromecast:abc',
      name: 'Living Room',
      iconHint: 'speaker',
      protocolVersion: '',
    });
    rnqp.__cast.emitSessionDied({ receiverId: 'chromecast:abc', reason: 'userDisconnect' });
    expect(probes()).toHaveLength(0);
    expect(mockControls.togglePlayPause).not.toHaveBeenCalled();
  });

  it('Cast-Routen-Wechsel extern→lokal allein triggert nicht (Grund fehlt)', async () => {
    const rnqp = await connectWithWatcher();
    welcomeAsOwner(['peer-b']);
    rnqp.__cast.setReceivers([CC_RECEIVER]);
    rnqp.__cast.setRoute({
      castProtocol: 'chromecast',
      receiverId: 'chromecast:abc',
      name: 'Living Room',
      iconHint: 'speaker',
      protocolVersion: '',
    });
    // Route fällt auf lokal — ohne sessionDied-reason bewusst kein Failover
    rnqp.__cast.setRoute({
      castProtocol: 'local',
      receiverId: '',
      name: 'Phone speaker',
      iconHint: 'phone',
      protocolVersion: '',
    });
    expect(probes()).toHaveLength(0);
  });
});

describe('liveSyncService: hardware-failover (Peer-Seite: Probe + Übernahme)', () => {
  function sentOf(type: string): any[] {
    return mockWs.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === type);
  }

  function probeResponses(): any[] {
    return sentOf('signal').filter((m) => m.payload?.kind === 'hwFailoverProbeResponse');
  }

  async function connectWithWatcher() {
    service.registerPlayerControls(mockControls);
    await service.connect();
    openSocket();
    service.initLiveSyncService();
    return require('react-native-queue-player');
  }

  it('antwortet "active", wenn die eigene OS-Route das Ziel ist', async () => {
    const rnqp = await connectWithWatcher();
    rnqp.__cast.setAudioRoute({
      kind: 'bluetoothA2DP',
      name: 'JBL Flip',
      identifier: '',
      isExternal: true,
      isSystemManaged: true,
    });
    receive({
      type: 'signal',
      fromDeviceId: 'peer-a',
      payload: {
        kind: 'hwFailoverProbe',
        requestId: 'req-1',
        route: { name: 'JBL Flip', modelName: '', protocol: 'bluetooth' },
      },
    });
    await jest.advanceTimersByTimeAsync(0);

    const replies = probeResponses();
    expect(replies).toHaveLength(1);
    expect(replies[0].toDeviceId).toBe('peer-a');
    expect(replies[0].payload.reachable).toBe('active');
    expect(replies[0].payload.requestId).toBe('req-1');
    expect(replies[0].payload.battery).toEqual({ level: 0.8, charging: true });
  });

  it('antwortet "no" für Bluetooth, das die eigene OS-Route nicht ist', async () => {
    await connectWithWatcher();
    receive({
      type: 'signal',
      fromDeviceId: 'peer-a',
      payload: {
        kind: 'hwFailoverProbe',
        requestId: 'req-1',
        route: { name: 'JBL Flip', modelName: '', protocol: 'bluetooth' },
      },
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(probeResponses()[0].payload.reachable).toBe('no');
  });

  it('antwortet "visible", wenn die Discovery den Receiver kennt, und übernimmt am Ziel', async () => {
    const rnqp = await connectWithWatcher();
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
    receive({
      type: 'signal',
      fromDeviceId: 'peer-a',
      payload: {
        kind: 'hwFailoverProbe',
        requestId: 'req-2',
        route: { name: 'Living Room', modelName: 'Google Home', protocol: 'chromecast' },
      },
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(probeResponses()[0].payload.reachable).toBe('visible');

    // Grant: erst D selbst verbinden, dann die Session fortsetzen
    mockApi = {
      getSong: async () => ({ status: 'ok', song: { id: 'track-42' } }),
    };
    receive({
      type: 'takeover_granted',
      sessionId: 'default',
      epoch: 2,
      activeDeviceId: 'device-uuid-1',
      trackId: 'track-42',
      positionMs: 1000,
      positionServerTs: Date.now(),
      isPlaying: true,
      queue: ['track-42'],
      queueIndex: 0,
      resume: true,
    });
    await jest.advanceTimersByTimeAsync(0);

    expect(rnqp.Cast.connect).toHaveBeenCalledWith('chromecast:abc');
    expect(mockControls.restoreServerQueue).toHaveBeenCalledWith(
      [{ id: 'track-42' }],
      0,
      expect.any(Number),
    );
  });

  it('lehnt die Übernahme ab, wenn der Connect zum Ziel misslingt', async () => {
    const rnqp = await connectWithWatcher();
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
    rnqp.Cast.connect.mockRejectedValueOnce(new Error('connect failed'));
    receive({
      type: 'signal',
      fromDeviceId: 'peer-a',
      payload: {
        kind: 'hwFailoverProbe',
        requestId: 'req-3',
        route: { name: 'Living Room', modelName: 'Google Home', protocol: 'chromecast' },
      },
    });
    await jest.advanceTimersByTimeAsync(0);

    receive({
      type: 'takeover_granted',
      sessionId: 'default',
      epoch: 2,
      activeDeviceId: 'device-uuid-1',
      trackId: 'track-42',
      positionMs: 1000,
      positionServerTs: Date.now(),
      isPlaying: true,
      queue: ['track-42'],
      queueIndex: 0,
      resume: true,
    });
    await jest.advanceTimersByTimeAsync(0);

    expect(rnqp.Cast.connect).toHaveBeenCalledWith('chromecast:abc');
    expect(mockControls.restoreServerQueue).not.toHaveBeenCalled();
  });

  it('Handoff ohne Probe-Kontext bleibt beim normalen Resume', async () => {
    const rnqp = await connectWithWatcher();
    mockApi = {
      getSong: async () => ({ status: 'ok', song: { id: 'track-42' } }),
    };
    receive({
      type: 'takeover_granted',
      sessionId: 'default',
      epoch: 2,
      activeDeviceId: 'device-uuid-1',
      trackId: 'track-42',
      positionMs: 1000,
      positionServerTs: Date.now(),
      isPlaying: true,
      queue: ['track-42'],
      queueIndex: 0,
      resume: true,
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(rnqp.Cast.connect).not.toHaveBeenCalled();
    expect(mockControls.restoreServerQueue).toHaveBeenCalled();
  });
});

describe('liveSyncService: hardware-failover (Regel 2: niedriger Akku gibt ab)', () => {
  const BT_JBL = {
    kind: 'bluetoothA2DP',
    name: 'JBL Flip',
    identifier: '',
    isExternal: true,
    isSystemManaged: true,
  };

  function sentOf(type: string): any[] {
    return mockWs.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === type);
  }

  function probes(): any[] {
    return sentOf('signal').filter((m) => m.payload?.kind === 'hwFailoverProbe');
  }

  function welcomeAsOwner(peerIds: string[] = []): void {
    receive({
      type: 'welcome',
      group: {
        activeDeviceId: 'device-uuid-1',
        epoch: 1,
        trackId: 'track-42',
        positionMs: 1000,
        positionServerTs: Date.now(),
        isPlaying: true,
        volume: null,
        queue: ['track-42'],
        queueIndex: 0,
        devices: [
          { deviceId: 'device-uuid-1', deviceName: 'Pixel 8', lastSeen: Date.now() },
          ...peerIds.map((id) => ({ deviceId: id, deviceName: id, lastSeen: Date.now() })),
        ],
      },
    });
  }

  async function connectWithWatcher() {
    await service.connect();
    openSocket();
    service.initLiveSyncService();
    return require('react-native-queue-player');
  }

  it('unter 10% im Akkubetrieb: Probe mit Auto-Handoff-Fallback, Übergabe ohne Ziel', async () => {
    const rnqp = await connectWithWatcher();
    welcomeAsOwner(['peer-b', 'peer-c']);
    rnqp.__cast.setAudioRoute(BT_JBL);

    mockPowerState.batteryLevel = 0.05;
    mockPowerState.batteryState = 1; // UNPLUGGED
    mockBatteryListeners[0]({ batteryLevel: 0.05 });
    await jest.advanceTimersByTimeAsync(0);

    expect(probes()).toHaveLength(2);
    // Kein Peer erreicht D → Auto-Handoff (Variante 4): relay wählt das Ziel
    await jest.advanceTimersByTimeAsync(5000);
    const handoffs = sentOf('handoff_request');
    expect(handoffs).toHaveLength(1);
    expect(handoffs[0].targetDeviceId).toBeUndefined();
    expect(handoffs[0].resume).toBe(true);
  });

  it('unter 10% ohne geteiltes Ziel: direkter Auto-Handoff ohne Probe', async () => {
    await connectWithWatcher();
    welcomeAsOwner(['peer-b']);

    mockPowerState.batteryLevel = 0.07;
    mockPowerState.batteryState = 1;
    mockBatteryListeners[0]({ batteryLevel: 0.07 });
    await jest.advanceTimersByTimeAsync(0);

    expect(probes()).toHaveLength(0);
    const handoffs = sentOf('handoff_request');
    expect(handoffs).toHaveLength(1);
    expect(handoffs[0].targetDeviceId).toBeUndefined();
  });

  it('am Netzstrom oder über der Schwelle: keine Abgabe', async () => {
    await connectWithWatcher();
    welcomeAsOwner(['peer-b']);

    // charging (default) — auch unter 10% keine Abgabe
    mockPowerState.batteryLevel = 0.05;
    mockPowerState.batteryState = 2; // CHARGING
    mockBatteryListeners[0]({ batteryLevel: 0.05 });
    await jest.advanceTimersByTimeAsync(0);

    // Akkubetrieb, aber über der Schwelle
    mockPowerState.batteryLevel = 0.5;
    mockPowerState.batteryState = 1;
    mockBatteryListeners[0]({ batteryLevel: 0.5 });
    await jest.advanceTimersByTimeAsync(0);

    expect(probes()).toHaveLength(0);
    expect(sentOf('handoff_request')).toHaveLength(0);
  });

  it('löst pro Unterschreiten nur einmal aus (re-arm beim Laden)', async () => {
    await connectWithWatcher();
    welcomeAsOwner(['peer-b']);

    mockPowerState.batteryLevel = 0.05;
    mockPowerState.batteryState = 1;
    mockBatteryListeners[0]({ batteryLevel: 0.05 });
    await jest.advanceTimersByTimeAsync(0);
    expect(sentOf('handoff_request')).toHaveLength(1);

    // Zweites Event unter der Schwelle: Cooldown/Arming verhindern Spam
    mockBatteryListeners[0]({ batteryLevel: 0.04 });
    await jest.advanceTimersByTimeAsync(0);
    expect(sentOf('handoff_request')).toHaveLength(1);
  });
});


describe('liveSyncService P2P-Data-Plane (v1.3)', () => {
  const PEER_ID = 'peer-999';

  /** Frische Fake-Modul-Instanz — dieselbe, die der Service per Mock bekommt. */
  function fakeWebRtc(): typeof import('../../test-utils/fakeWebRtc') {
    return require('../../test-utils/fakeWebRtc');
  }

  function signalsOf(): any[] {
    return mockWs.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === 'signal');
  }

  function sentOf(type: string): any[] {
    return mockWs.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === type);
  }

  function welcomeWith(owner: string, peers: string[]): void {
    receive({
      type: 'welcome',
      group: {
        activeDeviceId: owner,
        epoch: 1,
        trackId: 'track-42',
        positionMs: 1000,
        positionServerTs: Date.now(),
        isPlaying: false,
        volume: null,
        queue: null,
        queueIndex: null,
        devices: [
          { deviceId: 'device-uuid-1', deviceName: 'Pixel 8', lastSeen: Date.now() },
          ...peers.map((id) => ({ deviceId: id, deviceName: id, lastSeen: Date.now() })),
        ],
      },
    });
  }

  async function flushMicrotasks(ticks = 12): Promise<void> {
    for (let i = 0; i < ticks; i++) await Promise.resolve();
  }

  /** Offer abwarten und die (simulierte) Answer des Peers einspeisen. */
  async function completeHandshake(peerId: string): Promise<void> {
    await flushMicrotasks();
    const offer = signalsOf().find(
      (m) => m.toDeviceId === peerId && m.payload?.kind === 'offer',
    );
    expect(offer).toBeDefined();
    receive({
      type: 'signal',
      fromDeviceId: peerId,
      payload: { kind: 'answer', description: { sdp: 'v=0 fake answer', type: 'answer' } },
    });
    await flushMicrotasks();
  }

  function initiatorChannel(label: string) {
    const initiator = fakeWebRtc().FakeRTCPeerConnection.instances.find(
      (pc: { createdChannels: unknown[] }) => pc.createdChannels.length > 0,
    );
    if (!initiator) throw new Error('no initiator peer connection');
    const channel = initiator.createdChannels.find((c: { label: string }) => c.label === label);
    if (!channel) throw new Error(`no channel with label ${label}`);
    return channel;
  }

  it('begrüßt Peers mit WebRTC-Signaling über das Relay (offer + candidate)', async () => {
    mockPlayerState.playbackState = 'paused';
    await service.connect();
    openSocket();
    welcomeWith(PEER_ID, [PEER_ID]);
    await flushMicrotasks();

    // 'device-uuid-1' < 'peer-999': dieses Gerät ist Initiator (Glare-Regel).
    const kinds = signalsOf()
      .filter((m) => m.toDeviceId === PEER_ID)
      .map((m) => m.payload.kind);
    expect(kinds).toContain('offer');
    expect(kinds).toContain('candidate');
  });

  it('fährt Kommandos bevorzugt über den Mesh statt über das Relay', async () => {
    service.registerPlayerControls(mockControls);
    mockPlayerState.playbackState = 'paused';
    await service.connect();
    openSocket();
    welcomeWith(PEER_ID, [PEER_ID]);
    await completeHandshake(PEER_ID);

    service.sendCommand('play');

    // Nicht über das Relay geschickt...
    expect(sentOf('command')).toHaveLength(0);
    // ...sondern über den DataChannel, mit dem type-Feld für parseMeshMessage.
    const sent = initiatorChannel('livesync-command').sent.map((raw: string) =>
      JSON.parse(raw),
    );
    expect(sent).toContainEqual({ type: 'command', action: 'play' });
  });

  it('fällt ohne offenen Mesh-Kanal auf das Relay zurück', async () => {
    service.registerPlayerControls(mockControls);
    mockPlayerState.playbackState = 'paused';
    await service.connect();
    openSocket();
    welcomeWith(PEER_ID, [PEER_ID]);
    await flushMicrotasks(); // Offer raus, aber keine Answer: Kanal zu

    service.sendCommand('play');
    expect(sentOf('command')).toHaveLength(1);
  });

  it('broadcastet als Owner den P2P-State alle 500ms direkt an die Peers', async () => {
    service.registerPlayerControls(mockControls);
    mockPlayerState.playbackState = 'playing';
    await service.connect();
    openSocket();
    welcomeWith('device-uuid-1', [PEER_ID]);
    await completeHandshake(PEER_ID);

    await jest.advanceTimersByTimeAsync(500);
    const states = initiatorChannel('livesync-state').sent.map((raw: string) =>
      JSON.parse(raw),
    );
    expect(states.length).toBeGreaterThan(0);
    expect(states[0]).toMatchObject({
      type: 'state',
      epoch: 1,
      activeDeviceId: 'device-uuid-1',
      trackId: 'track-42',
      positionMs: 12500,
      isPlaying: true,
    });
    expect(typeof states[0].positionTs).toBe('number');
    // Erste Aussendung trägt die Queue (eigenes Dirty-Flag des P2P-Wegs)...
    expect(states[0].queue).toEqual(['track-42', 'track-43']);
    expect(states[0].queueIndex).toBe(0);

    // ...unveränderte Queue bleibt beim nächsten Tick aus.
    await jest.advanceTimersByTimeAsync(500);
    const statesAfter = initiatorChannel('livesync-state').sent.map(
      (raw: string) => JSON.parse(raw),
    );
    expect(statesAfter[statesAfter.length - 1].queue).toBeUndefined();
  });

  it('schätzt den Uhren-Offset zum Owner per clock_ping', async () => {
    service.registerPlayerControls(mockControls);
    mockPlayerState.playbackState = 'paused';
    await service.connect();
    openSocket();
    welcomeWith(PEER_ID, [PEER_ID]);
    await completeHandshake(PEER_ID);

    await jest.advanceTimersByTimeAsync(10_000);
    const pings = initiatorChannel('livesync-command').sent.map((raw: string) =>
      JSON.parse(raw),
    );
    expect(pings).toContainEqual(expect.objectContaining({ type: 'clock_ping' }));

    // Die passende clock_pong wird verarbeitet (falsche t0 blieben folgenlos).
    const t0 = pings.find((p: { type: string }) => p.type === 'clock_ping').t0;
    expect(() =>
      initiatorChannel('livesync-command').onmessage!({
        data: JSON.stringify({ type: 'clock_pong', t0, t1: Date.now() + 40 }),
      }),
    ).not.toThrow();
  });

  it('führt P2P-Kommandos wie command_forward aus (Owner)', async () => {
    service.registerPlayerControls(mockControls);
    mockPlayerState.playbackState = 'playing';
    await service.connect();
    openSocket();
    welcomeWith('device-uuid-1', [PEER_ID]);
    await completeHandshake(PEER_ID);

    expect(mockControls.skipToNext).not.toHaveBeenCalled();
    initiatorChannel('livesync-command').onmessage!({
      data: JSON.stringify({ type: 'command', action: 'next' }),
    });
    expect(mockControls.skipToNext).toHaveBeenCalledTimes(1);
  });

  it('sendet play_tracks bevorzugt über den Mesh (v2.5)', async () => {
    service.registerPlayerControls(mockControls);
    mockPlayerState.playbackState = 'paused';
    await service.connect();
    openSocket();
    welcomeWith(PEER_ID, [PEER_ID]);
    await completeHandshake(PEER_ID);

    service.sendPlayTracks(['track-1', 'track-2'], 1);

    expect(sentOf('command')).toHaveLength(0); // nicht übers Relay
    const sent = initiatorChannel('livesync-command').sent.map((raw: string) =>
      JSON.parse(raw),
    );
    expect(sent).toContainEqual({
      type: 'command',
      action: 'play_tracks',
      queue: ['track-1', 'track-2'],
      queueIndex: 1,
    });
  });

  it('führt P2P play_tracks als Owner aus — Fernstart mit Queue (v2.5)', async () => {
    service.registerPlayerControls(mockControls);
    mockApi = {
      getSong: async ({ id }: { id: string }) => ({ status: 'ok', song: { id } }),
    };
    mockPlayerState.playbackState = 'paused';
    await service.connect();
    openSocket();
    welcomeWith('device-uuid-1', [PEER_ID]);
    await completeHandshake(PEER_ID);

    initiatorChannel('livesync-command').onmessage!({
      data: JSON.stringify({
        type: 'command',
        action: 'play_tracks',
        queue: ['track-a', 'track-b'],
        queueIndex: 1,
      }),
    });
    await flushMicrotasks();

    expect(mockControls.restoreServerQueue).toHaveBeenCalledTimes(1);
    const [children, index, position] = (mockControls.restoreServerQueue as any).mock.calls[0] as [
      { id: string }[],
      number,
      number,
    ];
    expect(children.map((c) => c.id)).toEqual(['track-a', 'track-b']);
    expect(index).toBe(1);
    expect(position).toBe(0);
    expect(mockControls.togglePlayPause).toHaveBeenCalledTimes(1);
  });

  it('ignoriert P2P-Kommandos als Betrachter (nur der Owner führt aus)', async () => {
    service.registerPlayerControls(mockControls);
    mockPlayerState.playbackState = 'paused';
    await service.connect();
    openSocket();
    welcomeWith(PEER_ID, [PEER_ID]);
    await completeHandshake(PEER_ID);

    initiatorChannel('livesync-command').onmessage!({
      data: JSON.stringify({ type: 'command', action: 'next' }),
    });
    expect(mockControls.skipToNext).not.toHaveBeenCalled();
  });

  it('schließt den Mesh beim Abschalten von Live-Sync', async () => {
    service.registerPlayerControls(mockControls);
    mockPlayerState.playbackState = 'paused';
    await service.connect();
    openSocket();
    welcomeWith(PEER_ID, [PEER_ID]);
    await completeHandshake(PEER_ID);

    const pc = fakeWebRtc().FakeRTCPeerConnection.instances.find(
      (candidate: { createdChannels: unknown[] }) => candidate.createdChannels.length > 0,
    );
    if (!pc) throw new Error('no initiator peer connection');
    expect(pc.closed).toBe(false);

    service.toggleLiveSync(false);
    expect(pc.closed).toBe(true);
    for (const channel of pc.createdChannels) {
      expect(channel.readyState).toBe('closed');
    }
  });
});

describe('liveSyncService: play_tracks-Fernstart (v2.5)', () => {
  function ownerGroup() {
    mockLiveSyncState.group = {
      sessionId: 'default',
      activeDeviceId: 'mac-1',
      epoch: 3,
      trackId: null,
      positionMs: 0,
      positionServerTs: Date.now(),
      isPlaying: false,
      volume: null,
      queue: null,
      queueIndex: null,
      devices: [{ deviceId: 'mac-1', deviceName: 'MacBook', lastSeen: Date.now() }],
    };
  }

  it('parseMeshMessage validiert play_tracks (Schema, Clamp, Ablehnung)', () => {
    const { parseMeshMessage } = require('../liveSyncValidate');
    expect(
      parseMeshMessage({ type: 'command', action: 'play_tracks', queue: ['a', 'b'], queueIndex: 1 }),
    ).toEqual({ type: 'command', action: 'play_tracks', queue: ['a', 'b'], queueIndex: 1 });
    // queueIndex außerhalb -> 0
    expect(
      parseMeshMessage({ type: 'command', action: 'play_tracks', queue: ['a'], queueIndex: 9 }),
    ).toEqual({ type: 'command', action: 'play_tracks', queue: ['a'], queueIndex: 0 });
    expect(
      parseMeshMessage({ type: 'command', action: 'play_tracks', queue: [], queueIndex: 0 }),
    ).toBeNull();
    expect(
      parseMeshMessage({ type: 'command', action: 'play_tracks', queue: ['ok', 5], queueIndex: 0 }),
    ).toBeNull();
    expect(parseMeshMessage({ type: 'command', action: 'play_tracks' })).toBeNull();
  });

  /** fireAndForget-Ketten (fetch -> restoreServerQueue -> toggle) durchspülen. */
  async function flushAsync(times = 12) {
    for (let i = 0; i < times; i++) await Promise.resolve();
  }

  it('shouldRemotePlayToOwner nur wenn verbunden und ein anderes Gerät Owner ist', async () => {
    await service.connect();
    openSocket(); // connect() setzt connected selbst

    expect(service.shouldRemotePlayToOwner()).toBe(false); // kein Owner

    ownerGroup();
    expect(service.shouldRemotePlayToOwner()).toBe(true);

    mockLiveSyncState.connected = false;
    expect(service.shouldRemotePlayToOwner()).toBe(false); // getrennt

    mockLiveSyncState.connected = true;
    mockLiveSyncState.isOwner = true;
    expect(service.shouldRemotePlayToOwner()).toBe(false); // selbst Owner
  });

  it('sendPlayTracks geht über das Relay mit queue+queueIndex', async () => {
    await service.connect();
    openSocket();
    ownerGroup();

    service.sendPlayTracks(['track-1', 'track-2', 'track-3'], 1);

    const msg = lastSent();
    expect(msg.type).toBe('command');
    expect(msg.action).toBe('play_tracks');
    expect(msg.queue).toEqual(['track-1', 'track-2', 'track-3']);
    expect(msg.queueIndex).toBe(1);
    expect(msg.value).toBeUndefined();
  });

  it('sendPlayTracks kappt übergroße Queue auf den getippten Titel', async () => {
    await service.connect();
    openSocket();
    ownerGroup();

    const bigQueue = Array.from({ length: 20001 }, (_, i) => `t${i}`);
    service.sendPlayTracks(bigQueue, 500);

    const msg = lastSent();
    expect(msg.queue).toEqual(['t500']);
    expect(msg.queueIndex).toBe(0);
  });

  it('maybePlayRemotelyOnOwner sendet, toastet mit Gerätenamen und verbraucht den Tap', async () => {
    await service.connect();
    openSocket();

    const sentBefore = mockWs.sent.length; // hello & co. zählen nicht mit

    // Ohne Owner: lokal spielen
    expect(service.maybePlayRemotelyOnOwner({ id: 'track-1' } as any, [{ id: 'track-1' } as any])).toBe(false);
    expect(mockWs.sent.length).toBe(sentBefore);
    expect(mockFlashSuccess).not.toHaveBeenCalled();

    // Mit Owner: Fernstart + Toast mit Owner-Namen
    ownerGroup();
    mockLiveSyncState.connected = true;
    const queue = [{ id: 'track-1' } as any, { id: 'track-2' } as any];
    expect(service.maybePlayRemotelyOnOwner(queue[1], queue)).toBe(true);

    const msg = lastSent();
    expect(msg.action).toBe('play_tracks');
    expect(msg.queue).toEqual(['track-1', 'track-2']);
    expect(msg.queueIndex).toBe(1);
    expect(mockFlashSuccess).toHaveBeenCalledWith('liveSyncSessionOwner:MacBook');
  });

  it('command_forward play_tracks lädt Songs als Owner, setzt Queue und spielt', async () => {
    service.registerPlayerControls(mockControls);
    mockApi = {
      getSong: async ({ id }: { id: string }) => ({
        status: 'ok',
        song: { id, title: `Song ${id}` },
      }),
    };
    await service.connect();
    openSocket();
    receive({
      type: 'welcome',
      group: {
        activeDeviceId: 'device-uuid-1', // wir selbst → Owner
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
    mockPlayerState.playbackState = 'paused';

    receive({
      type: 'command_forward',
      action: 'play_tracks',
      queue: ['track-a', 'track-b', 'track-c'],
      queueIndex: 2,
    });

    await flushAsync();

    expect(mockControls.restoreServerQueue).toHaveBeenCalledTimes(1);
    const [children, index, position] = (mockControls.restoreServerQueue as any).mock.calls[0] as [
      { id: string }[],
      number,
      number,
    ];
    expect(children.map((c: { id: string }) => c.id)).toEqual(['track-a', 'track-b', 'track-c']);
    expect(index).toBe(2);
    expect(position).toBe(0);
    expect(mockControls.togglePlayPause).toHaveBeenCalledTimes(1);
  });

  it('command_forward play_tracks spielt nicht weiter, wenn schon läuft', async () => {
    service.registerPlayerControls(mockControls);
    mockApi = {
      getSong: async ({ id }: { id: string }) => ({ status: 'ok', song: { id } }),
    };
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
    mockPlayerState.playbackState = 'playing';

    receive({
      type: 'command_forward',
      action: 'play_tracks',
      queue: ['track-a'],
      queueIndex: 0,
    });

    await flushAsync();

    expect(mockControls.restoreServerQueue).toHaveBeenCalledTimes(1);
    expect(mockControls.togglePlayPause).not.toHaveBeenCalled();
  });
});
