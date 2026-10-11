/**
 * Tests für liveSyncBootstrap — App-Lifecycle: Im Hintergrund trennt Live Sync
 * nur, wenn dieses Gerät nicht Owner ist. Als Owner läuft die Wiedergabe im
 * nativen Playback-Service weiter; ohne Heartbeats würde das Relay die Session
 * nach HEARTBEAT_TIMEOUT_MS + TAKEOVER_GRACE_MS als stale beenden und sie bei
 * allen anderen Geräten verschwinden lassen.
 */

let mockAppStateHandler: ((state: string) => void) | null = null;

jest.mock('react-native', () => ({
  AppState: {
    addEventListener: (_event: string, handler: (state: string) => void) => {
      mockAppStateHandler = handler;
      return { remove: jest.fn() };
    },
  },
}));

const mockConnect = jest.fn();
const mockDisconnect = jest.fn();

jest.mock('../liveSyncService', () => ({
  connect: () => mockConnect(),
  disconnect: () => mockDisconnect(),
  initLiveSyncService: jest.fn(),
  cleanupLiveSyncService: jest.fn(),
}));

const mockLiveSyncState = { enabled: true, isOwner: false };

jest.mock('../../store/liveSyncStore', () => ({
  liveSyncStore: { getState: () => mockLiveSyncState },
}));

require('../liveSyncBootstrap');

describe('liveSyncBootstrap: App geht in den Hintergrund', () => {
  beforeEach(() => {
    mockConnect.mockClear();
    mockDisconnect.mockClear();
    mockLiveSyncState.enabled = true;
    mockLiveSyncState.isOwner = false;
  });

  it('trennt, solange dieses Gerät nicht Owner ist', () => {
    mockAppStateHandler!('background');
    expect(mockDisconnect).toHaveBeenCalledTimes(1);
  });

  it('bleibt verbunden, solange dieses Gerät Owner ist', () => {
    mockLiveSyncState.isOwner = true;
    mockAppStateHandler!('background');
    expect(mockDisconnect).not.toHaveBeenCalled();
  });
});
