/**
 * Tests für LiveSyncRemoteMini — Remote-Variante des Mini-Players: Play/Pause
 * geht als Fernbefehl an den Owner, Tap öffnet den Haupt-Player (der die
 * Remote-Session spiegelt) statt eines separaten Fensters.
 */

import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react-native';
import type { LiveSyncGroupState } from '../../../store/liveSyncStore';

const mockLiveSyncState = {
  enabled: true,
  connected: true,
  isOwner: false,
  group: {
    activeDeviceId: 'mac',
    isPlaying: true,
    trackId: 'track-1',
    positionMs: 0,
    devices: [{ deviceId: 'mac', deviceName: 'Mac - Feishin' }],
  } as unknown as LiveSyncGroupState,
};

const mockLiveSyncStore = (selector: (s: typeof mockLiveSyncState) => unknown) =>
  selector(mockLiveSyncState);
mockLiveSyncStore.getState = () => mockLiveSyncState;

jest.mock('../../../store/liveSyncStore', () => ({ liveSyncStore: mockLiveSyncStore }));

const mockSendCommand = jest.fn();
jest.mock('../../../services/liveSyncService', () => ({
  sendCommand: (...args: unknown[]) => mockSendCommand(...args),
  extrapolatePositionMs: (group: LiveSyncGroupState) => group.positionMs,
}));

const mockShowSheet = jest.fn();
jest.mock('../../../store/liveSyncSessionSheetStore', () => ({
  liveSyncSessionSheetStore: { getState: () => ({ showSheet: mockShowSheet }) },
}));

const mockPush = jest.fn();
jest.mock('expo-router', () => ({ useRouter: () => ({ push: mockPush }) }));

jest.mock('../../../hooks/useRemoteSongMeta', () => ({
  useRemoteSongMeta: () => ({
    'track-1': { id: 'track-1', title: 'Remote Song', artist: 'Remote Artist', duration: 180 },
  }),
}));

jest.mock('../../../hooks/useSongCoverArt', () => ({ useSongCoverArt: () => 'cover-1' }));

jest.mock('../../../hooks/useTheme', () => ({
  useTheme: () => ({
    colors: { card: '#1e1e1e', textPrimary: '#ffffff', textSecondary: '#888888', primary: '#ff6600' },
  }),
}));

jest.mock('../../CachedImage', () => {
  const { View } = require('react-native');
  return { CachedImage: () => <View /> };
});

const { LiveSyncRemoteMini } = require('../LiveSyncRemoteMini');

describe('LiveSyncRemoteMini', () => {
  beforeEach(() => {
    mockSendCommand.mockClear();
    mockShowSheet.mockClear();
    mockPush.mockClear();
  });

  it('zeigt Pause, solange die Remote-Session spielt, und schickt pause als Fernbefehl', () => {
    render(<LiveSyncRemoteMini />);
    fireEvent.press(screen.getByTestId('icon-pause'));
    expect(mockSendCommand).toHaveBeenCalledWith('pause');
  });

  it('öffnet beim Tap auf Titel/Cover den Haupt-Player statt des Session-Sheets', () => {
    render(<LiveSyncRemoteMini />);
    fireEvent.press(screen.getByText('Remote Song'));
    expect(mockPush).toHaveBeenCalledWith('/player');
    expect(mockShowSheet).not.toHaveBeenCalled();
  });
});
