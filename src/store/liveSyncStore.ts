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
 * - peerRoutes: von Peer-Geräten gemeldete Hardware-Ausgabe-Routes
 *   (PROTOCOL.md v2.2) — Basis für die Zusammenführung gleicher Ziele im
 *   RoutePicker (ein Eintrag statt einer Zeile pro Peer)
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

/**
 * Von einem Peer gemeldete Hardware-Ausgabe-Route (PROTOCOL.md v2.2,
 * routes-Nachricht). Bewusst ohne ID: Die Discovery liefert keine
 * durchgehend geräteübergreifend eindeutige ID, daher matchen Empfänger
 * auf name + modelName + protocol.
 */
export interface HardwareRoute {
  name: string;
  modelName: string;
  /** 'airplay' | 'chromecast' | 'dlna' | 'sonos' | 'bluetooth'. */
  protocol: string;
  isActive: boolean;
}

interface LiveSyncState {
  /** Live-Sync aktiviert (persistiert). */
  enabled: boolean;
  /** Zuletzt genutzte Session (persistiert); Relay-Default ist 'default'. */
  sessionId: string;
  /** WebSocket zum Relay offen. */
  connected: boolean;
  /** PROTOCOL.md v2.0: Relay meldet ein veraltetes Protokoll (update_warning). */
  updateWarning: { yourVersion: number; currentVersion: number } | null;
  /** Dieses Gerät ist Owner (aktive Wiedergabequelle) der abonnierten Session. */
  isOwner: boolean;
  /** Letzter bekannter Zustand der abonnierten Session; null vor dem ersten welcome. */
  group: LiveSyncGroupState | null;
  /** Übersicht aller Sessions des Users. */
  sessions: LiveSyncSessionSummary[];
  /** Zuletzt gemeldete Hardware-Routes je Peer-Gerät (PROTOCOL.md v2.2). */
  peerRoutes: Record<string, HardwareRoute[]>;

  setEnabled: (enabled: boolean) => void;
  setSessionId: (sessionId: string) => void;
  setConnected: (connected: boolean) => void;
  setUpdateWarning: (warning: { yourVersion: number; currentVersion: number } | null) => void;
  setOwner: (isOwner: boolean) => void;
  setGroup: (group: LiveSyncGroupState) => void;
  setSessions: (sessions: LiveSyncSessionSummary[]) => void;
  setPeerRoutes: (deviceId: string, routes: HardwareRoute[]) => void;
  /** Entfernt Peer-Einträge von Geräten, die die Session verlassen haben. */
  prunePeerRoutes: (knownDeviceIds: string[]) => void;
  clearPeerRoutes: () => void;
  reset: () => void;
}

const runtimeState = {
  connected: false,
  updateWarning: null as { yourVersion: number; currentVersion: number } | null,
  isOwner: false,
  group: null as LiveSyncGroupState | null,
  sessions: [] as LiveSyncSessionSummary[],
  peerRoutes: {} as Record<string, HardwareRoute[]>,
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
      setUpdateWarning: (updateWarning) => set({ updateWarning }),
      setOwner: (isOwner) => set({ isOwner }),
      setGroup: (group) => set({ group }),
      setSessions: (sessions) => set({ sessions }),
      setPeerRoutes: (deviceId, routes) =>
        set((state) => ({ peerRoutes: { ...state.peerRoutes, [deviceId]: routes } })),
      prunePeerRoutes: (knownDeviceIds) =>
        set((state) => {
          const known = new Set(knownDeviceIds);
          const next: Record<string, HardwareRoute[]> = {};
          let changed = false;
          for (const [deviceId, routes] of Object.entries(state.peerRoutes)) {
            if (known.has(deviceId)) {
              next[deviceId] = routes;
            } else {
              changed = true;
            }
          }
          return changed ? { peerRoutes: next } : state;
        }),
      clearPeerRoutes: () => set({ peerRoutes: {} }),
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
