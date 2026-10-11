/**
 * Tests für LiveSyncRemotePlayer — Spiegel der aktiven Remote-Session im
 * Haupt-Play/Pause-Screen: Guard (nur wenn ein anderes Gerät Owner ist),
 * Track-Infos inkl. Owner-Gerät, Play/Pause/Prev/Next als Fernbefehle und
 * Seek an die PlayerProgressBar weitergereicht als command (ms).
 */

import React from 'react';
import { fireEvent, render, renderHook } from '@testing-library/react-native';
import type { LiveSyncGroupState } from '../../store/liveSyncStore';

// --- Mocks an den Modulgrenzen (hoeisted) ---

const mockLiveSyncState = {
  enabled: true,
  connected: true,
  isOwner: false,
  sessionId: 'default',
  group: null as LiveSyncGroupState | null,
};

const mockLiveSyncStore = (selector: (s: typeof mockLiveSyncState) => unknown) =>
  selector(mockLiveSyncState);
mockLiveSyncStore.getState = () => mockLiveSyncState;

// 'default' = reservierte Relay-Session-ID (PROTOCOL.md v1.3, DEFAULT_SESSION_ID).
jest.mock('../../store/liveSyncStore', () => ({
  liveSyncStore: mockLiveSyncStore,
  DEFAULT_SESSION_ID: 'default',
}));

const mockSendCommand = jest.fn();

jest.mock('../../services/liveSyncService', () => ({
  sendCommand: (...args: unknown[]) => mockSendCommand(...args),
  // deterministisch: Position = Broadcast + 1s Extrapolation
  extrapolatePositionMs: (group: LiveSyncGroupState) => group.positionMs + 1000,
}));

/** Von useRemoteSongMeta gelieferte Metadaten; leer = "lädt noch". */
let mockRemoteSongs: Record<string, object | null> = {
  'track-1': {
    id: 'track-1',
    title: 'Remote Song',
    artist: 'Remote Artist',
    duration: 180,
  },
};

jest.mock('../../hooks/useRemoteSongMeta', () => ({
  useRemoteSongMeta: (trackIds: string[]) => mockRemoteSongs,
}));

jest.mock('../../hooks/useSongCoverArt', () => ({
  useSongCoverArt: () => 'cover-1',
}));

jest.mock('../../hooks/useTheme', () => ({
  useTheme: () => ({
    theme: 'dark',
    colors: {
      background: '#000000',
      card: '#1e1e1e',
      textPrimary: '#ffffff',
      textSecondary: '#888888',
      primary: '#ff6600',
      border: '#333333',
    },
  }),
}));

jest.mock('../CachedImage', () => {
  const { View } = require('react-native');
  return { CachedImage: (props: { coverArtId?: string }) => <View testID={`cover-${props.coverArtId}`} /> };
});

jest.mock('../MarqueeText', () => {
  const { Text } = require('react-native');
  return { MarqueeText: ({ children }: { children: React.ReactNode }) => <Text>{children}</Text> };
});

jest.mock('../PlayerProgressBar', () => {
  const { Text } = require('react-native');
  return {
    PlayerProgressBar: (props: { position: number; duration: number; onSeek: (sec: number) => void }) => (
      <Text
        testID="progress-bar"
        onPress={() => props.onSeek(42)}
      >
        {`${Math.round(props.position)}s/${props.duration}`}
      </Text>
    ),
  };
});

jest.mock('../RoutePicker', () => {
  const { Text } = require('react-native');
  return {
    CastButton: (props: { remoteDeviceName?: string }) => (
      <Text testID="cast-button">{`cast:${props.remoteDeviceName ?? 'local'}`}</Text>
    ),
  };
});

// Muss nach den Mocks importiert werden
const { LiveSyncRemotePlayer, useRemoteMirrorPrimary } = require('../livesync/LiveSyncRemotePlayer');

