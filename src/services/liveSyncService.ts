/**
 * Live Sync Service - WebSocket-Synchronisation nach PROTOCOL.md v1.3
 *
 * Gruppe = Navidrome-User (implizit über die Authentifizierung) mit MEHREREN
 * Play-Sessions: Jede Verbindung abonniert genau eine (persistierte
 * sessionId, Default "default"). Der Owner einer Session sendet heartbeats,
 * alle anderen Abonnenten sind Betrachter/Fernbedienungen und können übernehmen:
 * - implizit: lokales Play während ein anderes Gerät Owner ist
 * - nahtlos (resume): Queue + Position des Owners laden und weiterplayen
 * Zusatzsessions macht man per createSession() auf (Button im Player),
 * mit switchSession() schaltet man — z.B. von einem dritten Gerät — zwischen
 * den Sessions des Users um, um sie getrennt anzuzeigen/zu steuern.
 *
 * Ab v2.2 teilt jedes Gerät außerdem seine sichtbaren Hardware-Ausgabe-
 * routen (routes-Nachricht), damit das RoutePicker dasselbe physische Ziel
 * nur einmal zeigt, egal über welche Peer-Geräte es erreichbar ist.
 *
 * Spieler-Anbindung: playerService registriert seine Steuerfunktionen per
 * registerPlayerControls() (Import-Richtung bewusst nur playerService →
 * hier, kein zirkulärer Import).
 */

import * as ExpoCrypto from 'expo-crypto';
import { Cast, getCastManager } from 'react-native-queue-player';
import type { AudioRoute, CastReceiver, CastRoute } from 'react-native-queue-player';

import { authStore } from '../store/authStore';
import { deviceIdentityStore } from '../store/deviceIdentityStore';
import {
  DEFAULT_SESSION_ID,
  liveSyncStore,
  type HardwareRoute,
  type LiveSyncGroupState,
} from '../store/liveSyncStore';
import { playerStore } from '../store/playerStore';
import { fireAndForget } from '../utils/fireAndForget';
import { audioRouteToHardwareRoute, hardwareRouteKey } from '../utils/hardwareRoutes';
import { getApi, normalizeServerUrl } from './subsonicService';
import type { Child } from './subsonicService';

const HEARTBEAT_INTERVAL_MS = 3000;
const PING_INTERVAL_MS = 30000;
const PONG_TIMEOUT_MS = 60000;
const SUPPRESS_AUTO_TAKEOVER_MS = 800;
const RECONNECT_DELAYS = [1000, 2000, 5000, 10000, 30000];
const MAX_RECONNECT_DELAY = 60000;

/** Steuerfunktionen des Players, von playerService registriert. */
export interface LiveSyncPlayerControls {
  togglePlayPause: () => Promise<void>;
  skipToNext: () => Promise<void>;
  skipToPrevious: () => Promise<void>;
  seekTo: (positionSec: number) => Promise<void>;
  restoreServerQueue: (queue: Child[], index: number, positionSec: number) => Promise<boolean>;
  /** Lautstärke 0..1 setzen/lesen (Fernbedienung, PROTOCOL.md v1.2). */
  setVolume: (volume: number) => Promise<void>;
  getVolume: () => number;
  /** Queue-Fernsteuerung: Track an Index abspielen / hinten anfügen / Index entfernen. */
  skipToTrack: (index: number) => Promise<void>;
  addToQueue: (tracks: Child[]) => Promise<void>;
  removeFromQueue: (index: number) => Promise<void>;
}

let playerControls: LiveSyncPlayerControls | null = null;

// --- Eigene Hardware-Routes (PROTOCOL.md v2.2): lokale Sicht + Teilen ---

let hardwareWatcherDisposers: Array<() => void> = [];
let discoveredReceivers: CastReceiver[] = [];
let activeCastRoute: CastRoute | null = null;
let activeAudioRoute: AudioRoute | null = null;
/** Zuletzt gesendete routes-Liste (JSON) — Dirty-Flag wie lastSentQueueKey. */
let lastSentRoutesKey: string | null = null;

