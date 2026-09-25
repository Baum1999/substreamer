/**
 * Live Sync Service - WebSocket-based real-time synchronization
 *
 * Connects to a separate sync server (e.g., music.lenlenhoff.de/livesync/ws)
 * to enable real-time playback synchronization across multiple clients.
 *
 * This service works alongside the existing HTTP-based sync services:
 * - playbackReportService.ts (OpenSubsonic playbackReport extension)
 * - playQueueSyncService.ts (Subsonic savePlayQueue/getPlayQueue)
 *
 * The sync server is expected to:
 * 1. Accept WebSocket connections at /livesync/ws
 * 2. Handle session management (create, join, leave)
 * 3. Broadcast playback state changes to all participants
 * 4. Handle queue synchronization
 */

import { fireAndForget } from '../utils/fireAndForget';
import { playbackSettingsStore } from '../store/playbackSettingsStore';
import { liveSyncStore } from '../store/liveSyncStore';
import { playerStore } from '../store/playerStore';
import type { Child, PlaybackReportState } from './subsonicService';

// Reconnect delays with exponential backoff (in ms)
const RECONNECT_DELAYS = [1000, 2000, 5000, 10000, 30000];
const MAX_RECONNECT_DELAY = 60000;

/**
 * Message types for WebSocket communication
 */
export interface LiveSyncMessage {
  type: string;
  sessionId?: string;
  clientId?: string;
  timestamp: number;
}

export interface RegisterMessage extends LiveSyncMessage {
  type: 'register';
  sessionId: string;
  clientId: string;
  userName: string;
}

export interface PlaybackStateMessage extends LiveSyncMessage {
  type: 'playbackState';
  state: PlaybackReportState;
  trackId: string | null;
  positionMs: number;
  playbackRate: number;
}

export interface QueueUpdateMessage extends LiveSyncMessage {
  type: 'queueUpdate';
  queue: string[];
  currentIndex: number;
  positionMs: number;
}

export interface SessionMessage extends LiveSyncMessage {
  type: 'session';
  action: 'create' | 'join' | 'leave' | 'end';
  sessionId: string;
  hostClientId?: string;
  participantClientIds?: string[];
}

export interface PingMessage extends LiveSyncMessage {
  type: 'ping';
}

export interface PongMessage extends LiveSyncMessage {
  type: 'pong';
}

export type IncomingMessage = 
  | PlaybackStateMessage
  | QueueUpdateMessage
  | SessionMessage
  | PingMessage
  | PongMessage;

export type OutgoingMessage = 
  | RegisterMessage
  | PlaybackStateMessage
  | QueueUpdateMessage
  | SessionMessage
  | PingMessage;

// Global WebSocket instance
let ws: WebSocket | null = null;
let reconnectAttempt = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let pingTimer: ReturnType<typeof setTimeout> | null = null;
let lastPingTime = 0;
let lastPongTime = 0;

/**
 * Generate a unique client ID for this device/session
 */
function generateClientId(): string {
  // Use existing client ID from request if available, or generate new
  const existing = liveSyncStore.getState().clientId;
  if (existing) return existing;
  
  // Generate a random client ID
  const random = Math.random().toString(36).substring(2, 15) + 
                Math.random().toString(36).substring(2, 15);
  return `substreamer-${random}`;
}

/**
 * Get the WebSocket URL for the sync server
 */
function getSyncServerUrl(): string | null {
  const serverInfo = playbackSettingsStore.getState();
  const baseUrl = serverInfo.serverUrl;
  
  if (!baseUrl) return null;
  
  // Replace http:// or https:// with ws:// or wss://
  const wsUrl = baseUrl
    .replace(/^https:/, 'wss:')
    .replace(/^http:/, 'ws:');
  
  // Ensure the path is correct
  const url = new URL(wsUrl);
  return `${url.protocol}//${url.host}/livesync/ws`;
}

/**
 * Handle incoming WebSocket messages
 */
function handleMessage(event: MessageEvent): void {
  try {
    const message: IncomingMessage = JSON.parse(event.data as string);
    const state = liveSyncStore.getState();
    
    switch (message.type) {
      case 'playbackState':
        handlePlaybackStateMessage(message as PlaybackStateMessage);
        break;
      case 'queueUpdate':
        handleQueueUpdateMessage(message as QueueUpdateMessage);
        break;
      case 'session':
        handleSessionMessage(message as SessionMessage);
        break;
      case 'pong':
        lastPongTime = Date.now();
        break;
      case 'ping':
        // Respond to ping
        sendMessage({ type: 'pong', timestamp: Date.now() });
        break;
      default:
        console.warn('[LiveSync] Unknown message type:', message.type);
    }
  } catch (error) {
    console.error('[LiveSync] Error parsing message:', error);
  }
}

/**
 * Handle playback state messages from other clients
 */
