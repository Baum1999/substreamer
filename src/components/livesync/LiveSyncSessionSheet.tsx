import Ionicons from '@react-native-vector-icons/ionicons/static';
import Slider from '@react-native-community/slider';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { BottomSheet } from '../BottomSheet';
import { CachedImage } from '../CachedImage';
import { useRemoteSongMeta } from '../../hooks/useRemoteSongMeta';
import { useSongCoverArt } from '../../hooks/useSongCoverArt';
import { useTheme } from '../../hooks/useTheme';
import {
  extrapolatePositionMs,
  requestHandoff,
  requestTakeover,
  sendCommand,
} from '../../services/liveSyncService';
import { deviceIdentityStore } from '../../store/deviceIdentityStore';
import { liveSyncSessionSheetStore } from '../../store/liveSyncSessionSheetStore';
import { liveSyncStore } from '../../store/liveSyncStore';
import { formatTrackDuration } from '../../utils/formatters';

/**
 * Live-Sync-Session-Sheet (PROTOCOL.md v1.2): Zeigt die aktive Play-Session
 * eines anderen Geräts und steuert sie fern (play/pause/seek/volume/queue).
 * Jedes Gerät kann die Session übernehmen oder an ein anderes Gerät übergeben —
 * auch ohne selbst Owner oder Anfrager zu sein (handoff).
 */