/**
 * Aktuell sichtbare Hardware-Routes: aktive OS-Route + entdeckte Receiver.
 * Eigene Liste verdichten: Die aktive OS-Route kann dasselbe Ziel sein wie
 * ein entdeckter Receiver — gleicher Match-Schlüssel wie beim Empfänger.
 */
function collectHardwareRoutes(): HardwareRoute[] {
  const byKey = new Map<string, HardwareRoute>();
  const push = (route: HardwareRoute): void => {
    const key = hardwareRouteKey(route);
    const existing = byKey.get(key);
    if (existing) existing.isActive = existing.isActive || route.isActive;
    else byKey.set(key, route);
  };
  const audio = audioRouteToHardwareRoute(activeAudioRoute);
  if (audio) push(audio);
  for (const receiver of discoveredReceivers) {
    push({
      name: receiver.name,
      modelName: receiver.modelName,
      protocol: receiver.castProtocol,
      isActive: activeCastRoute?.receiverId === receiver.id,
    });
  }
  return [...byKey.values()];
}

/**
 * routes-Nachricht senden (PROTOCOL.md v2.2). Dirty-Flag verhindert Spam bei
 * periodischen state-Broadcasts; force nach welcome/Device-Wechsel, damit
 * Neu-Beitritte den aktuellen Stand erfahren.
 */
function publishHardwareRoutes(force = false): void {
  if (!isConnected()) return;
  const routes = collectHardwareRoutes();
  const key = JSON.stringify(routes);
  if (!force && key === lastSentRoutesKey) return;
  if (!send({ type: 'routes', routes })) return;
  lastSentRoutesKey = key;
}

/**
 * Passiv die lokale Sicht verfolgen (Push-Events von RNQP, kein Scanning —
 * Discovery läuft nur, während das RoutePickerSheet offen ist, und genau dann
 * melden wir auch die entdeckten Receiver). Idempotent, einmalig registriert.
 */
function ensureHardwareRoutesWatcher(): void {
  if (hardwareWatcherDisposers.length > 0) return;
  try {
    const manager = getCastManager();
    discoveredReceivers = Cast.getReceivers();
    activeCastRoute = Cast.getCurrentRoute();
    activeAudioRoute = manager.getCurrentAudioRoute();
    const receiversSub = Cast.addReceiversListener((receivers) => {
      discoveredReceivers = receivers;
      publishHardwareRoutes();
    });
    const routeSub = Cast.addRouteListener((route) => {
      activeCastRoute = route;
      publishHardwareRoutes();
    });
    const audioUnsub = manager.onAudioRouteChange((route) => {
      activeAudioRoute = route;
      publishHardwareRoutes();
    });
    hardwareWatcherDisposers = [
      () => receiversSub.remove(),
      () => routeSub.remove(),
      audioUnsub,
    ];
  } catch {
    // Cast-Modul nicht verfügbar (kein Natives, z.B. JS-Only-Umgebung) —
    // dann nimmt dieses Gerät am Route-Austausch nicht teil.
  }
}

/** Peer-Routes von Geräten entfernen, die die Session verlassen haben. */
function prunePeerRoutes(devices: { deviceId: string }[]): void {
  liveSyncStore.getState().prunePeerRoutes(devices.map((d) => d.deviceId));
}

let ws: WebSocket | null = null;
let reconnectAttempt = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let pingTimer: ReturnType<typeof setInterval> | null = null;
let lastPongTime = 0;

