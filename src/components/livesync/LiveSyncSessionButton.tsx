import Ionicons from '@react-native-vector-icons/ionicons/static';
import { memo, useCallback } from 'react';
import { Pressable, StyleSheet } from 'react-native';
import { useTranslation } from 'react-i18next';

import { useTheme } from '../../hooks/useTheme';
import { liveSyncStore } from '../../store/liveSyncStore';
import { liveSyncSessionPickerStore } from '../../store/liveSyncSessionPickerStore';

/**
 * Öffnet den Session-Picker (Multi-Play-Sessions, PROTOCOL.md v1.3): Sessions
 * des eigenen Kontos wechseln oder eine neue aufmachen. Nur sichtbar, wenn
 * Live Sync aktiviert ist.
 */
export const LiveSyncSessionButton = memo(function LiveSyncSessionButton() {
  const { colors } = useTheme();
  const { t } = useTranslation();

  const enabled = liveSyncStore((s) => s.enabled);
  const showSheet = liveSyncSessionPickerStore((s) => s.showSheet);
  const sessionId = liveSyncStore((s) => s.sessionId);

  const handlePress = useCallback(() => {
    showSheet();
  }, [showSheet]);

  if (!enabled) return null;

  const inOwnSession = sessionId !== 'default';

  return (
    <Pressable
      onPress={handlePress}
      hitSlop={12}
      accessibilityRole="button"
      accessibilityLabel={t('liveSyncSessionsTitle')}
      style={({ pressed }) => [styles.container, pressed && styles.pressed]}
    >
      <Ionicons
        name={inOwnSession ? 'albums' : 'albums-outline'}
        size={20}
        color={inOwnSession ? colors.primary : colors.textPrimary}
      />
    </Pressable>
  );
});

const styles = StyleSheet.create({
  container: {
    alignItems: 'center',
    justifyContent: 'center',
    flexDirection: 'row',
    gap: 4,
  },
  pressed: {
    opacity: 0.6,
  },
});
