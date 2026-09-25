/**
 * Tests für LiveSyncService (PROTOCOL.md v1.1)
 *
 * Testet: hello mit Credential, welcome/state-Anwendung, Owner-Heartbeat mit
 * Queue-Passthrough, impliziten Takeover, nahtlosen Resume-Takeover,
 * command_forward und das Stoppen nach Duplikat-Kick.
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
  connected: false,
  isOwner: false,
  group: null as LiveSyncGroupState | null,
  setEnabled: jest.fn((v: boolean) => {
    mockLiveSyncState.enabled = v;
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
  reset: jest.fn(() => {}),
};
const mockControls = {
  togglePlayPause: jest.fn(() => Promise.resolve()),
  skipToNext: jest.fn(() => Promise.resolve()),
  skipToPrevious: jest.fn(() => Promise.resolve()),
  seekTo: jest.fn(() => Promise.resolve()),
  restoreServerQueue: jest.fn(() => Promise.resolve(true)),
};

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
  getApi: jest.fn(() => null),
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
});