/** Epoch aus dem letzten welcome/state/granted — Fencing-Token für Takeover. */
let epoch = 0;
let isOwner = false;
/** Bis zu diesem Timestamp keine impliziten Takeovers (remote-initiierte Aktionen). */
let suppressAutoTakeoverUntil = 0;
/** Queue-Darstellung des letzten gesendeten Heartbeats (null = noch nichts gesendet). */
let lastSentQueueKey: string | null = null;
/** Nach Duplikat-Kick (PROTOCOL.md) nicht automatisch neu verbinden. */
let blockedByDuplicateDeviceId = false;
let playerWatcherUnsubscribe: (() => void) | null = null;
/**
 * Warum kommt der nächste welcome: session_create, session_switch oder hello
 * (Reconnect)? Nach create übernimmt laufende lokale Wiedergabe die neue
 * Session; nach switch NICHT (bloßes Ansehen soll keine Ownership klauen);
 * nach hello wie gehabt den stummen Play nachholen.
 */
let sessionWelcomeMode: 'create' | 'switch' | null = null;

/**
 * Subsonic-Credential-Querystring für hello bauen: `u=...&t=...&s=...`
 * (token/salt) bzw. legacy `u=...&p=enc:...`. Das Relay prüft ihn per
 * ping.view gegen seinen eigenen Navidrome — die Server-URL wird nie
 * mitgeschickt (SSRF-Schutz, siehe PROTOCOL.md).
 */
async function buildCredential(): Promise<string | null> {
  const { isLoggedIn, username, password, legacyAuth } = authStore.getState();
  if (!isLoggedIn || !username || !password) return null;

  const u = encodeURIComponent(username);
  if (legacyAuth) {
    const hex = Array.from(password)
      .map((c) => c.charCodeAt(0).toString(16).padStart(2, '0'))
      .join('');
    return `u=${u}&p=enc:${hex}`;
  }

  const randomBytes = await ExpoCrypto.getRandomBytesAsync(12);
  const salt = Array.from(randomBytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  const token = await ExpoCrypto.digestStringAsync(
    ExpoCrypto.CryptoDigestAlgorithm.MD5,
    password + salt,
    { encoding: ExpoCrypto.CryptoEncoding.HEX },
  );
  return `u=${u}&t=${token}&s=${salt}`;
}

/** WebSocket-URL des Relays: gleiche Host wie der Music-Server, Pfad /livesync/ws. */
function getSyncServerUrl(): string | null {
  const { isLoggedIn, serverUrl } = authStore.getState();
  if (!isLoggedIn || !serverUrl) return null;
  const base = normalizeServerUrl(serverUrl);
  return base.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:') + '/livesync/ws';
}

/**
 * Aktuelle Position der Gruppe extrapolieren (PROTOCOL.md: nie das
 * zuletzt broadcastete positionMs direkt anzeigen).
 */
export function extrapolatePositionMs(group: LiveSyncGroupState): number {
  return group.positionMs + (group.isPlaying ? Math.max(0, Date.now() - group.positionServerTs) : 0);
}

function suppressAutoTakeover(): void {
  suppressAutoTakeoverUntil = Date.now() + SUPPRESS_AUTO_TAKEOVER_MS;
}

function setOwnerState(owner: boolean): void {
  isOwner = owner;
  liveSyncStore.getState().setOwner(owner);
  if (!owner) lastSentQueueKey = null;
}

function applyGroupState(group: LiveSyncGroupState): void {
  epoch = group.epoch;
  setOwnerState(group.activeDeviceId === deviceIdentityStore.getState().deviceId);
  liveSyncStore.getState().setGroup(group);
  prunePeerRoutes(group.devices);
  publishHardwareRoutes();
}

/**
 * state-Nachricht: queue/queueIndex/volume sind nur bei Änderung enthalten
 * (Feld abwesend = unverändert, siehe PROTOCOL.md).
 */
function applyStateMessage(msg: Record<string, unknown> & LiveSyncGroupState): void {
  const store = liveSyncStore.getState();
  const previous = store.group;
  const merged: LiveSyncGroupState = {
    sessionId: 'sessionId' in msg ? msg.sessionId : previous?.sessionId,
    activeDeviceId: msg.activeDeviceId,
    epoch: msg.epoch,
    trackId: msg.trackId,
    positionMs: msg.positionMs,
    positionServerTs: msg.positionServerTs,
    isPlaying: msg.isPlaying,
    volume: 'volume' in msg ? msg.volume : previous?.volume ?? null,
    queue: 'queue' in msg ? msg.queue : previous?.queue ?? null,
    queueIndex: 'queueIndex' in msg ? msg.queueIndex : previous?.queueIndex ?? null,
    devices: msg.devices,
  };
  applyGroupState(merged);
}

function send(msg: Record<string, unknown>): boolean {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(msg));
    return true;
  } catch (error) {
    console.error('[LiveSync] Error sending message:', error);
    return false;
  }
}