function handlePlaybackStateMessage(message: PlaybackStateMessage): void {
  const state = liveSyncStore.getState();
  const playerState = playerStore.getState();
  
  // Only process if we're in the same session and not the sender
  if (!state.sessionId || message.sessionId !== state.sessionId) return;
  if (message.clientId === state.clientId) return;
  
  // Update remote playback state
  liveSyncStore.getState().setRemotePlaybackState({
    clientId: message.clientId,
    state: message.state,
    trackId: message.trackId,
    positionMs: message.positionMs,
    playbackRate: message.playbackRate,
    timestamp: message.timestamp,
  });
}

/**
 * Handle queue update messages from other clients
 */
function handleQueueUpdateMessage(message: QueueUpdateMessage): void {
  const state = liveSyncStore.getState();
  
  // Only process if we're in the same session
  if (!state.sessionId || message.sessionId !== state.sessionId) return;
  
  // Update remote queue state
  liveSyncStore.getState().setRemoteQueue({
    clientId: message.clientId,
    queue: message.queue,
    currentIndex: message.currentIndex,
    positionMs: message.positionMs,
    timestamp: message.timestamp,
  });
}

/**
 * Handle session management messages
 */
function handleSessionMessage(message: SessionMessage): void {
  const state = liveSyncStore.getState();
  
  switch (message.action) {
    case 'create':
      if (message.hostClientId === state.clientId) {
        liveSyncStore.getState().setIsHost(true);
      }
      liveSyncStore.getState().setParticipants(message.participantClientIds || []);
      break;
    case 'join':
      liveSyncStore.getState().setParticipants(message.participantClientIds || []);
      break;
    case 'leave':
    case 'end':
      if (message.clientId === state.clientId) {
        disconnect();
      }
      liveSyncStore.getState().setParticipants(
        (message.participantClientIds || []).filter(id => id !== message.clientId)
      );
      break;
  }
}

/**
 * Send a message through the WebSocket
 */
export function sendMessage(message: OutgoingMessage): void {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    console.warn('[LiveSync] WebSocket not connected, cannot send message');
    return;
  }
  
  try {
    const serialized = JSON.stringify(message);
    ws.send(serialized);
  } catch (error) {
    console.error('[LiveSync] Error sending message:', error);
  }
}

/**
 * Send playback state update to sync server
 */
export function sendPlaybackState(
  state: PlaybackReportState,
  track: Child | null,
  positionMs: number,
  playbackRate: number
): void {
  const syncState = liveSyncStore.getState();
  
  if (!syncState.enabled || !syncState.sessionId) return;
  
  const message: PlaybackStateMessage = {
    type: 'playbackState',
    sessionId: syncState.sessionId,
    clientId: syncState.clientId,
    state,
    trackId: track?.id || null,
    positionMs,
    playbackRate,
    timestamp: Date.now(),
  };
  
  sendMessage(message);
}

/**
 * Send queue update to sync server
 */
export function sendQueueUpdate(
  queue: Child[],
  currentIndex: number,
  positionMs: number
): void {
  const syncState = liveSyncStore.getState();
  
  if (!syncState.enabled || !syncState.sessionId) return;
  
  const message: QueueUpdateMessage = {
    type: 'queueUpdate',
    sessionId: syncState.sessionId,
    clientId: syncState.clientId,
    queue: queue.map(track => track.id),
    currentIndex,
    positionMs,
    timestamp: Date.now(),
  };
  
  sendMessage(message);
}

/**
 * Create a new sync session
 */
export function createSession(): string {
  const clientId = generateClientId();
  const sessionId = generateSessionId();
  
  liveSyncStore.getState().setSession(sessionId, clientId, true);
  
  // Send create session message
  const message: SessionMessage = {
    type: 'session',
    action: 'create',
    sessionId,
    hostClientId: clientId,
    participantClientIds: [clientId],
    timestamp: Date.now(),
  };
  
  sendMessage(message);
  
  return sessionId;
}

/**
 * Join an existing sync session
 */
export function joinSession(sessionId: string): void {
  const clientId = generateClientId();
  
  liveSyncStore.getState().setSession(sessionId, clientId, false);
  
  // Send join session message
  const message: SessionMessage = {
    type: 'session',
    action: 'join',
    sessionId,
    hostClientId: clientId,
    participantClientIds: [clientId],
    timestamp: Date.now(),
  };
  
  sendMessage(message);
  
  // Start WebSocket connection
  connect();
}

/**
 * Leave the current sync session
 */
export function leaveSession(): void {
  const state = liveSyncStore.getState();
  
  if (!state.sessionId) return;
  
  const message: SessionMessage = {
    type: 'session',
    action: 'leave',
    sessionId: state.sessionId,
    clientId: state.clientId,
    timestamp: Date.now(),
  };
  
  sendMessage(message);
  disconnect();
  liveSyncStore.getState().clearSession();
}

/**
 * End the current sync session (host only)
 */
