import Ionicons from '@react-native-vector-icons/ionicons/static';
import { useTranslation } from 'react-i18next';
import { Pressable, StyleSheet, Text } from 'react-native';

import { useTheme } from '../../hooks/useTheme';
import { deviceIdentityStore } from '../../store/deviceIdentityStore';
import { liveSyncSessionSheetStore } from '../../store/liveSyncSessionSheetStore';
import { liveSyncStore } from '../../store/liveSyncStore';

/**
 * Player-Zugang zu den Live-Sync-Geräten: steht als Zeile unter dem Cast-Button
 * und zeigt, ob ein anderes Gerät die Session spielt (Owner) oder welche
 * Geräte überhaupt verbunden sind. Tap öffnet das Session-Sheet — von dort
 * geht "Dort abspielen" (Handoff an ein Gerät) und "Hier abspielen" (Takeover).
 * Ohne Verbindung rendert die Zeile nichts.
 */
export function LiveSyncDevicesButton() {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const connected = liveSyncStore((s) => s.connected);
  const group = liveSyncStore((s) => s.group);
  const isOwner = liveSyncStore((s) => s.isOwner);
  const selfDeviceId = deviceIdentityStore((s) => s.deviceId);

  if (!connected) return null;

  const ownerDevice =
    group?.devices.find((device) => device.deviceId === group.activeDeviceId) ?? null;
  // Fernes Owner-Gerät: der Name ist die wichtigste Information im Player.
  const remoteOwner = !isOwner && ownerDevice && ownerDevice.deviceId !== selfDeviceId
    ? ownerDevice
    : null;
  const otherDeviceCount = (group?.devices ?? []).filter(
    (device) => device.deviceId !== selfDeviceId,
  ).length;

  // Kurz halten: die Zeile teilt sich die Breite mit dem Cast-Button.
  const label = remoteOwner
    ? t('liveSyncSessionOwner', { device: remoteOwner.deviceName })
    : otherDeviceCount > 0
      ? `${t('liveSyncDevices')} · ${otherDeviceCount}`
      : t('liveSyncDevices');
  const color = remoteOwner ? colors.primary : colors.textSecondary;

  return (
    <Pressable
      onPress={() => liveSyncSessionSheetStore.getState().showSheet()}
      accessibilityRole="button"
      accessibilityLabel={t('liveSyncOpenSession')}
      testID="livesync-devices-button"
      hitSlop={8}
      style={({ pressed }) => [styles.row, pressed && styles.pressed]}
    >
      <Ionicons name="hardware-chip-outline" size={16} color={color} />
      <Text numberOfLines={1} style={[styles.label, { color }]}>
        {label}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 2,
    flexShrink: 1,
    minWidth: 0,
  },
  label: {
    fontSize: 13,
    flexShrink: 1,
  },
  pressed: {
    opacity: 0.6,
  },
});
