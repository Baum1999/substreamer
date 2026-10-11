import Ionicons from '@react-native-vector-icons/ionicons/static';
import { memo, useCallback, useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { CachedImage } from '../CachedImage';
import { MarqueeText } from '../MarqueeText';
import { PlayerProgressBar } from '../PlayerProgressBar';
import { CastButton } from '../RoutePicker';
import { useRemoteSongMeta } from '../../hooks/useRemoteSongMeta';
import { useSongCoverArt } from '../../hooks/useSongCoverArt';
import { useTheme } from '../../hooks/useTheme';
import {
  extrapolatePositionMs,
  sendCommand,
} from '../../services/liveSyncService';
import { liveSyncStore, DEFAULT_SESSION_ID } from '../../store/liveSyncStore';

const HERO_PADDING = 32;
const HERO_COVER_SIZE = 600;

/**
 * Spiegelt die aktive Session eines anderen Geräts im Haupt-Play/Pause-Screen:
 * Wenn lokal nichts spielt, ein anderes Gerät aber Owner der abonnierten
 * Session ist (Live Sync an, verbunden), zeigt der Player dessen Track, Cover
 * und extrapolierte Position und steuert ihn fern — derselbe Zustand, den der
 * Mini-Player als LiveSyncRemoteMini und das Session-Sheet als Fernbedienung
 * zeigen. Spielt die Session aktiv und hat dieses Gerät keine eigene Session
 * aufgemacht, verdrängt der Spiegel auch den lokalen Player-State
 * (useRemoteMirrorPrimary); sonst greift er nur im leeren Player.
 * Transport/Seek gehen als command an den Owner (PROTOCOL.md), Takeover,
 * Handoff und Queue weiter über das Session-Sheet im Route-Picker (CastButton).
 */

/**
 * Wahr, wenn dieser Screen die Remote-Session statt des lokalen EmptyState
 * spiegeln soll: Live Sync aktiv + verbunden + ein anderes Gerät Owner.
 */
export function useRemoteMirrorActive(): boolean {
  const enabled = liveSyncStore((s) => s.enabled);
  const connected = liveSyncStore((s) => s.connected);
  const isOwner = liveSyncStore((s) => s.isOwner);
  const activeDeviceId = liveSyncStore((s) => s.group?.activeDeviceId ?? null);

  return enabled && connected && !isOwner && activeDeviceId !== null;
}

/**
 * Wahr, wenn die Remote-Session die PRIMÄRE Now-Playing-Quelle ist und den
 * lokalen Player-State verdrängt: Ein anderes Gerät spielt die abonnierte
 * Session aktiv, und dieses Gerät hat nie bewusst eine eigene Session
 * aufgemacht (sessionId 'default' = noch nichts gemacht; createSession bzw.
 * session_switch setzen eine eigene). Ohne eigene Session ist das lokale
 * Playback ohnehin Teil der Default-Session (impliziter Takeover).
 */
export function useRemoteMirrorPrimary(): boolean {
  const enabled = liveSyncStore((s) => s.enabled);
  const connected = liveSyncStore((s) => s.connected);
  const isOwner = liveSyncStore((s) => s.isOwner);
  const isPlaying = liveSyncStore((s) => s.group?.isPlaying ?? false);
  const sessionId = liveSyncStore((s) => s.sessionId);

  return (
    enabled &&
    connected &&
    !isOwner &&
    isPlaying &&
    sessionId === DEFAULT_SESSION_ID
  );
}

export const LiveSyncRemotePlayer = memo(function LiveSyncRemotePlayer() {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const { width: windowWidth } = useWindowDimensions();

  const remoteMirrorActive = useRemoteMirrorActive();
  const remoteMirrorPrimary = useRemoteMirrorPrimary();
  const group = liveSyncStore((s) => s.group);

  const trackId = group?.trackId ?? null;
  const remoteSongs = useRemoteSongMeta(trackId ? [trackId] : []);
  const song = trackId ? (remoteSongs[trackId] ?? null) : null;
  const coverArtId = useSongCoverArt(song);

  const ownerDevice =
    group?.devices.find((d) => d.deviceId === group.activeDeviceId) ?? null;

  // Sekündliches Re-Render für die extrapolierte Position (PROTOCOL.md: nie
  // das zuletzt broadcastete positionMs direkt anzeigen).
  const [, setNowTick] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const handleSeek = useCallback((seconds: number) => {
    sendCommand('seek', Math.round(seconds * 1000));
  }, []);

  const handleToggle = useCallback(() => {
    const playing = liveSyncStore.getState().group?.isPlaying;
    sendCommand(playing ? 'pause' : 'play');
  }, []);

  if (!(remoteMirrorActive || remoteMirrorPrimary) || !group || !trackId) {
    return null;
  }

  const durationSec = song?.duration ?? 0;
  const positionSec = Math.min(extrapolatePositionMs(group) / 1000, durationSec || Infinity);

  const heroSize = Math.round(
    Math.min(windowWidth - 2 * HERO_PADDING, 464 - 2 * HERO_PADDING),
  );

  return (
    <View style={styles.container}>
      <CachedImage
        coverArtId={coverArtId}
        size={HERO_COVER_SIZE}
        style={[styles.hero, { width: heroSize, height: heroSize }]}
        resizeMode="cover"
      />

      <View style={styles.info}>
        <MarqueeText style={[styles.title, { color: colors.textPrimary }]}>
          {song ? song.title : t('liveSyncTitle')}
        </MarqueeText>
        <Text
          style={[styles.artist, { color: colors.textSecondary }]}
          numberOfLines={1}
        >
          {song?.artist ?? t('unknownArtist')}
        </Text>
        <Text
          style={[styles.owner, { color: colors.textSecondary }]}
          numberOfLines={1}
        >
          {t('liveSyncSessionOwner', {
            device: ownerDevice ? ownerDevice.deviceName : t('liveSyncThisDevice'),
          })}
        </Text>
      </View>

      {durationSec > 0 && (
        <View style={styles.progressSection}>
          <PlayerProgressBar
            position={positionSec}
            duration={durationSec}
            bufferedPosition={positionSec}
            colors={colors}
            onSeek={handleSeek}
          />
        </View>
      )}

      <View style={styles.controls}>
        <Pressable
          onPress={() => sendCommand('previous')}
          hitSlop={12}
          style={({ pressed }) => [styles.skipButton, pressed && styles.pressed]}
        >
          <Ionicons name="play-back" size={34} color={colors.textPrimary} />
        </Pressable>

        <Pressable
          onPress={handleToggle}
          style={({ pressed }) => [
            styles.playPauseButton,
            { backgroundColor: colors.textPrimary },
            pressed && styles.pressed,
          ]}
        >
          <Ionicons
            name={group.isPlaying ? 'pause' : 'play'}
            size={38}
            color={colors.background}
            style={!group.isPlaying ? styles.playIcon : undefined}
          />
        </Pressable>

        <Pressable
          onPress={() => sendCommand('next')}
          hitSlop={12}
          style={({ pressed }) => [styles.skipButton, pressed && styles.pressed]}
        >
          <Ionicons name="play-forward" size={34} color={colors.textPrimary} />
        </Pressable>
      </View>

      <CastButton remoteDeviceName={ownerDevice?.deviceName} />
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: HERO_PADDING,
    gap: 18,
  },
  hero: {
    borderRadius: 8,
  },
  info: { alignItems: 'center', gap: 2 },
  title: { fontSize: 22, fontWeight: '600' },
  artist: { fontSize: 16 },
  owner: { fontSize: 13, marginTop: 4 },
  progressSection: { alignSelf: 'stretch' },
  controls: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 36,
  },
  skipButton: { padding: 8 },
  playPauseButton: {
    width: 72,
    height: 72,
    borderRadius: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  playIcon: { marginLeft: 4 },
  pressed: { opacity: 0.6 },
});
