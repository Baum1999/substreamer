/**
 * Live Sync Settings Card
 *
 * UI-Komponente für die Live-Sync-Einstellungen in den App-Einstellungen.
 * Ermöglicht das Aktivieren/Deaktivieren von Live-Sync und das Verwalten von Sessions.
 */

import React from 'react';
import { View, StyleSheet, Text, Pressable } from 'react-native';
import { useTranslation } from 'react-i18next';

import { Switch } from '../Switch';
import { Card } from '../Card';
import { Row } from '../Row';
import { Icon } from '../Icon';
import { useTheme } from '../../themes/useTheme';
import { liveSyncStore } from '../../store/liveSyncStore';
import { connect, disconnect, createSession, joinSession, endSession } from '../../services/liveSyncService';
import { LiveSyncSessionModal } from './LiveSyncSessionModal';
import { LiveSyncJoinModal } from './LiveSyncJoinModal';

interface LiveSyncCardProps {
  showDividers?: boolean;
}

export function LiveSyncCard({ showDividers = true }: LiveSyncCardProps): React.ReactElement {
  const { t } = useTranslation('settings');
  const theme = useTheme();
  const {
    enabled,
    connected,
    sessionId,
    isHost,
    participants,
    showSessionModal,
    showJoinModal,
    setEnabled,
    setShowSessionModal,
    setShowJoinModal,
  } = liveSyncStore();

  const participantCount = participants.length;

  const handleToggle = (value: boolean) => {
    setEnabled(value);
    if (value) {
      // When enabling, show session creation modal
      setShowSessionModal(true);
    } else {
      // When disabling, disconnect and end session if host
      if (isHost && sessionId) {
        endSession();
      } else if (sessionId) {
        // TODO: Implement leaveSession for non-host
        disconnect();
      }
    }
  };

  const handleCreateSession = () => {
    setShowSessionModal(true);
  };

  const handleJoinSession = () => {
    setShowJoinModal(true);
  };

  const handleEndSession = () => {
    endSession();
  };

  return (
    <>
      <Card title={t('liveSyncTitle')} icon="users" showDividers={showDividers}>
        <Row
          leftIcon="wifi"
          title={t('liveSyncEnable')}
          subtitle={t('liveSyncEnableDescription')}
          rightElement={
            <Switch
              value={enabled}
              onValueChange={handleToggle}
              disabled={false}
            />
          }
        />

        {enabled && (
          <>
            {sessionId ? (
              <>
                <Row
                  leftIcon="link"
                  title={t('liveSyncSessionId')}
                  subtitle={sessionId}
                  subtitleStyle={styles.sessionId}
                />

                <Row
                  leftIcon={isHost ? 'crown' : 'user'}
                  title={isHost ? t('liveSyncHostMode') : t('liveSyncGuestMode')}
                  subtitle={
                    isHost
                      ? t('liveSyncHostDescription')
                      : participantCount > 1
                        ? t('liveSyncParticipants', { count: participantCount - 1 })
                        : t('liveSyncWaitingForHost')
                  }
                />

                <Row
                  leftIcon="users"
                  title={t('liveSyncParticipants')}
                  subtitle={t('liveSyncParticipantCount', { count: participantCount })}
                  rightElement={
                    <View style={styles.connectionIndicator}>
                      <View
                        style={[
                          styles.connectionDot,
                          connected ? styles.connected : styles.disconnected,
                        ]}
                      />
                      <Text style={[styles.connectionText, connected ? styles.connected : styles.disconnected]}>
                        {connected ? t('common:connected') : t('common:disconnected')}
                      </Text>
                    </View>
                  }
                />

                {isHost && (
                  <Row
                    leftIcon="x-circle"
                    title={t('liveSyncEndSession')}
                    titleStyle={styles.dangerText}
                    onPress={handleEndSession}
                    pressableStyle={styles.dangerRow}
                  />
                )}
              </>
            ) : (
              <>
                <Row
                  leftIcon="plus-circle"
                  title={t('liveSyncCreateSession')}
                  subtitle={t('liveSyncCreateSessionDescription')}
                  onPress={handleCreateSession}
                />
                <Row
                  leftIcon="log-in"
                  title={t('liveSyncJoinSession')}
                  subtitle={t('liveSyncJoinSessionDescription')}
                  onPress={handleJoinSession}
                />
              </>
            )}
          </>
        )}
      </Card>

      {/* Modals */}
      <LiveSyncSessionModal />
      <LiveSyncJoinModal />
    </>
  );
}

const styles = StyleSheet.create({
  sessionId: {
    fontFamily: 'monospace',
    fontSize: 12,
  },
  connectionIndicator: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  connectionDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  connected: {
    backgroundColor: '#22c55e',
  },
  disconnected: {
    backgroundColor: '#ef4444',
  },
  connectionText: {
    fontSize: 12,
  },
  dangerText: {
    color: '#ef4444',
  },
  dangerRow: {
    // No special styling, just mark as dangerous
  },
});