/** Takeover anfragen. resume=true = Session nahtlos übernehmen. */
export function requestTakeover(options?: { resume?: boolean }): void {
  send({ type: 'takeover_request', epoch, resume: options?.resume === true });
}

/**
 * Session an ein anderes Gerät übergeben (PROTOCOL.md v1.2). Darf jedes
 * verbundene Gerät anfordern — auch unbeteiligt. resume=true = das Ziel lädt
 * Queue + Position und spielt nahtlos weiter.
 */
export function requestHandoff(
  targetDeviceId: string,
  options?: { resume?: boolean },
): void {
  send({
    type: 'handoff_request',
    epoch,
    targetDeviceId,
    resume: options?.resume === true,
  });
}

/** Verfügbare Fernsteuerungs-Aktionen (command → Owner, PROTOCOL.md v1.2). */
export type RemoteCommandAction =
  | 'next'
  | 'pause'
  | 'play'
  | 'previous'
  | 'seek'
  | 'volume'
  | 'play_index'
  | 'add'
  | 'remove';

/**
 * Neue eigene Play-Session aufmachen (PROTOCOL.md v1.3). Das Relay generiert
 * die sessionId und antwortet mit welcome für die neue Session; läuft lokal
 * gerade Wiedergabe, übernimmt sie damit die neue Session (impliziter
 * Takeover im welcome-Handling).
 */
export function createSession(): void {
  sessionWelcomeMode = 'create';
  if (!send({ type: 'session_create' })) sessionWelcomeMode = null;
}

/**
 * Auf eine andere Play-Session des Users umschalten (PROTOCOL.md v1.3), um
 * sie anzusehen, zu steuern oder zu übernehmen. Bloßes Umschalten klaut
 * keine Ownership — erst lokales Play (implizit) oder ein expliziter
 * Takeover/Resume übernimmt die Session.
 */
export function switchSession(sessionId: string): void {
  sessionWelcomeMode = 'switch';
  if (!send({ type: 'session_switch', sessionId })) sessionWelcomeMode = null;
}

/**
 * Fernbefehl an den Owner weiterleiten lassen (PROTOCOL.md: command wird vom
 * Relay an den Owner gereicht, nicht selbst ausgeführt).
 */
export function sendCommand(action: RemoteCommandAction, value?: number | string): void {
  send({ type: 'command', action, value });
}

/**
 * Nahtloser Takeover (PROTOCOL.md v1.1): die grantete Queue per trackId vom
 * eigenen Server laden, an queueIndex/position einsteigen und bei isPlaying
 * weiterplayen. Metadaten holt sich jedes Gerät selbst — das Relay
 * transportiert nur IDs.
 */