export function endSession(): void {
  const state = liveSyncStore.getState();
  
  if (!state.sessionId || !state.isHost) return;
  
  const message: SessionMessage = {
    type: 'session',
    action: 'end',
    sessionId: state.sessionId,
    clientId: state.clientId,
    timestamp: Date.now(),
  };
  
  sendMessage(message);
  disconnect();
  liveSyncStore.getState().clearSession();
}

/**
 * Generate a unique session ID
 */
export function generateSessionId(): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let result = '';
  for (let i = 0; i < 8; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
}

/**
 * Connect to the sync server WebSocket
 */
export function connect(): void {
  const syncState = liveSyncStore.getState();
  const settingsState = playbackSettingsStore.getState();
  
  // Don't connect if not enabled or no session
  if (!syncState.enabled || !syncState.sessionId) {
    disconnect();
    return;
  }
  
  // Get the sync server URL
  const wsUrl = getSyncServerUrl();
  if (!wsUrl) {
    console.error('[LiveSync] No server URL configured');
    return;
  }
  
  // Reset reconnect attempt counter
  reconnectAttempt = 0;
  
  try {
    console.log('[LiveSync] Connecting to:', wsUrl);
    ws = new WebSocket(wsUrl);
    
    ws.onopen = () => {
      console.log('[LiveSync] Connected to sync server');
      reconnectAttempt = 0;
      liveSyncStore.getState().setConnected(true);
      
      // Register with the server
      sendMessage({
        type: 'register',
        sessionId: syncState.sessionId,
        clientId: syncState.clientId,
        userName: settingsState.username || 'Unknown',
        timestamp: Date.now(),
      });
      
      // Start ping timer
      startPing();
    };
    
    ws.onmessage = handleMessage;
    
    ws.onclose = () => {
      console.log('[LiveSync] Disconnected from sync server');
      liveSyncStore.getState().setConnected(false);
      stopPing();
      scheduleReconnect();
    };
    
    ws.onerror = (error) => {
      console.error('[LiveSync] WebSocket error:', error);
      liveSyncStore.getState().setConnected(false);
    };
  } catch (error) {
    console.error('[LiveSync] Error creating WebSocket:', error);
    liveSyncStore.getState().setConnected(false);
  }
}

/**
 * Disconnect from the sync server
 */
export function disconnect(): void {
  // Clear timers
  stopReconnect();
  stopPing();
  
  // Close WebSocket
  if (ws) {
    ws.close();
    ws = null;
  }
  
  liveSyncStore.getState().setConnected(false);
  console.log('[LiveSync] Disconnected');
}

/**
 * Schedule a reconnection attempt
 */
function scheduleReconnect(): void {
  stopReconnect();
  
  const delay = Math.min(
    RECONNECT_DELAYS[Math.min(reconnectAttempt, RECONNECT_DELAYS.length - 1)],
    MAX_RECONNECT_DELAY
  );
  reconnectAttempt++;
  
  console.log(`[LiveSync] Reconnecting in ${delay}ms (attempt ${reconnectAttempt})`);
  reconnectTimer = setTimeout(connect, delay);
}

/**
 * Stop reconnection attempts
 */
function stopReconnect(): void {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

/**
 * Start sending ping messages
 */
function startPing(): void {
  stopPing();
  lastPingTime = Date.now();
  lastPongTime = Date.now();
  
  // Send ping every 30 seconds
  pingTimer = setInterval(() => {
    lastPingTime = Date.now();
    sendMessage({ type: 'ping', timestamp: Date.now() });
    
    // If no pong received for 60 seconds, consider connection dead
    if (Date.now() - lastPongTime > 60000) {
      console.warn('[LiveSync] No pong received, reconnecting...');
      disconnect();
      connect();
    }
  }, 30000);
}

/**
 * Stop sending ping messages
 */
function stopPing(): void {
  if (pingTimer) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
}

/**
 * Toggle live sync on/off
 */
export function toggleLiveSync(enabled: boolean): void {
  const state = liveSyncStore.getState();
  
  if (enabled && !state.enabled) {
    // Enable live sync
    liveSyncStore.getState().setEnabled(true);
    connect();
  } else if (!enabled && state.enabled) {
    // Disable live sync
    disconnect();
    liveSyncStore.getState().setEnabled(false);
  }
}

/**
 * Check if WebSocket is connected
 */
export function isConnected(): boolean {
  return ws?.readyState === WebSocket.OPEN;
}

/**
 * Get current session info
 */
export function getSessionInfo() {
  return liveSyncStore.getState();
}

/**
 * Initialize live sync service
 */
export function initLiveSyncService(): void {
  // Set up event listeners for player state changes
  // This will be connected in playerService.ts
  console.log('[LiveSync] Service initialized');
}

/**
 * Cleanup live sync service
 */
export function cleanupLiveSyncService(): void {
  disconnect();
  console.log('[LiveSync] Service cleaned up');
}
