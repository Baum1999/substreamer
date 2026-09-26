/**
 * Live Sync Store - Zustand für die Echtzeit-Synchronisation (PROTOCOL.md v1.3)
 *
 * Verwaltet:
 * - enabled (persistiert): Live-Sync global ein/aus
 * - sessionId (persistiert): zuletzt genutzte Play-Session des Geräts — beim
 *   Verbinden per hello mitgeschickt, damit ein Gerät nach Reconnect/App-Neustart
 *   in seine eigene Session zurückkehrt (Relay wirft es auf "default" zurück,
 *   wenn die Session nicht mehr existiert)
 * - connected: WebSocket-Verbindung zum Relay
 * - isOwner: gibt dieses Gerät gerade den Ton für die ABONNIERTE Session aus
 * - group: letzter bekannter Zustand der abonnierten Session (Betrachter-Sicht,
 *   inkl. extrapolierbarer Position — clients extrapolieren selbst)
 * - sessions: Übersicht aller Sessions des Users (für die Session-Auswahl,
 *   z.B. um von einem dritten Gerät aus A's und B's Sessions getrennt zu sehen)
 */

import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

import { kvStorage } from './persistence';

export interface LiveSyncDevice {
  deviceId: string;
  deviceName: string;
  lastSeen: number;
}

/** Standard-Session-ID des Relays (PROTOCOL.md v1.3: reserviert, nie gelöscht). */
export const DEFAULT_SESSION_ID = 'default';

/** Gruppenzustand gemäß PROTOCOL.md v1.3 (Relay → Client). */
export interface LiveSyncGroupState {
  sessionId?: string;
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

/** Session-Übersicht gemäß PROTOCOL.md v1.3 (sessions-Broadcast an alle Geräte). */
export interface LiveSyncSessionSummary {
  sessionId: string;
  createdAt: number;
  activeDeviceId: string | null;
  isPlaying: boolean;
  trackId: string | null;
  devices: { deviceId: string; deviceName: string }[];
}

interface LiveSyncState {
  /** Live-Sync aktiviert (persistiert). */
  enabled: boolean;
  /** Zuletzt genutzte Session (persistiert); Relay-Default ist 'default'. */
  sessionId: string;
  /** WebSocket zum Relay offen. */
  connected: boolean;
  /** Dieses Gerät ist Owner (aktive Wiedergabequelle) der abonnierten Session. */
  isOwner: boolean;
  /** Letzter bekannter Zustand der abonnierten Session; null vor dem ersten welcome. */
  group: LiveSyncGroupState | null;
  /** Übersicht aller Sessions des Users. */
  sessions: LiveSyncSessionSummary[];

  setEnabled: (enabled: boolean) => void;
  setSessionId: (sessionId: string) => void;
  setConnected: (connected: boolean) => void;
  setOwner: (isOwner: boolean) => void;
  setGroup: (group: LiveSyncGroupState) => void;
  setSessions: (sessions: LiveSyncSessionSummary[]) => void;
  reset: () => void;
}

const runtimeState = {
  connected: false,
  isOwner: false,
  group: null as LiveSyncGroupState | null,
  sessions: [] as LiveSyncSessionSummary[],
};

export const liveSyncStore = create<LiveSyncState>()(
  persist(
    (set) => ({
      enabled: false,
      sessionId: DEFAULT_SESSION_ID,
      ...runtimeState,

      setEnabled: (enabled) => set({ enabled }),
      setSessionId: (sessionId) => set({ sessionId }),
      setConnected: (connected) => set({ connected }),
      setOwner: (isOwner) => set({ isOwner }),
      setGroup: (group) => set({ group }),
      setSessions: (sessions) => set({ sessions }),
      reset: () => set(runtimeState),
    }),
    {
      name: 'liveSyncStore',
      storage: createJSONStorage(() => kvStorage),
      partialize: (state) =>
        ({ enabled: state.enabled, sessionId: state.sessionId }) as LiveSyncState,
    },
  ),
);
