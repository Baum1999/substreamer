import Ionicons from '@react-native-vector-icons/ionicons/static';
import { useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { CachedImage } from '../CachedImage';
import { useRemoteSongMeta } from '../../hooks/useRemoteSongMeta';
import { useSongCoverArt } from '../../hooks/useSongCoverArt';
import { useTheme } from '../../hooks/useTheme';
import {
  extrapolatePositionMs,
  sendCommand,
} from '../../services/liveSyncService';
import { liveSyncSessionSheetStore } from '../../store/liveSyncSessionSheetStore';
import { liveSyncStore } from '../../store/liveSyncStore';

const MINI_PLAYER_HEIGHT = 56;

/**
 * Remote-Variante des Mini-Players: Spielt lokal nichts und ein anderes Gerät
 * die Gruppe, zeigt diese Komponente die aktive Session als Fernbedienung an
 * (Standard-Rolle jedes Nicht-Owner-Geräts, PROTOCOL.md v1.2). Tap öffnet den
 * Haupt-Player, der die Remote-Session spiegelt; der Chip-Button das
 * Session-Sheet mit allen Aktionen (übernehmen, übergeben, Queue, Volume).
 */
export function LiveSyncRemoteMini() {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const router = useRouter();

  const enabled = liveSyncStore((s) => s.enabled);
  const connected = liveSyncStore((s) => s.connected);
  const isOwner = liveSyncStore((s) => s.isOwner);
  const group = liveSyncStore((s) => s.group);

  const trackId = group?.trackId ?? null;
  const ownerDevice = group?.devices.find((d) => d.deviceId === group.activeDeviceId) ?? null;
  const remoteSongs = useRemoteSongMeta(trackId ? [trackId] : []);
  const song = trackId ? (remoteSongs[trackId] ?? null) : null;
  const coverArtId = useSongCoverArt(song);

  // Sekündliches Re-Render für die extrapolierte Progressbar.
  const [, setNowTick] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  if (!enabled || !connected || isOwner || !group?.activeDeviceId || !trackId) {
    return null;
  }

  const durationSec = song?.duration ?? 0;
  const positionSec = extrapolatePositionMs(group) / 1000;
  const progress =
    durationSec > 0 ? Math.max(0, Math.min(positionSec / durationSec, 1)) : 0;

  return (
    <View style={[styles.container, { backgroundColor: colors.card }]}>
      <View style={styles.progressTrack}>
        <View
          style={[
            styles.progressFill,
            { backgroundColor: colors.primary, opacity: 0.65, width: `${progress * 100}%` },
          ]}
        />
      </View>

      <Pressable
        onPress={() => router.push('/player')}
        style={({ pressed }) => [styles.touchable, pressed && styles.pressed]}
      >
        <CachedImage coverArtId={coverArtId} size={300} style={styles.cover} resizeMode="cover" />
        <View style={styles.info}>
          <Text style={[styles.title, { color: colors.textPrimary }]} numberOfLines={1}>
            {song ? song.title : t('liveSyncTitle')}
          </Text>
          <Text style={[styles.artist, { color: colors.textSecondary }]} numberOfLines={1}>
            {song?.artist
              ? `${song.artist} · ${ownerDevice?.deviceName ?? ''}`
              : t('liveSyncActiveDevice')}
          </Text>
        </View>
      </Pressable>

      <View style={styles.controls}>
        <Pressable
          onPress={() => sendCommand(group.isPlaying ? 'pause' : 'play')}
          hitSlop={12}
          style={({ pressed }) => [styles.playButton, pressed && styles.pressed]}
        >
          <Ionicons
            name={group.isPlaying ? 'pause' : 'play'}
            size={28}
            color={colors.textPrimary}
          />
        </Pressable>
        <Pressable
          onPress={() => liveSyncSessionSheetStore.getState().showSheet()}
          hitSlop={12}
          style={({ pressed }) => [styles.skipButton, pressed && styles.pressed]}
        >
          <Ionicons name="hardware-chip" size={22} color={colors.textPrimary} />
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    height: MINI_PLAYER_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    overflow: 'hidden',
  },
  progressTrack: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    height: 5,
    zIndex: 1,
  },
  progressFill: { height: '100%' },
  touchable: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    minWidth: 0,
  },
  cover: {
    width: 40,
    height: 40,
    borderRadius: 6,
    marginRight: 10,
  },
  info: { flex: 1, gap: 1, minWidth: 0 },
  title: { fontSize: 14, fontWeight: '500' },
  artist: { fontSize: 12 },
  controls: { flexDirection: 'row', alignItems: 'center', marginLeft: 12 },
  playButton: { padding: 4 },
  skipButton: { padding: 4, marginLeft: 8 },
  pressed: { opacity: 0.6 },
});