async function resumeRemoteSession(msg: {
  trackId: string | null;
  positionMs: number;
  positionServerTs: number;
  isPlaying: boolean;
  queue: string[] | null;
  queueIndex: number | null;
}): Promise<void> {
  if (!playerControls) return;
  const api = getApi();
  if (!api) {
    console.warn('[LiveSync] resume-takeover skipped: no API (offline?)');
    return;
  }

  const trackIds = Array.isArray(msg.queue) && msg.queue.length > 0
    ? msg.queue
    : msg.trackId
      ? [msg.trackId]
      : [];
  if (trackIds.length === 0) return;

  // Position um die Ladezeit extrapoliert, damit die Wiedergabe nicht um die
  // Fetch-Dauer zurückspringt.
  const positionSec =
    Math.max(
      0,
      msg.positionMs + (msg.isPlaying ? Date.now() - msg.positionServerTs : 0),
    ) / 1000;

  const children: Child[] = [];
  const uniqueIds = [...new Set(trackIds)];
  const CHUNK_SIZE = 8;
  for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
    const results = await Promise.allSettled(
      chunk.map(async (id) => {
        const response = await api.getSong({ id });
        return response.status === 'ok' ? response.song : null;
      }),
    );
    for (const result of results) {
      if (result.status === 'fulfilled' && result.value) children.push(result.value);
    }
  }
  if (children.length === 0) {
    console.warn('[LiveSync] resume-takeover failed: songs not found');
    return;
  }

  // Index gegen gescheiterte Single-Fetches absichern: bevorzugt die Position
  // des bekannten trackId in der geladenen Queue.
  let index = 0;
  if (typeof msg.queueIndex === 'number' && msg.queueIndex >= 0 && msg.queueIndex < children.length) {
    index = msg.queueIndex;
  }
  if (msg.trackId) {
    const trackIndex = children.findIndex((child) => child.id === msg.trackId);
    if (trackIndex !== -1) index = trackIndex;
  }

  suppressAutoTakeover();
  const restored = await playerControls.restoreServerQueue(children, index, positionSec);
  if (restored && msg.isPlaying && playerStore.getState().playbackState !== 'playing') {
    suppressAutoTakeover();
    await playerControls.togglePlayPause();
  }
}

/**
 * command_forward: Befehl eines Betrachters ausführen (nur als Owner).
 * Remote-Aktionen dürfen keinen impliziten Takeover nach sich ziehen.
 */
function handleCommandForward(action: string, value?: unknown): void {
  if (!isOwner || !playerControls) return;
  suppressAutoTakeover();
  const { playbackState } = playerStore.getState();
  switch (action) {
    case 'play':
      if (playbackState !== 'playing') {
        fireAndForget(playerControls!.togglePlayPause(), 'livesync-command-play');
      }
      break;
    case 'pause':
      if (playbackState === 'playing') {
        fireAndForget(playerControls!.togglePlayPause(), 'livesync-command-pause');
      }
      break;
    case 'seek':
      if (typeof value === 'number') {
        fireAndForget(playerControls!.seekTo(value / 1000), 'livesync-command-seek');
      }
      break;
    case 'next':
      fireAndForget(playerControls!.skipToNext(), 'livesync-command-next');
      break;
    case 'previous':
      fireAndForget(playerControls!.skipToPrevious(), 'livesync-command-previous');
      break;
    case 'volume':
      if (typeof value === 'number') {
        fireAndForget(playerControls!.setVolume(value), 'livesync-command-volume');
      }
      break;
    case 'play_index':
      if (typeof value === 'number' && value >= 0) {
        fireAndForget(playerControls!.skipToTrack(value), 'livesync-command-play-index');
      }
      break;
    case 'remove':
      if (typeof value === 'number' && value >= 0) {
        fireAndForget(playerControls!.removeFromQueue(value), 'livesync-command-remove');
      }
      break;
    case 'add':
      // Metadaten holt der Owner selbst von seinem Server — das Relay
      // transportiert nur die trackId (PROTOCOL.md).
      if (typeof value === 'string' && value.length > 0) {
        fireAndForget(
          (async () => {
            const api = getApi();
            if (!api) return;
            const response = await api.getSong({ id: value });
            if (response.status === 'ok' && response.song) {
              await playerControls!.addToQueue([response.song]);
            }
          })(),
          'livesync-command-add',
        );
      }
      break;
    default:
      console.warn('[LiveSync] Unknown command action:', action);
  }
}

