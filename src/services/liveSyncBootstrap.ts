/**
 * Live Sync Bootstrap - Initialisiert den LiveSyncService
 *
 * Wird beim App-Start über index.js (require) geladen und verbindet den
 * Service mit dem App-Lifecycle: Vordergrund = verbinden (falls aktiviert),
 * Hintergrund = trennen (Batterie), außer dieses Gerät ist Owner.
 */

import { AppState, AppStateStatus, NativeEventSubscription } from 'react-native';

import { liveSyncStore } from '../store/liveSyncStore';
import { cleanupLiveSyncService, connect, disconnect, initLiveSyncService } from './liveSyncService';

let appStateSubscription: NativeEventSubscription | null = null;

/**
 * App-State-Listener registrieren und Service initialisieren.
 * Idempotent — mehrfacher Aufruf ist ein No-op.
 */
export function initLiveSyncBootstrap(): void {
  if (appStateSubscription) return;

  initLiveSyncService();

  appStateSubscription = AppState.addEventListener('change', (nextAppState: AppStateStatus) => {
    if (!liveSyncStore.getState().enabled) return;
    if (nextAppState === 'active') {
      // Kleine Verzögerung, damit das Netzwerk bereit ist.
      setTimeout(() => {
        if (liveSyncStore.getState().enabled) connect();
      }, 1000);
    } else if (nextAppState === 'background') {
      // Als Owner weiter verbunden bleiben: Die Wiedergabe läuft im nativen
      // Playback-Service weiter, und ohne Heartbeats beendet das Relay die
      // Session als stale - sie verschwände bei allen anderen Geräten.
      if (liveSyncStore.getState().isOwner) return;
      disconnect();
    }
  });

  console.log('[LiveSyncBootstrap] Service initialized');
}

/** Listener entfernen und Service trennen. */
export function cleanupLiveSyncBootstrap(): void {
  if (appStateSubscription) {
    appStateSubscription.remove();
    appStateSubscription = null;
  }
  cleanupLiveSyncService();
  console.log('[LiveSyncBootstrap] Service cleaned up');
}

// Selbst-Registrierung: index.js require()'t dieses Modul nur.
initLiveSyncBootstrap();
