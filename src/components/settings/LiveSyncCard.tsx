import { Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { useTheme } from '../../hooks/useTheme';
import {
  requestTakeover,
  sendCommand,
  toggleLiveSync,
} from '../../services/liveSyncService';
import { liveSyncStore } from '../../store/liveSyncStore';
import { settingsStyles } from '../../styles/settingsStyles';
import { SettingsSectionTitle } from './SettingsSectionTitle';

/**
 * Live Sync (PROTOCOL.md v1.1): Gruppe = Navidrome-User. Zeigt Verbindungs-
 * status, aktives Gerät (Owner) und Geräteliste; als Betrachter kann man die
 * laufende Session nahtlos übernehmen oder den Owner fernsteuern.
 */
export function LiveSyncCard() {
  const { t } = useTranslation();
  const { colors } = useTheme();

  const enabled = liveSyncStore((s) => s.enabled);
  const connected = liveSyncStore((s) => s.connected);
  const isOwner = liveSyncStore((s) => s.isOwner);
  const group = liveSyncStore((s) => s.group);

  const ownerDevice = group?.devices.find((d) => d.deviceId === group.activeDeviceId) ?? null;
  const deviceNames = group?.devices.map((d) => d.deviceName).join(', ') ?? '';
  const hasActiveSession = !!group?.activeDeviceId;

  return (
    <View style={settingsStyles.section}>
      <SettingsSectionTitle>{t('liveSyncTitle')}</SettingsSectionTitle>
      <View style={[settingsStyles.card, { backgroundColor: colors.card }]}>
        <View style={[styles.toggleRow, { borderBottomColor: colors.border }]}>
          <View style={styles.toggleText}>
            <Text style={[styles.toggleLabel, { color: colors.textPrimary }]}>
              {t('liveSyncEnable')}
            </Text>
            <Text style={[styles.toggleHint, { color: colors.textSecondary }]}>
              {t('liveSyncEnableDescription')}
            </Text>
          </View>
          <Switch
            testID="live-sync-toggle"
            value={enabled}
            onValueChange={toggleLiveSync}
            trackColor={{ false: colors.border, true: colors.primary }}
          />
        </View>

        {enabled && (
          <>
            <View style={[styles.statusRow, { borderBottomColor: colors.border }]}>
              <View style={styles.statusDotWrap}>
                <View
                  style={[
                    styles.statusDot,
                    { backgroundColor: connected ? '#22c55e' : '#ef4444' },
                  ]}
                />
                <Text style={[styles.toggleHint, { color: colors.textSecondary }]}>
                  {connected ? t('liveSyncConnected') : t('liveSyncDisconnected')}
                </Text>
              </View>
            </View>

            {group && (
              <View style={[styles.infoRow, { borderBottomColor: colors.border }]}>
                <Text style={[styles.toggleLabel, { color: colors.textPrimary }]}>
                  {t('liveSyncActiveDevice')}
                </Text>
                <Text style={[styles.toggleHint, { color: colors.textSecondary }]}>
                  {isOwner
                    ? t('liveSyncThisDevice')
                    : ownerDevice
                      ? ownerDevice.deviceName
                      : t('liveSyncNoActiveDevice')}
                </Text>
                <Text style={[styles.toggleHint, { color: colors.textSecondary }]}>
                  {deviceNames ? `${t('liveSyncDevices')}: ${deviceNames}` : t('liveSyncNoDevices')}
                </Text>
              </View>
            )}

            {!isOwner && hasActiveSession && (
              <View style={settingsStyles.actionRow}>
                <Pressable
                  onPress={() => requestTakeover({ resume: true })}
                  disabled={!connected}
                  style={({ pressed }) => [
                    settingsStyles.actionRowButton,
                    { borderColor: colors.border, borderWidth: StyleSheet.hairlineWidth },
                    pressed && settingsStyles.pressed,
                    !connected && settingsStyles.disabled,
                  ]}
                >
                  <Text style={[settingsStyles.actionRowButtonText, { color: colors.textPrimary }]}>
                    {t('liveSyncTakeOver')}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => sendCommand('pause')}
                  disabled={!connected}
                  style={({ pressed }) => [
                    settingsStyles.actionRowButton,
                    { borderColor: colors.border, borderWidth: StyleSheet.hairlineWidth },
                    pressed && settingsStyles.pressed,
                    !connected && settingsStyles.disabled,
                  ]}
                >
                  <Text style={[settingsStyles.actionRowButtonText, { color: colors.textPrimary }]}>
                    {t('liveSyncPause')}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => sendCommand('next')}
                  disabled={!connected}
                  style={({ pressed }) => [
                    settingsStyles.actionRowButton,
                    { borderColor: colors.border, borderWidth: StyleSheet.hairlineWidth },
                    pressed && settingsStyles.pressed,
                    !connected && settingsStyles.disabled,
                  ]}
                >
                  <Text style={[settingsStyles.actionRowButtonText, { color: colors.textPrimary }]}>
                    {t('liveSyncNext')}
                  </Text>
                </Pressable>
              </View>
            )}
          </>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 14,
    paddingHorizontal: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  toggleText: { flex: 1, marginRight: 12 },
  toggleLabel: { fontSize: 16, fontWeight: '500' },
  toggleHint: { fontSize: 12, marginTop: 4, lineHeight: 16 },
  statusRow: {
    paddingVertical: 10,
    paddingHorizontal: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  statusDotWrap: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  statusDot: { width: 8, height: 8, borderRadius: 4 },
  infoRow: {
    paddingVertical: 14,
    paddingHorizontal: 16,
    gap: 4,
  },
});