export function LiveSyncSessionSheet() {
  const { t } = useTranslation();
  const { colors } = useTheme();

  const sheetVisible = liveSyncSessionSheetStore((s) => s.sheetVisible);
  const hideSheet = liveSyncSessionSheetStore((s) => s.hideSheet);
  const connected = liveSyncStore((s) => s.connected);
  const isOwner = liveSyncStore((s) => s.isOwner);
  const group = liveSyncStore((s) => s.group);
  const selfDeviceId = deviceIdentityStore((s) => s.deviceId);

  const hasSession = !!group?.activeDeviceId;
  const isViewer = !isOwner && hasSession;

  // Sekündliches Re-Render für die extrapolierte Position (PROTOCOL.md: nie
  // das zuletzt broadcastete positionMs direkt anzeigen).
  const [, setNowTick] = useState(Date.now());
  useEffect(() => {
    if (!sheetVisible || !isViewer) return;
    const timer = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [sheetVisible, isViewer]);

  const positionMs = group ? extrapolatePositionMs(group) : 0;
  // Locales Seek-Offset während des Ziehens; null = Slider folgt der Session.
  const [seekSec, setSeekSec] = useState<number | null>(null);
  const [volumeDrag, setVolumeDrag] = useState<number | null>(null);

  const queueIds = useMemo(
    () => group?.queue ?? (group?.trackId ? [group.trackId] : []),
    [group?.queue, group?.trackId],
  );
  const remoteSongs = useRemoteSongMeta(queueIds);

  const currentSong = group?.trackId ? (remoteSongs[group.trackId] ?? null) : null;
  const durationSec = currentSong?.duration ?? 0;
  const displayPositionSec = Math.min(positionMs / 1000, durationSec || Infinity);
  const coverArtId = useSongCoverArt(currentSong);

  const ownerDevice = group?.devices.find((d) => d.deviceId === group.activeDeviceId) ?? null;

  const handleClose = useCallback(() => {
    hideSheet();
  }, [hideSheet]);

  const handleSeekComplete = useCallback((value: number) => {
    sendCommand('seek', Math.round(value * 1000));
    setSeekSec(null);
  }, []);

  const handleVolumeComplete = useCallback((value: number) => {
    sendCommand('volume', value);
    setVolumeDrag(null);
  }, []);

  const handleTakeover = useCallback(() => {
    requestTakeover({ resume: true });
  }, []);

  const handleHandoff = useCallback((deviceId: string) => {
    requestHandoff(deviceId, { resume: true });
  }, []);

  if (!sheetVisible) return null;

  return (
    <BottomSheet visible={sheetVisible} onClose={handleClose} maxHeight="85%">
      <View style={styles.container}>
        <Text style={[styles.sheetTitle, { color: colors.textPrimary }]}>{t('liveSyncTitle')}</Text>

        {/* Verbindungsstatus */}
        <View style={styles.statusRow}>
          <View style={[styles.statusDot, { backgroundColor: connected ? '#22c55e' : '#ef4444' }]} />
          <Text style={[styles.statusText, { color: colors.textSecondary }]}>
            {connected ? t('liveSyncConnected') : t('liveSyncDisconnected')}
          </Text>
        </View>

        {!hasSession && (
          <Text style={[styles.emptyText, { color: colors.textSecondary }]}>
            {t('liveSyncNoActiveDevice')}
          </Text>
        )}

        {/* Aktive Session eines anderen Geräts: fernsteuern */}
        {isViewer && currentSong && (
          <View style={[styles.sessionCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <View style={styles.nowPlayingRow}>
              <CachedImage coverArtId={coverArtId} size={300} style={styles.cover} resizeMode="cover" />
              <View style={styles.nowPlayingInfo}>
                <Text style={[styles.trackTitle, { color: colors.textPrimary }]} numberOfLines={1}>
                  {currentSong.title}
                </Text>
                <Text style={[styles.trackArtist, { color: colors.textSecondary }]} numberOfLines={1}>
                  {currentSong.artist ?? t('unknownArtist')}
                </Text>
                <Text style={[styles.deviceText, { color: colors.textSecondary }]} numberOfLines={1}>
                  {t('liveSyncActiveDevice')}:{' '}
                  {ownerDevice ? ownerDevice.deviceName : t('liveSyncThisDevice')}
                </Text>
              </View>
            </View>

            {/* Position + Seek */}
            {durationSec > 0 && (
              <View style={styles.sliderSection}>
                <Slider
                  minimumValue={0}
                  maximumValue={durationSec}
                  value={seekSec ?? displayPositionSec}
                  onValueChange={setSeekSec}
                  onSlidingComplete={handleSeekComplete}
                  minimumTrackTintColor={colors.primary}
                  maximumTrackTintColor={colors.border}
                  thumbTintColor={colors.primary}
                />
                <View style={styles.sliderTimes}>
                  <Text style={[styles.timeText, { color: colors.textSecondary }]}>
                    {formatTrackDuration(seekSec ?? displayPositionSec)}
                  </Text>
                  <Text style={[styles.timeText, { color: colors.textSecondary }]}>
                    {formatTrackDuration(durationSec)}
                  </Text>
                </View>
              </View>
            )}

            {/* Transport */}
            <View style={styles.transportRow}>
              <Pressable
                onPress={() => sendCommand('previous')}
                style={({ pressed }) => [styles.transportButton, pressed && styles.pressed]}
              >
                <Ionicons name="play-back" size={26} color={colors.textPrimary} />
              </Pressable>
              <Pressable
                onPress={() => sendCommand(group?.isPlaying ? 'pause' : 'play')}
                style={({ pressed }) => [styles.transportButton, pressed && styles.pressed]}
              >
                <Ionicons
                  name={group?.isPlaying ? 'pause' : 'play'}
                  size={32}
                  color={colors.textPrimary}
                />
              </Pressable>
              <Pressable
                onPress={() => sendCommand('next')}
                style={({ pressed }) => [styles.transportButton, pressed && styles.pressed]}
              >
                <Ionicons name="play-forward" size={26} color={colors.textPrimary} />
              </Pressable>
            </View>

            {/* Lautstärke des Owners fernsteuern */}
            <View style={styles.sliderSection}>
              <Text style={[styles.sectionLabel, { color: colors.textPrimary }]}>
                {t('liveSyncVolume')}
              </Text>
              <Slider
                minimumValue={0}
                maximumValue={1}
                value={volumeDrag ?? group?.volume ?? 0}
                onValueChange={setVolumeDrag}
                onSlidingComplete={handleVolumeComplete}
                minimumTrackTintColor={colors.primary}
                maximumTrackTintColor={colors.border}
                thumbTintColor={colors.primary}
              />
            </View>

            <Pressable
              onPress={handleTakeover}
              style={({ pressed }) => [
                styles.actionButton,
                { borderColor: colors.primary, borderWidth: StyleSheet.hairlineWidth },
                pressed && styles.pressed,
              ]}
            >
              <Text style={[styles.actionButtonText, { color: colors.primary }]}>
                {t('liveSyncTakeOver')}
              </Text>
            </Pressable>
          </View>
        )}

        {/* Remote-Queue: Track anspielen / entfernen */}
        {isViewer && group?.queue && group.queue.length > 0 && (
          <View style={styles.section}>
            <Text style={[styles.sectionLabel, { color: colors.textPrimary }]}>
              {t('liveSyncQueue')}
            </Text>
            {group.queue.map((trackId, index) => {
              const song = remoteSongs[trackId] ?? null;
              const isCurrent = index === group.queueIndex;
              return (
                <Pressable
                  key={`${trackId}-${index}`}
                  onPress={() => sendCommand('play_index', index)}
                  style={({ pressed }) => [
                    styles.queueRow,
                    { borderBottomColor: colors.border },
                    isCurrent && { backgroundColor: colors.card },
                    pressed && styles.pressed,
                  ]}
                >
                  <Text
                    style={[
                      styles.queueIndex,
                      { color: isCurrent ? colors.primary : colors.textSecondary },
                    ]}
                  >
                    {index + 1}
                  </Text>
                  <View style={styles.queueInfo}>
                    <Text
                      style={[
                        styles.queueTitle,
                        { color: isCurrent ? colors.primary : colors.textPrimary },
                      ]}
                      numberOfLines={1}
                    >
                      {song ? song.title : trackId}
                    </Text>
                    {song?.artist && (
                      <Text style={[styles.queueArtist, { color: colors.textSecondary }]} numberOfLines={1}>
                        {song.artist}
                      </Text>
                    )}
                  </View>
                  <Pressable
                    onPress={() => sendCommand('remove', index)}
                    hitSlop={8}
                    style={({ pressed }) => [styles.queueRemove, pressed && styles.pressed]}
                  >
                    <Ionicons name="close" size={18} color={colors.textSecondary} />
                  </Pressable>
                </Pressable>
              );
            })}
          </View>
        )}

        {/* Geräte: Session an ein anderes Gerät übergeben */}
        {connected && group && group.devices.length > 0 && (
          <View style={styles.section}>
            <Text style={[styles.sectionLabel, { color: colors.textPrimary }]}>
              {t('liveSyncDevices')}
            </Text>
            {group.devices.map((device) => {
              const isSelf = device.deviceId === selfDeviceId;
              const isSessionOwner = device.deviceId === group.activeDeviceId;
              return (
                <View
                  key={device.deviceId}
                  style={[styles.deviceRow, { borderBottomColor: colors.border }]}
                >
                  <View style={styles.deviceInfo}>
                    <Text style={[styles.deviceName, { color: colors.textPrimary }]} numberOfLines={1}>
                      {isSelf ? t('liveSyncThisDevice') : device.deviceName}
                    </Text>
                    <Text style={[styles.deviceText, { color: colors.textSecondary }]}>
                      {isSessionOwner ? t('liveSyncOwnerBadge') : ''}
                    </Text>
                  </View>
                  {!isSelf && !isSessionOwner && (
                    <Pressable
                      onPress={() => handleHandoff(device.deviceId)}
                      style={({ pressed }) => [
                        styles.actionButton,
                        { borderColor: colors.border, borderWidth: StyleSheet.hairlineWidth },
                        pressed && styles.pressed,
                      ]}
                    >
                      <Text style={[styles.actionButtonText, { color: colors.textPrimary }]}>
                        {t('liveSyncHandoff')}
                      </Text>
                    </Pressable>
                  )}
                </View>
              );
            })}
            {isOwner && group.devices.length > 1 && (
              <Text style={[styles.deviceHint, { color: colors.textSecondary }]}>
                {t('liveSyncDevicesHint')}
              </Text>
            )}
          </View>
        )}
      </View>
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  container: { gap: 14 },
  sheetTitle: { fontSize: 20, fontWeight: '600', textAlign: 'center' },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: 8, justifyContent: 'center' },
  statusDot: { width: 8, height: 8, borderRadius: 4 },
  statusText: { fontSize: 13 },
  emptyText: { textAlign: 'center', marginTop: 8 },
  sessionCard: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    gap: 12,
  },
  nowPlayingRow: { flexDirection: 'row', gap: 12, alignItems: 'center' },
  cover: { width: 64, height: 64, borderRadius: 8 },
  nowPlayingInfo: { flex: 1, gap: 2 },
  trackTitle: { fontSize: 16, fontWeight: '600' },
  trackArtist: { fontSize: 13 },
  deviceText: { fontSize: 12 },
  sliderSection: { gap: 2 },
  sliderTimes: { flexDirection: 'row', justifyContent: 'space-between' },
  timeText: { fontSize: 12 },
  transportRow: { flexDirection: 'row', justifyContent: 'center', gap: 28 },
  transportButton: { padding: 8 },
  sectionLabel: { fontSize: 14, fontWeight: '600' },
  actionButton: { paddingVertical: 8, paddingHorizontal: 14, borderRadius: 8 },
  actionButtonText: { fontSize: 13, fontWeight: '500' },
  section: { gap: 4 },
  queueRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  queueIndex: { width: 24, fontSize: 12, textAlign: 'right' },
  queueInfo: { flex: 1, gap: 1 },
  queueTitle: { fontSize: 14 },
  queueArtist: { fontSize: 12 },
  queueRemove: { padding: 4 },
  deviceRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  deviceInfo: { flex: 1, gap: 1 },
  deviceName: { fontSize: 14, fontWeight: '500' },
  deviceHint: { fontSize: 12, marginTop: 6 },
  pressed: { opacity: 0.6 },
});