function makeGroup(overrides: Partial<LiveSyncGroupState> = {}): LiveSyncGroupState {
  return {
    sessionId: 'default',
    activeDeviceId: 'device-other',
    epoch: 1,
    trackId: 'track-1',
    positionMs: 30_000,
    positionServerTs: 0,
    isPlaying: true,
    volume: 0.8,
    queue: ['track-1'],
    queueIndex: 0,
    devices: [
      { deviceId: 'device-other', deviceName: 'Wohnzimmer', lastSeen: 0 },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  mockSendCommand.mockClear();
  mockLiveSyncState.enabled = true;
  mockLiveSyncState.connected = true;
  mockLiveSyncState.isOwner = false;
  mockLiveSyncState.sessionId = 'default';
  mockLiveSyncState.group = makeGroup();
  mockRemoteSongs = {
    'track-1': {
      id: 'track-1',
      title: 'Remote Song',
      artist: 'Remote Artist',
      duration: 180,
    },
  };
});

describe('LiveSyncRemotePlayer', () => {
  it('renders mirrored track info with the owning device', () => {
    const { getByText, getByTestId } = render(<LiveSyncRemotePlayer />);

    expect(getByText('Remote Song')).toBeTruthy();
    expect(getByText('Remote Artist')).toBeTruthy();
    expect(getByText('Playing on Wohnzimmer')).toBeTruthy();
    // Session-Zugang über den CastButton (öffnet das Route-Picker-Sheet).
    expect(getByTestId('cast-button')).toBeTruthy();
  });

  it('labels the route with the owning device instead of this phone', () => {
    const { getByTestId } = render(<LiveSyncRemotePlayer />);
    expect(getByTestId('cast-button').props.children).toBe('cast:Wohnzimmer');
  });

  it('renders nothing without an active remote session', () => {
    mockLiveSyncState.group = null;
    const { toJSON } = render(<LiveSyncRemotePlayer />);
    expect(toJSON()).toBeNull();
  });

  it('renders nothing while this device is the owner', () => {
    mockLiveSyncState.isOwner = true;
    const { toJSON } = render(<LiveSyncRemotePlayer />);
    expect(toJSON()).toBeNull();
  });

  it('sends pause while the remote session is playing and play while paused', () => {
    const playing = render(<LiveSyncRemotePlayer />);
    fireEvent.press(playing.getByText('pause'));
    expect(mockSendCommand).toHaveBeenCalledWith('pause');

    mockLiveSyncState.group = makeGroup({ isPlaying: false });
    const paused = render(<LiveSyncRemotePlayer />);
    fireEvent.press(paused.getByText('play'));
    expect(mockSendCommand).toHaveBeenCalledWith('play');
  });

  it('sends previous and next as remote commands', () => {
    const { getByText } = render(<LiveSyncRemotePlayer />);

    fireEvent.press(getByText('play-back'));
    expect(mockSendCommand).toHaveBeenCalledWith('previous');

    fireEvent.press(getByText('play-forward'));
    expect(mockSendCommand).toHaveBeenCalledWith('next');
  });

  it('forwards seeks from the progress bar as milliseconds', () => {
    const { getByTestId } = render(<LiveSyncRemotePlayer />);

    fireEvent.press(getByTestId('progress-bar'));
    expect(mockSendCommand).toHaveBeenCalledWith('seek', 42_000);
  });

  it('shows extrapolated position clamped to the track duration', () => {
    // positionMs 200s + 1s Extrapolation > duration 180s → clamp auf 180
    mockLiveSyncState.group = makeGroup({ positionMs: 200_000 });
    const { getByTestId } = render(<LiveSyncRemotePlayer />);
    expect(getByTestId('progress-bar').props.children).toBe('180s/180');
  });

  it('shows the Live Sync title while metadata is still loading', () => {
    mockRemoteSongs = {};
    const { getByText, queryByTestId } = render(<LiveSyncRemotePlayer />);

    expect(getByText('Live Sync')).toBeTruthy();
    expect(queryByTestId('progress-bar')).toBeNull();
  });
});

describe('useRemoteMirrorPrimary', () => {
  it('is true when another device actively plays the default session', () => {
    const { result } = renderHook(() => useRemoteMirrorPrimary());
    expect(result.current).toBe(true);
  });

  it('is false when the remote session is paused', () => {
    mockLiveSyncState.group = makeGroup({ isPlaying: false });
    const { result } = renderHook(() => useRemoteMirrorPrimary());
    expect(result.current).toBe(false);
  });

  it('is false when this device deliberately started its own session', () => {
    mockLiveSyncState.sessionId = 'session-eigen';
    const { result } = renderHook(() => useRemoteMirrorPrimary());
    expect(result.current).toBe(false);
  });

  it('is false while this device is the owner', () => {
    mockLiveSyncState.isOwner = true;
    const { result } = renderHook(() => useRemoteMirrorPrimary());
    expect(result.current).toBe(false);
  });

  it('is false when Live Sync is disabled or disconnected', () => {
    mockLiveSyncState.enabled = false;
    expect(renderHook(() => useRemoteMirrorPrimary()).result.current).toBe(false);

    mockLiveSyncState.enabled = true;
    mockLiveSyncState.connected = false;
    expect(renderHook(() => useRemoteMirrorPrimary()).result.current).toBe(false);
  });
});