/**
 * Lokales Play während ein anderes Gerät Owner ist = impliziter
 * Takeover-Wunsch (wie Spotify Connect). Gilt auch nach welcome-Resync
 * (Play wurde gedrückt, während die Verbindung tot war).
 */
function maybeRequestImplicitTakeover(): void {
  if (isOwner) return;
  if (Date.now() < suppressAutoTakeoverUntil) return;
  if (liveSyncStore.getState().connected) requestTakeover();
}

function handleMessage(raw: string): void {
  let msg: any;
  try {
    msg = JSON.parse(raw);
  } catch {
    console.error('[LiveSync] Error parsing message');
    return;
  }

  switch (msg.type) {
    case 'welcome': {
      // welcome kommt auf hello (Reconnect), session_create und session_switch
      // (PROTOCOL.md v1.3) — die sessionId der abonnierten Session übernehmen.
      if (typeof msg.sessionId === 'string') {
        liveSyncStore.getState().setSessionId(msg.sessionId);
      }
      if (Array.isArray(msg.sessions)) {
        liveSyncStore.getState().setSessions(msg.sessions);
      }
      const welcomeMode = sessionWelcomeMode;
      sessionWelcomeMode = null;
      applyGroupState(msg.group as LiveSyncGroupState);
      // Eigene routes nach jedem (Re-)Join frisch senden — das Relay
      // persistiert sie nicht, Neu-Beitritte erfahren sie nur so (v2.2).
      publishHardwareRoutes(true);
      // Wiederaufnahme nach stummem Socket-Tod: Play wurde gedrückt, während
      // die Verbindung tot war — Takeover jetzt nachholen. Gleiches gilt nach
      // session_create: die laufende lokale Wiedergabe füllt die neue Session.
      // Nach session_switch bewusst NICHT (siehe switchSession).
      if (
        playerStore.getState().playbackState === 'playing' &&
        welcomeMode !== 'switch'
      ) {
        maybeRequestImplicitTakeover();
      }
      break;
    }
    case 'state':
      applyStateMessage(msg);
      break;
    case 'sessions': {
      // Übersicht aller Sessions des Users (PROTOCOL.md v1.3), z.B. für die
      // Session-Auswahl eines dritten Geräts.
      if (!Array.isArray(msg.sessions)) break;
      const store = liveSyncStore.getState();
      // Beitritt/Abgang in UNSERER Session: eigene Routes neu senden, damit
      // der Neu-Beitritt den aktuellen Stand sieht (v2.2).
      const sessionDeviceIds = (summaries: unknown[]) =>
        summaries
          .map((s) => s as { sessionId?: string; devices?: { deviceId: string }[] })
          .find((s) => s.sessionId === store.sessionId)
          ?.devices?.map((d) => d.deviceId)
          .sort()
          .join(',');
      const before = sessionDeviceIds(store.sessions);
      const after = sessionDeviceIds(msg.sessions);
      store.setSessions(msg.sessions);
      if (before !== after) publishHardwareRoutes(true);
      break;
    }
    case 'routes':
      // Peer meldet seine sichtbaren Hardware-Routes (PROTOCOL.md v2.2).
      // Letzte Nachricht je Gerät gewinnt; Prune beim nächsten state/welcome.
      if (typeof msg.fromDeviceId === 'string' && Array.isArray(msg.routes)) {
        liveSyncStore.getState().setPeerRoutes(msg.fromDeviceId, msg.routes);
      }
      break;
    case 'takeover_granted': {
      epoch = msg.epoch;
      const wasOwner = isOwner;
      const grantedToSelf = msg.activeDeviceId === deviceIdentityStore.getState().deviceId;
      setOwnerState(grantedToSelf);

      if (!grantedToSelf && wasOwner) {
        // Ein anderes Gerät hat übernommen — sofort stoppen, kein doppeltes Audio.
        if (playerControls) {
          suppressAutoTakeover();
          fireAndForget(
            (async () => {
              if (playerStore.getState().playbackState === 'playing') {
                await playerControls!.togglePlayPause();
              }
            })(),
            'livesync-takeover-pause',
          );
        }
      } else if (grantedToSelf && msg.resume) {
        // Wir haben mit resume angefragt: Session an Position laden und weiterspielen.
        fireAndForget(resumeRemoteSession(msg), 'livesync-resume');
      }
      break;
    }
    case 'takeover_rejected':
      epoch = msg.epoch;
      break;
    case 'command_forward':
      handleCommandForward(msg.action, msg.value);
      break;
    case 'stale':
      setOwnerState(false);
      break;
    case 'pong':
      lastPongTime = Date.now();
      break;
    case 'error':
      console.warn('[LiveSync] Server error:', msg.message);
      if (typeof msg.message === 'string' && msg.message.includes('duplicate device id')) {
        // PROTOCOL.md v1.1: eine neuere Verbindung hat unsere deviceId
        // übernommen. Nicht automatisch neu verbinden — das würde die andere
        // Verbindung kicken und einen Endlos-Pingpong erzeugen.
        blockedByDuplicateDeviceId = true;
        disconnect();
      }
      break;
    default:
      console.warn('[LiveSync] Unknown message type:', msg.type);
  }
}

