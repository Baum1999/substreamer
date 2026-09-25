/**
 * Live Sync Join Modal
 *
 * Modal zum Beitreten zu einer bestehenden Live-Sync-Session.
 * Ermöglicht das Eingeben einer Session-ID.
 */

import React, { useState } from 'react';
import { View, StyleSheet, Text, TextInput, Pressable, Clipboard } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useTheme } from '../../themes/useTheme';
import { Modal } from '../Modal';
import { Button } from '../Button';
import { Icon } from '../Icon';
import { liveSyncStore } from '../../store/liveSyncStore';
import { joinSession } from '../../services/liveSyncService';

export function LiveSyncJoinModal(): React.ReactElement {
  const { t } = useTranslation('settings');
  const theme = useTheme();
  const { showJoinModal, setShowJoinModal, setJoinSessionId } = liveSyncStore();
  const [inputSessionId, setInputSessionId] = useState<string>('');
  const [error, setError] = useState<string>('');

  const handleJoin = () => {
    // Basic validation
    if (!inputSessionId || inputSessionId.length < 8) {
      setError(t('liveSyncInvalidSessionId'));
      return;
    }

    // Clear any previous errors
    setError('');

    // Join the session
    try {
      joinSession(inputSessionId);
      setShowJoinModal(false);
      setInputSessionId('');
    } catch (err) {
      setError(t('liveSyncJoinFailed'));
    }
  };

  const handlePaste = async () => {
    try {
      const clipboardContent = await Clipboard.getString();
      // Try to extract session ID from clipboard
      // Session IDs are 8 alphanumeric characters
      const match = clipboardContent.match(/[a-z0-9]{8}/i);
      if (match) {
        setInputSessionId(match[0].toLowerCase());
      } else {
        setInputSessionId(clipboardContent.substring(0, 8).toLowerCase());
      }
    } catch {
      // Ignore clipboard errors
    }
  };

  const handleClose = () => {
    setShowJoinModal(false);
    setInputSessionId('');
    setError('');
    setJoinSessionId('');
  };

  if (!showJoinModal) return <></>;

  return (
    <Modal visible={showJoinModal} onRequestClose={handleClose} title={t('liveSyncJoinSession')}>
      <View style={styles.container}>
        <Text style={[styles.description, { color: theme.text }]}>
          {t('liveSyncJoinSessionModalDescription')}
        </Text>

        <View style={styles.inputContainer}>
          <Text style={[styles.label, { color: theme.text }]}>
            {t('liveSyncSessionIdLabel')}
          </Text>
          <View style={[styles.inputBox, { backgroundColor: theme.backgroundSecondary }]}>
            <TextInput
              style={[styles.input, { color: theme.text }]}
              value={inputSessionId}
              onChangeText={setInputSessionId}
              placeholder={t('liveSyncEnterSessionId')}
              placeholderTextColor={theme.textSecondary}
              autoCapitalize="none"
              autoCorrect={false}
              maxLength={8}
              editable={true}
            />
            <Pressable onPress={handlePaste} style={styles.pasteButton}>
              <Icon name="paste" size={20} color={theme.text} />
            </Pressable>
          </View>
          {error ? (
            <Text style={[styles.errorText, { color: '#ef4444' }]}>
              {error}
            </Text>
          ) : null}
        </View>

        <Text style={[styles.instructions, { color: theme.textSecondary }]}>
          {t('liveSyncJoinInstructions')}
        </Text>

        <View style={styles.buttonContainer}>
          <Button
            title={t('common:join')}
            onPress={handleJoin}
            icon="log-in"
            style={styles.button}
            disabled={!inputSessionId || inputSessionId.length < 8}
          />
          <Button
            title={t('common:cancel')}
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
  inputContainer: {
    marginBottom: 20,
  },
  label: {
    fontSize: 14,
    marginBottom: 8,
  },
  inputBox: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 4,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#e5e7eb',
  },
  input: {
    flex: 1,
    fontSize: 18,
    fontFamily: 'monospace',
    padding: 8,
    letterSpacing: 2,
  },
  pasteButton: {
    padding: 8,
  },
  errorText: {
    fontSize: 12,
    marginTop: 4,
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
