/**
 * Live Sync Store - Zustand für Echtzeit-Synchronisation
 *
 * Verwaltet:
 * - Session-Informationen (ID, Client-ID, Host-Status)
 * - Verbindungstatus zum Sync-Server
 * - Teilnehmerliste
 * - Remote-Playback-Zustand anderer Clients
 * - Remote-Queue-Zustand
 */

import { create } from 'zustand';
import type { PlaybackReportState } from '../services/subsonicService';

interface RemotePlaybackState {
  clientId: string;
  state: PlaybackReportState;
  trackId: string | null;
  positionMs: number;
  playbackRate: number;
  timestamp: number;
}

interface RemoteQueueState {
  clientId: string;
  queue: string[];
  currentIndex: number;
  positionMs: number;
  timestamp: number;
}

interface LiveSyncState {
  // Einstellungen
  enabled: boolean;
  
  // Verbindung
  connected: boolean;
  serverUrl: string | null;
  
  // Session
  sessionId: string | null;
  clientId: string | null;
  isHost: boolean;
  
  // Teilnehmer
  participants: string[];
  
  // Remote-Zustände (von anderen Clients)
  remotePlaybackStates: Map<string, RemotePlaybackState>;
  remoteQueueStates: Map<string, RemoteQueueState>;
  
  // UI-Zustand
  showSessionModal: boolean;
  showJoinModal: boolean;
  joinSessionId: string;
  
  // Actions
  setEnabled: (enabled: boolean) => void;
  setConnected: (connected: boolean) => void;
  setServerUrl: (url: string | null) => void;
  setSession: (sessionId: string, clientId: string, isHost: boolean) => void;
  clearSession: () => void;
  setIsHost: (isHost: boolean) => void;
  setParticipants: (participants: string[]) => void;
  addParticipant: (clientId: string) => void;
  removeParticipant: (clientId: string) => void;
  setRemotePlaybackState: (state: RemotePlaybackState) => void;
  clearRemotePlaybackState: (clientId: string) => void;
  setRemoteQueue: (state: RemoteQueueState) => void;
  clearRemoteQueue: (clientId: string) => void;
  setShowSessionModal: (show: boolean) => void;
  setShowJoinModal: (show: boolean) => void;
  setJoinSessionId: (sessionId: string) => void;
  reset: () => void;
}

const initialState: Omit<LiveSyncState, keyof Omit<LiveSyncState, 'reset'>> = {
  // Einstellungen
  enabled: false,
  
  // Verbindung
  connected: false,
  serverUrl: null,
  
  // Session
  sessionId: null,
  clientId: null,
  isHost: false,
  
  // Teilnehmer
  participants: [],
  
  // Remote-Zustände
  remotePlaybackStates: new Map(),
  remoteQueueStates: new Map(),
  
  // UI-Zustand
  showSessionModal: false,
  showJoinModal: false,
  joinSessionId: '',
};

const useLiveSyncStore = create<LiveSyncState>()((set, get) => ({
  ...initialState,
  
  setEnabled: (enabled) => {
    set({ enabled });
    if (!enabled) {
      // Bei Deaktivierung alles zurücksetzen
      get().clearSession();
    }
  },
  
  setConnected: (connected) => {
    set({ connected });
  },
  
  setServerUrl: (serverUrl) => {
    set({ serverUrl });
  },
  
  setSession: (sessionId, clientId, isHost) => {
    set({
      sessionId,
      clientId,
      isHost,
      participants: isHost ? [clientId] : get().participants,
    });
  },
  
  clearSession: () => {
    set({
      sessionId: null,
      clientId: null,
      isHost: false,
      participants: [],
      remotePlaybackStates: new Map(),
      remoteQueueStates: new Map(),
    });
  },
  
  setIsHost: (isHost) => {
    set({ isHost });
  },
  
  setParticipants: (participants) => {
    set({ participants });
  },
  
  addParticipant: (clientId) => {
    const participants = get().participants;
    if (!participants.includes(clientId)) {
      set({ participants: [...participants, clientId] });
    }
  },
  
  removeParticipant: (clientId) => {
    set({ 
      participants: get().participants.filter(id => id !== clientId) 
    });
  },
  
  setRemotePlaybackState: (state) => {
    set((prev) => {
      const newMap = new Map(prev.remotePlaybackStates);
      newMap.set(state.clientId, state);
      return { remotePlaybackStates: newMap };
    });
  },
  
  clearRemotePlaybackState: (clientId) => {
    set((prev) => {
      const newMap = new Map(prev.remotePlaybackStates);
      newMap.delete(clientId);
      return { remotePlaybackStates: newMap };
    });
  },
  
  setRemoteQueue: (state) => {
    set((prev) => {
      const newMap = new Map(prev.remoteQueueStates);
      newMap.set(state.clientId, state);
      return { remoteQueueStates: newMap };
    });
  },
  
  clearRemoteQueue: (clientId) => {
    set((prev) => {
      const newMap = new Map(prev.remoteQueueStates);
      newMap.delete(clientId);
      return { remoteQueueStates: newMap };
    });
  },
  
  setShowSessionModal: (show) => {
    set({ showSessionModal: show });
  },
  
  setShowJoinModal: (show) => {
    set({ showJoinModal: show });
  },
  
  setJoinSessionId: (sessionId) => {
    set({ joinSessionId: sessionId });
  },
  
  reset: () => {
    set(initialState);
  },
}));

export const liveSyncStore = useLiveSyncStore;

// Selektoren für bequemen Zugriff
export const useLiveSyncEnabled = () => 
  useLiveSyncStore((state) => state.enabled);

export const useLiveSyncConnected = () => 
  useLiveSyncStore((state) => state.connected);

export const useLiveSyncSessionId = () => 
  useLiveSyncStore((state) => state.sessionId);

export const useLiveSyncIsHost = () => 
  useLiveSyncStore((state) => state.isHost);

export const useLiveSyncParticipants = () => 
  useLiveSyncStore((state) => state.participants);

export const useLiveSyncRemotePlaybackStates = () => 
  useLiveSyncStore((state) => state.remotePlaybackStates);

export const useLiveSyncRemoteQueueStates = () => 
  useLiveSyncStore((state) => state.remoteQueueStates);

// Helper-Funktionen
export const getSessionParticipantCount = (): number => {
  const participants = liveSyncStore.getState().participants;
  return participants.length;
};

export const getRemotePlaybackState = (clientId: string) => {
  return liveSyncStore.getState().remotePlaybackStates.get(clientId);
};

export const getRemoteQueueState = (clientId: string) => {
  return liveSyncStore.getState().remoteQueueStates.get(clientId);
};
