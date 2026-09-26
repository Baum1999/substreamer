/**
 * Live Sync Store - Zustand für die Echtzeit-Synchronisation (PROTOCOL.md v1.1)
 *
 * Verwaltet:
 * - enabled (persistiert): Live-Sync global ein/aus
 * - connected: WebSocket-Verbindung zum Relay
 * - isOwner: gibt dieses Gerät gerade den Ton für die Gruppe aus
 * - group: letzter bekannter Gruppenzustand (Betrachter-Sicht, inkl.
 *   extrapolierbarer Position — clients extrapolieren selbst)
 */

import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

import { kvStorage } from './persistence';

export interface LiveSyncDevice {
  deviceId: string;
  deviceName: string;
  lastSeen: number;
}

/** Gruppenzustand gemäß PROTOCOL.md v1.2 (Relay → Client). */
export interface LiveSyncGroupState {
  activeDeviceId: string | null;
  epoch: number;
  trackId: string | null;
  positionMs: number;
  positionServerTs: number;
  isPlaying: boolean;
  /** Lautstärke des Owners (0..1) für die Fernbedienungs-Anzeige; Feld im state-Broadcast abwesend = unverändert. */
  volume: number | null;
  queue: string[] | null;
  queueIndex: number | null;
  devices: LiveSyncDevice[];
}

interface LiveSyncState {
  /** Live-Sync aktiviert (persistiert). */
  enabled: boolean;
  /** WebSocket zum Relay offen. */
  connected: boolean;
  /** Dieses Gerät ist der Owner (aktive Wiedergabequelle). */
  isOwner: boolean;
  /** Letzter bekannter Gruppenzustand; null bevor das erste welcome/state kam. */
  group: LiveSyncGroupState | null;

  setEnabled: (enabled: boolean) => void;
  setConnected: (connected: boolean) => void;
  setOwner: (isOwner: boolean) => void;
  setGroup: (group: LiveSyncGroupState) => void;
  reset: () => void;
}

const runtimeState = {
  connected: false,
  isOwner: false,
  group: null as LiveSyncGroupState | null,
};

export const liveSyncStore = create<LiveSyncState>()(
  persist(
    (set) => ({
      enabled: false,
      ...runtimeState,

      setEnabled: (enabled) => set({ enabled }),
      setConnected: (connected) => set({ connected }),
      setOwner: (isOwner) => set({ isOwner }),
      setGroup: (group) => set({ group }),
      reset: () => set(runtimeState),
    }),
    {
      name: 'liveSyncStore',
      storage: createJSONStorage(() => kvStorage),
      partialize: (state) => ({ enabled: state.enabled }) as LiveSyncState,
    },
  ),
);
