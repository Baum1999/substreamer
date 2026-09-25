/**
 * Live Sync Session Modal
 *
 * Modal zum Erstellen einer neuen Live-Sync-Session.
 * Zeigt die Session-ID an, die mit anderen geteilt werden kann.
 */

import React, { useState } from 'react';
import { View, StyleSheet, Text, Pressable, Clipboard, Alert } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useTheme } from '../../themes/useTheme';
import { Modal } from '../Modal';
import { Button } from '../Button';
import { Icon } from '../Icon';
import { liveSyncStore } from '../../store/liveSyncStore';
import { createSession, generateSessionId } from '../../services/liveSyncService';

export function LiveSyncSessionModal(): React.ReactElement {
  const { t } = useTranslation('settings');
  const theme = useTheme();
  const { showSessionModal, setShowSessionModal } = liveSyncStore();
  const [sessionId, setSessionId] = useState<string>('');
  const [copied, setCopied] = useState(false);

  const handleCreate = () => {
    const newSessionId = createSession();
    setSessionId(newSessionId);
  };

  const handleCopy = () => {
    Clipboard.setString(sessionId);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleClose = () => {
    setShowSessionModal(false);
    setSessionId('');
    setCopied(false);
  };

  const handleShare = () => {
    // TODO: Implement platform-specific sharing
    Alert.alert(t('liveSyncShareNotImplemented'), t('liveSyncShareNotImplementedMessage'));
  };

  // Auto-create session on open
  React.useEffect(() => {
    if (showSessionModal && !sessionId) {
      handleCreate();
    }
  }, [showSessionModal]);

  if (!showSessionModal) return <></>;

  return (
    <Modal visible={showSessionModal} onRequestClose={handleClose} title={t('liveSyncCreateSession')}>
      <View style={styles.container}>
        <Text style={[styles.description, { color: theme.text }]}>
          {t('liveSyncCreateSessionModalDescription')}
        </Text>

        <View style={styles.sessionIdContainer}>
          <Text style={[styles.label, { color: theme.text }]}>
            {t('liveSyncSessionIdLabel')}
          </Text>
          <View style={[styles.sessionIdBox, { backgroundColor: theme.backgroundSecondary }]}>
            <Text style={styles.sessionIdText} numberOfLines={1}>
              {sessionId}
            </Text>
            <Pressable onPress={handleCopy} style={styles.copyButton}>
              <Icon name={copied ? 'check' : 'copy'} size={20} color={theme.text} />
            </Pressable>
          </View>
          {copied && (
            <Text style={[styles.copiedText, { color: '#22c55e' }]}>
              {t('common:copied')}
            </Text>
          )}
        </View>

        <Text style={[styles.instructions, { color: theme.textSecondary }]}>
          {t('liveSyncShareInstructions')}
        </Text>

        <View style={styles.buttonContainer}>
          <Button
            title={t('common:share')}
            onPress={handleShare}
            icon="share"
            style={styles.button}
          />
          <Button
            title={t('common:done')}
            onPress={handleClose}
            variant="secondary"
            style={styles.button}
          />
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: {
    padding: 20,
  },
  description: {
    fontSize: 16,
    marginBottom: 20,
    textAlign: 'center',
  },
  sessionIdContainer: {
    marginBottom: 20,
  },
  label: {
    fontSize: 14,
    marginBottom: 8,
  },
  sessionIdBox: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 12,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#e5e7eb',
  },
  sessionIdText: {
    flex: 1,
    fontSize: 18,
    fontFamily: 'monospace',
    fontWeight: '600',
    letterSpacing: 2,
  },
  copyButton: {
    padding: 4,
  },
  copiedText: {
    fontSize: 12,
    marginTop: 4,
    alignSelf: 'center',
  },
  instructions: {
    fontSize: 14,
    marginBottom: 20,
    textAlign: 'center',
  },
  buttonContainer: {
    flexDirection: 'row',
    gap: 12,
  },
  button: {
    flex: 1,
  },
});
