/**
 * Tests für PlayerPhoneMini — Live-Sync-Weiche: Spielt ein anderes Gerät die
 * abonnierte Default-Session aktiv (useRemoteMirrorPrimary), zeigt der
 * Mini-Player die Remote-Session statt des lokalen (pausierten) Tracks, damit
 * Play/Pause als Fernbefehl rausgeht statt lokal abzuspielen (impliziter
 * Takeover).
 */

import React from 'react';
import { render, screen } from '@testing-library/react-native';

let mockRemoteMirrorPrimary = false;

jest.mock('@/components/livesync/LiveSyncRemotePlayer', () => ({
  useRemoteMirrorPrimary: () => mockRemoteMirrorPrimary,
}));

jest.mock('@/components/livesync/LiveSyncRemoteMini', () => {
  const { View } = require('react-native');
  return { LiveSyncRemoteMini: () => <View testID="remote-mini" /> };
});

jest.mock('@/components/MarqueeText', () => {
  const { Text } = require('react-native');
  return { MarqueeText: ({ children }: { children: React.ReactNode }) => <Text>{children}</Text> };
});

jest.mock('@/components/CachedImage', () => {
  const { View } = require('react-native');
  return { CachedImage: () => <View /> };
});

jest.mock('@/hooks/useSongCoverArt', () => ({ useSongCoverArt: () => 'cover-1' }));

jest.mock('@/hooks/useImagePalette', () => ({
  useImagePalette: () => ({ primary: null, gradientOpacity: { value: 0 } }),
}));

jest.mock('@/hooks/useTheme', () => ({
  useTheme: () => ({
    colors: {
      background: '#000000',
      card: '#1e1e1e',
      textPrimary: '#ffffff',
      textSecondary: '#888888',
      primary: '#ff6600',
      red: '#ff0000',
    },
  }),
}));

jest.mock('react-native-reanimated', () => {
  const { View } = require('react-native');
  return {
    __esModule: true,
    default: { View },
    useAnimatedStyle: (fn: () => object) => fn(),
  };
});

jest.mock('expo-linear-gradient', () => {
  const { View } = require('react-native');
  return { LinearGradient: View };
});

jest.mock('@/components/WaveformLogo', () => {
  const { View } = require('react-native');
  return { __esModule: true, default: () => <View /> };
});

jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn() }) }));

jest.mock('@/services/playerService', () => ({
  skipToNext: jest.fn(),
  togglePlayPause: jest.fn(),
}));

import { PlayerPhoneMini } from '../PlayerPhoneMini';
import { playerStore } from '@/store/playerStore';

const localTrack = { id: 'track-1', title: 'Local Song', artist: 'Local Artist' };

describe('PlayerPhoneMini: Live-Sync-Weiche', () => {
  beforeEach(() => {
    mockRemoteMirrorPrimary = false;
    playerStore.setState({
      currentTrack: localTrack as never,
      playbackState: 'paused' as never,
      queue: [localTrack] as never,
      currentTrackIndex: 0,
    });
  });

  it('zeigt den lokalen Track, solange kein anderes Gerät aktiv spielt', () => {
    render(<PlayerPhoneMini />);
    expect(screen.getByText('Local Song')).toBeTruthy();
    expect(screen.queryByTestId('remote-mini')).toBeNull();
  });

  it('zeigt die Remote-Session statt des lokalen Tracks, wenn ein anderes Gerät die Default-Session spielt', () => {
    mockRemoteMirrorPrimary = true;
    render(<PlayerPhoneMini />);
    expect(screen.getByTestId('remote-mini')).toBeTruthy();
    expect(screen.queryByText('Local Song')).toBeNull();
  });
});