/** Owner-Heartbeat: Zustand + Queue (nur wenn sie sich geändert hat). */
function sendHeartbeat(): void {
  const { currentTrack, currentTrackIndex, playbackState, position, queue } = playerStore.getState();
  const heartbeat: Record<string, unknown> = {
    type: 'heartbeat',
    epoch,
    trackId: currentTrack?.id ?? null,
    positionMs: Math.max(0, Math.round(position * 1000)),
    isPlaying: playbackState === 'playing',
    // Lautstärke für die Fernbedienungs-Anzeige der Zuschauer (v1.2); immer
    // mitsenden — das Relay leitet es als state-Broadcast weiter.
    volume: playerControls ? playerControls.getVolume() : null,
  };

  const queueKey = JSON.stringify([queue.map((child) => child.id), currentTrackIndex]);
  if (queueKey !== lastSentQueueKey) {
    heartbeat.queue = queue.map((child) => child.id);
    heartbeat.queueIndex = currentTrackIndex;
    lastSentQueueKey = queueKey;
  }
  send(heartbeat);
}

function startTimers(): void {
  stopTimers();
  lastPongTime = Date.now();
  heartbeatTimer = setInterval(() => {
    if (isOwner) sendHeartbeat();
  }, HEARTBEAT_INTERVAL_MS);
  pingTimer = setInterval(() => {
    send({ type: 'ping' });
    if (Date.now() - lastPongTime > PONG_TIMEOUT_MS) {
      console.warn('[LiveSync] No pong received, reconnecting...');
      disconnect();
      scheduleReconnect();
    }
  }, PING_INTERVAL_MS);
}

function stopTimers(): void {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  if (pingTimer) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
}

/**
 * Impliziten Takeover auf lokalem Play beobachten. Als zustandsloser
 * Store-Watcher (nicht pro Verbindung) registriert.
 */
function ensurePlayerWatcher(): void {
  if (playerWatcherUnsubscribe) return;
  playerWatcherUnsubscribe = playerStore.subscribe((state, prev) => {
    if (state.playbackState === 'playing' && prev.playbackState !== 'playing') {
      maybeRequestImplicitTakeover();
    }
  });
}

/**
 * Steuerfunktionen des Players registrieren. Wird von playerService beim
 * initPlayer() aufgerufen (Import-Richtung nur playerService → hier).
 */
export function registerPlayerControls(controls: LiveSyncPlayerControls): void {
  playerControls = controls;
}

