import Ionicons from '@react-native-vector-icons/ionicons/static';
import { memo, useCallback } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { BottomSheet } from '../BottomSheet';
import { useTheme } from '../../hooks/useTheme';
import { createSession, switchSession } from '../../services/liveSyncService';
import { DEFAULT_SESSION_ID, liveSyncStore } from '../../store/liveSyncStore';
import { liveSyncSessionPickerStore } from '../../store/liveSyncSessionPickerStore';

/**
 * Session-Picker (Multi-Play-Sessions, PROTOCOL.md v1.3): listet alle
 * Play-Sessions des eigenen Kontos. Antippen schaltet das Abonnement um —
 * das dritte Gerät sieht/steuert damit A's und B's Sessions getrennt;
 * übernehmen kann es dort per Implizitem Takeover oder „Übernehmen & abspielen".
 * „Neue Session" macht eine zusätzliche eigene Session auf (laufende lokale
 * Wiedergabe übernimmt sie sofort).
 */
export const LiveSyncSessionPickerSheet = memo(function LiveSyncSessionPickerSheet() {
  const { t } = useTranslation();
  const { colors } = useTheme();

  const visible = liveSyncSessionPickerStore((s) => s.sheetVisible);
  const hideSheet = liveSyncSessionPickerStore((s) => s.hideSheet);
  const connected = liveSyncStore((s) => s.connected);
  const currentSessionId = liveSyncStore((s) => s.sessionId);
  const sessions = liveSyncStore((s) => s.sessions);

  const handleClose = useCallback(() => hideSheet(), [hideSheet]);

  const handleSwitch = useCallback(
    (sessionId: string) => {
      switchSession(sessionId);
      hideSheet();
    },
    [hideSheet],
  );

  const handleCreate = useCallback(() => {
    createSession();
    hideSheet();
  }, [hideSheet]);

  return (
    <BottomSheet visible={visible} onClose={handleClose}>
      <View style={styles.content}>
        <Text style={[styles.title, { color: colors.textPrimary }]}>
          {t('liveSyncSessionsTitle')}
        </Text>
        <Text style={[styles.hint, { color: colors.textSecondary }]}>
          {t('liveSyncSessionHint')}
        </Text>

        {sessions.map((session, index) => {
          const owner = session.devices.find((d) => d.deviceId === session.activeDeviceId);
          const isCurrent = session.sessionId === currentSessionId;
          const label =
            session.sessionId === DEFAULT_SESSION_ID
              ? t('liveSyncSharedSession')
              : t('liveSyncSessionLabel', { number: index });
          return (
            <Pressable
              key={session.sessionId}
              onPress={() => handleSwitch(session.sessionId)}
              disabled={!connected || isCurrent}
              style={({ pressed }) => [
                styles.option,
                index < sessions.length - 1 && { borderBottomColor: colors.border },
                pressed && styles.pressed,
              ]}
            >
              <View style={styles.optionTextWrap}>
                <Text style={[styles.optionText, { color: colors.textPrimary }]}>{label}</Text>
                <Text style={[styles.optionHint, { color: colors.textSecondary }]}>
                  {session.activeDeviceId
                    ? t('liveSyncSessionOwner', {
                        device: owner?.deviceName ?? session.activeDeviceId,
                      })
                    : t('liveSyncSessionIdle')}
                </Text>
              </View>
              {session.isPlaying && (
                <Ionicons name="play" size={16} color={colors.primary} />
              )}
              {isCurrent && (
                <Ionicons name="checkmark" size={20} color={colors.primary} />
              )}
            </Pressable>
          );
        })}

        <Pressable
          onPress={handleCreate}
          disabled={!connected}
          style={({ pressed }) => [styles.option, pressed && styles.pressed, { opacity: connected ? 1 : 0.5 }]}
        >
          <View style={styles.optionTextWrap}>
            <Text style={[styles.optionText, { color: colors.textPrimary }]}>
              {t('liveSyncNewSession')}
            </Text>
            <Text style={[styles.optionHint, { color: colors.textSecondary }]}>
              {t('liveSyncNewSessionHint')}
            </Text>
          </View>
          <Ionicons name="add-circle-outline" size={20} color={colors.textSecondary} />
        </Pressable>
      </View>
    </BottomSheet>
  );
});

const styles = StyleSheet.create({
  content: {
    paddingHorizontal: 16,
    paddingTop: 8,
    paddingBottom: 16,
  },
  title: {
    fontSize: 16,
    fontWeight: '600',
    paddingVertical: 12,
  },
  hint: {
    fontSize: 12,
    lineHeight: 16,
    paddingBottom: 8,
  },
  option: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  optionTextWrap: {
    flex: 1,
    gap: 2,
  },
  optionText: {
    fontSize: 16,
    fontWeight: '500',
  },
  optionHint: {
    fontSize: 12,
  },
  pressed: {
    opacity: 0.6,
  },
});
