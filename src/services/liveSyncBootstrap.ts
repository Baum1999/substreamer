/**
 * Live Sync Bootstrap - Initialisiert den LiveSyncService
 *
 * Wird beim App-Start aufgerufen, um den LiveSync-WebSocket-Service
 * zu initialisieren und mit dem App-Lifecycle zu verbinden.
 */

import { AppState, AppStateStatus, Platform } from 'react-native';
import { liveSyncStore } from '../store/liveSyncStore';
import { connect, disconnect, cleanupLiveSyncService } from './liveSyncService';

// App State Listener für Live Sync
let appStateListener: (nextAppState: AppStateStatus) => void;

/**
 * Initialisiert den LiveSyncService
 * - Registriert App-State-Listener für Verbindungshandhabung
 * - Verbindet automatisch bei Aktivierung
 * - Trennt bei Hintergrund
 */
export function initLiveSyncService(): void {
  // Abbruch, wenn bereits initialisiert
  if (appStateListener) {
    return;
  }

  // App-State-Listener registrieren
  appStateListener = (nextAppState: AppStateStatus) => {
    const liveSyncState = liveSyncStore.getState();
    
    // Nur reagieren, wenn Live Sync aktiviert ist
    if (!liveSyncState.enabled || !liveSyncState.sessionId) {
      return;
    }

    // Im Vordergrund: Verbindung herstellen
    if (nextAppState === 'active') {
      // Kleine Verzögerung, um sicherzustellen, dass das Netzwerk bereit ist
      setTimeout(() => {
        if (liveSyncStore.getState().enabled && liveSyncStore.getState().sessionId) {
          connect();
        }
      }, 1000);
    }
    // Im Hintergrund: Verbindung trennen (optional, um Batterie zu sparen)
    // Auf mobilen Geräten können wir die Verbindung im Hintergrund halten
    // if (nextAppState === 'background') {
    //   disconnect();
    // }
  };

  // Listener registrieren
  AppState.addEventListener('change', appStateListener);

  console.log('[LiveSyncBootstrap] Service initialized');
}

/**
 * Bereinigt den LiveSyncService
 * - Entfernt App-State-Listener
 * - Trennt WebSocket-Verbindung
 */
export function cleanupLiveSyncBootstrap(): void {
  // Listener entfernen
  if (appStateListener) {
    AppState.removeEventListener('change', appStateListener);
    appStateListener = null as any;
  }

  // Service bereinigen
  cleanupLiveSyncService();

  console.log('[LiveSyncBootstrap] Service cleaned up');
}

/**
 * Manuell verbinden (z.B. nach Session-Erstellung)
 */
export function manualConnect(): void {
  const liveSyncState = liveSyncStore.getState();
  if (liveSyncState.enabled && liveSyncState.sessionId) {
    connect();
  }
}

/**
 * Manuell trennen (z.B. bei Session-Beenden)
 */
export function manualDisconnect(): void {
  disconnect();
}