/**
 * Verbindung zum Relay aufbauen. Stiller No-op, wenn Live-Sync aus ist oder
 * kein Login vorliegt.
 */
export async function connect(): Promise<void> {
  if (!liveSyncStore.getState().enabled) return;
  if (blockedByDuplicateDeviceId) return;
  const wsUrl = getSyncServerUrl();
  const credential = await buildCredential();
  if (!wsUrl || !credential) {
    // Noch nicht eingeloggt oder Store noch nicht rehydriert (kalter Start) —
    // über den Reconnect-Backoff später erneut versuchen.
    scheduleReconnect();
    return;
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

  const { deviceId, deviceLabel } = deviceIdentityStore.getState();
  reconnectAttempt = 0;

  try {
    console.log('[LiveSync] Connecting to:', wsUrl);
    ws = new WebSocket(wsUrl);

    ws.onopen = () => {
      console.log('[LiveSync] Connected to relay');
      liveSyncStore.getState().setConnected(true);
      lastSentQueueKey = null;
      sessionWelcomeMode = null;
      // sessionId: zuletzt genutzte Session des Geräts (PROTOCOL.md v1.3);
      // kennt das Relay sie nicht mehr, fällt es auf "default" zurück.
      send({
        type: 'hello',
        credential,
        deviceId,
        deviceName: deviceLabel,
        sessionId: liveSyncStore.getState().sessionId,
      });
      startTimers();
    };

    ws.onmessage = (event) => handleMessage(event.data as string);
    ws.onclose = () => {
      console.log('[LiveSync] Disconnected from relay');
      liveSyncStore.getState().setConnected(false);
      stopTimers();
      ws = null;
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

/** Verbindung trennen und Neuverbindung stoppen. */
export function disconnect(): void {
  stopReconnect();
  stopTimers();
  if (ws) {
    ws.onclose = null;
    ws.close();
    ws = null;
  }
  liveSyncStore.getState().setConnected(false);
  liveSyncStore.getState().clearPeerRoutes();
  lastSentRoutesKey = null;
}

function scheduleReconnect(): void {
  stopReconnect();
  if (blockedByDuplicateDeviceId) return;
  if (!liveSyncStore.getState().enabled) return;

  const delay = Math.min(
    RECONNECT_DELAYS[Math.min(reconnectAttempt, RECONNECT_DELAYS.length - 1)],
    MAX_RECONNECT_DELAY,
  );
  reconnectAttempt++;
  console.log(`[LiveSync] Reconnecting in ${delay}ms (attempt ${reconnectAttempt})`);
  reconnectTimer = setTimeout(() => {
    void connect();
  }, delay);
}

function stopReconnect(): void {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

/** Live-Sync ein-/ausschalten. */
export function toggleLiveSync(enabled: boolean): void {
  liveSyncStore.getState().setEnabled(enabled);
  if (enabled) {
    blockedByDuplicateDeviceId = false;
    ensurePlayerWatcher();
    void connect();
  } else {
    setOwnerState(false);
    disconnect();
  }
}

/** Zum Prüfen in Tests/UI: Socket offen? */
export function isConnected(): boolean {
  return ws?.readyState === WebSocket.OPEN;
}

/** Service initialisieren (vom Bootstrap beim App-Start aufgerufen). */
export function initLiveSyncService(): void {
  ensurePlayerWatcher();
  ensureHardwareRoutesWatcher();
  if (liveSyncStore.getState().enabled) {
    void connect();
  }
}

/** Aufräumen (App-Ende/Tests). */
export function cleanupLiveSyncService(): void {
  disconnect();
  if (playerWatcherUnsubscribe) {
    playerWatcherUnsubscribe();
    playerWatcherUnsubscribe = null;
  }
  for (const dispose of hardwareWatcherDisposers) dispose();
  hardwareWatcherDisposers = [];
  setOwnerState(false);
  console.log('[LiveSync] Service cleaned up');
}
