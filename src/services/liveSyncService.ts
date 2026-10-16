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
 * Hardware-Failover: Verliert der Session-Owner sein geteiltes Ausgabeziel
 * D komplett (Cast-Session networkLoss, OS-Route extern→lokal), fragt er vor
 * dem Pausieren die Session-Peers per signal-Probe, wer D erreichen kann —
 * der beste Kandidat (Erreichbarkeit vor Akku, Entscheidung in
 * utils/hwFailover.ts) übernimmt nahtlos und verbindet D selbst. Ein Gerät
 * mit niedrigem Akku gibt die Session proaktiv ab (Regel 2, Auto-Handoff).
 *
 * P2P-Data-Plane (v1.3, wie in Feishin): Kommandos und State laufen bevorzugt
 * direkt zwischen den Geräten über WebRTC DataChannels (liveSyncMesh.ts);
 * das Relay macht nur Auth, Epoch-Arbitrierung, Signaling und Fallback. Ohne
 * natives WebRTC-Modul bleibt alles beim Relay-Weg wie vor v1.3.
 *
 * Spieler-Anbindung: playerService registriert seine Steuerfunktionen per
 * registerPlayerControls() (Import-Richtung bewusst nur playerService →
 * hier, kein zirkulärer Import).
 */

import * as Battery from 'expo-battery';
import * as ExpoCrypto from 'expo-crypto';
import { Cast, getCastManager } from 'react-native-queue-player';
import type { AudioRoute, CastReceiver, CastRoute } from 'react-native-queue-player';

import { authStore } from '../store/authStore';
import { deviceIdentityStore, getOrCreateDeviceSecret } from '../store/deviceIdentityStore';
import {
  DEFAULT_SESSION_ID,
  liveSyncStore,
  type HardwareRoute,
  type LiveSyncGroupState,
} from '../store/liveSyncStore';
import { playbackToastStore } from '../store/playbackToastStore';
import { playerStore } from '../store/playerStore';
import i18n from '../i18n/i18n';
import { fireAndForget } from '../utils/fireAndForget';
import {
  HW_FAILOVER_PROBE_KIND,
  HW_FAILOVER_PROBE_RESPONSE_KIND,
  LOW_BATTERY_LEVEL,
  chooseHwFailoverCandidate,
  normalizeHwFailoverBattery,
  type HwFailoverBattery,
  type HwFailoverRoute,
} from '../utils/hwFailover';
import { audioRouteToHardwareRoute, hardwareRouteKey } from '../utils/hardwareRoutes';
import { LivesyncMesh, type MeshMessageEvent } from './liveSyncMesh';
import { MAX_PLAY_TRACKS_QUEUE, parseMeshMessage } from './liveSyncValidate';
import { getApi, normalizeServerUrl } from './subsonicService';
import type { Child } from './subsonicService';
import { withTimeout } from '../utils/withTimeout';

const HEARTBEAT_INTERVAL_MS = 3000;
const PING_INTERVAL_MS = 30000;
const PONG_TIMEOUT_MS = 60000;
const SUPPRESS_AUTO_TAKEOVER_MS = 800;
const RECONNECT_DELAYS = [1000, 2000, 5000, 10000, 30000];
const MAX_RECONNECT_DELAY = 60000;
/** Hardware-Failover: wie lange der Owner auf Probe-Antworten wartet. */
const HW_PROBE_TIMEOUT_MS = 5000;
/** Hardware-Failover: wie lange ein Peer für die On-Demand-Discovery wartet. */
const HW_PEER_DISCOVERY_WAIT_MS = 2000;
/** Hardware-Failover: Timeout für den Connect des Übernehmers zu D. */
const HW_ACCEPT_CONNECT_TIMEOUT_MS = 10000;
/** Hardware-Failover: wie lange eine positive Probe-Antwort als Akzeptanz-Kontext gilt. */
const HW_ACCEPT_VALIDITY_MS = 60000;
/** Hardware-Failover: Nachlauf-Sperre gegen Flapping. */
const HW_FAILOVER_COOLDOWN_MS = 15000;
/** Hardware-Failover: Route darf auch dann noch als "verloren beim Spielen" zählen, wenn der OS-Verlust die Wiedergabe schon pausiert hat. */
const HW_LOSS_PLAYING_WINDOW_MS = 10000;
/** P2P-Weg (PROTOCOL.md v1.3): State on-change + alle 500ms direkt an die Peers, */
const P2P_STATE_INTERVAL_MS = 500;
/** P2P-Weg: Uhren-Offset zum Owner periodisch schätzen (RTT/2-Methode). */
const P2P_CLOCK_SYNC_INTERVAL_MS = 10000;
/** P2P-Weg: größte plausible clock_ping-RTT — darüber ist die Schätzung unbrauchbar. */
const MAX_CLOCK_RTT_MS = 5000;
/** Protokollversion, die dieser Client spricht (PROTOCOL.md v2.0, hello-Pflichtfeld). */
const PROTOCOL_VERSION = 2;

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
 * Verschwindet die aktive geteilte Route, läuft hier zusätzlich der
 * Hardware-Failover-Anstoß (handleSharedRouteLost).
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
      // Cast-Verlust wird bewusst NICHT hier erkannt: extern→lokal feuert auch
      // bei bewusstem Disconnect, und der Grund steht nur im sessionDied-Event.
      // OS-Routen (Bluetooth) haben kein sessionDied — sie laufen über den
      // audioRouteChange-Listener unten.
    });
    const sessionDiedSub = Cast.addSessionDiedListener((event) => {
      // Nur ein Verlust löst den Failover aus — bewusstes Trennen
      // (userDisconnect) oder ein vom Nutzer gesteuerter Diebstahl der Route
      // (stolen) sollen die Session nicht weiterschieben.
      if (event.reason !== 'networkLoss') return;
      const lost = castRouteToHardwareRoute(activeCastRoute);
      if (lost) handleSharedRouteLost(lost);
    });
    const audioUnsub = manager.onAudioRouteChange((route) => {
      const previous = activeAudioRoute;
      activeAudioRoute = route;
      publishHardwareRoutes();
      const lost = audioRouteToHardwareRoute(previous);
      // Extern → extern ist ein Zielwechsel, kein Verlust: nur wenn die neue
      // Route kein geteiltes Ziel mehr ist, gilt D als verloren.
      if (lost && !audioRouteToHardwareRoute(route)) handleSharedRouteLost(lost);
    });
    hardwareWatcherDisposers = [
      () => receiversSub.remove(),
      () => routeSub.remove(),
      () => sessionDiedSub.remove(),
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

// --- Hardware-Failover: Owner verliert das gemeinsame Ausgabeziel D ---

/**
 * Aktive Cast-Route als HardwareRoute, wenn sie ein geteiltes Ziel ist.
 * modelName kommt aus der Discovery (Receiver-Id → Modell), nicht aus der
 * Route selbst — dieselben Felder wie bei der routes-Nachricht.
 */
function castRouteToHardwareRoute(route: CastRoute | null): HardwareRoute | null {
  if (!route || route.castProtocol === 'local' || route.receiverId === '') return null;
  const receiver = discoveredReceivers.find((r) => r.id === route.receiverId);
  return {
    name: route.name,
    modelName: receiver?.modelName ?? '',
    protocol: route.castProtocol,
    isActive: true,
  };
}

/** Aktuell aktives geteiltes Ausgabeziel dieses Geräts (OS- oder Cast-Route). */
function currentSharedRoute(): HardwareRoute | null {
  return (
    audioRouteToHardwareRoute(activeAudioRoute) ??
    castRouteToHardwareRoute(activeCastRoute)
  );
}

/** Letzter Zeitpunkt, zu dem die Wiedergabe lief (für das Verlust-Fenster). */
let lastPlayingAt = 0;
let hwFailoverCooldownUntil = 0;
/** Laufende Probe des Owners: wer kann das verlorene D erreichen? */
let activeProbe: {
  requestId: string;
  route: HardwareRoute;
  /** Was passiert, wenn kein Peer D erreichen kann: pausieren oder Auto-Handoff. */
  fallback: 'pause' | 'auto-handoff';
  responses: Map<string, { reachable: 'active' | 'visible' | 'no'; battery: HwFailoverBattery }>;
  timer: ReturnType<typeof setTimeout>;
} | null = null;
/**
 * Eigene letzte positive Probe-Antwort: Akzeptanz-Kontext — beim passenden
 * takeover_granted wird D erst selbst verbunden und erst dann fortgesetzt.
 */
let pendingHwAccept: {
  route: HwFailoverRoute;
  /** receiverId der eigenen Discovery (null = OS-verwaltete Route, kein App-Connect nötig). */
  receiverId: string | null;
  expiresAt: number;
} | null = null;

function clearHwFailoverState(): void {
  if (activeProbe) {
    clearTimeout(activeProbe.timer);
    activeProbe = null;
  }
  pendingHwAccept = null;
}

/** Akku-Zustand dieses Geräts für Probe-Antworten (null = nicht verfügbar). */
async function readHwFailoverBattery(): Promise<HwFailoverBattery> {
  try {
    const power = await Battery.getPowerStateAsync();
    const level =
      typeof power.batteryLevel === 'number' &&
      power.batteryLevel >= 0 &&
      power.batteryLevel <= 1
        ? power.batteryLevel
        : null;
    const charging =
      power.batteryState === Battery.BatteryState.CHARGING ||
      power.batteryState === Battery.BatteryState.FULL;
    return { level, charging };
  } catch {
    return { level: null, charging: false };
  }
}

/** Wiedergabe pausieren, falls sie läuft (Fallback, wenn kein Peer D erreicht). */
async function pauseIfPlaying(): Promise<void> {
  if (playerControls && playerStore.getState().playbackState === 'playing') {
    await playerControls.togglePlayPause();
  }
}

/**
 * Geteilte externe Route ist verschwunden (Owner-Sicht). Löst die Probe aus,
 * wenn dieses Gerät Session-Owner ist, verbunden ist und (gerade noch) spielte.
 */
function handleSharedRouteLost(route: HardwareRoute): void {
  if (!isOwner) return;
  if (!liveSyncStore.getState().connected) return;
  if (activeProbe) return;
  const now = Date.now();
  if (now < hwFailoverCooldownUntil) return;
  if (
    playerStore.getState().playbackState !== 'playing' &&
    now - lastPlayingAt > HW_LOSS_PLAYING_WINDOW_MS
  ) {
    return;
  }
  startHwFailoverProbe(route, 'pause');
}

function startHwFailoverProbe(
  route: HardwareRoute,
  fallback: 'pause' | 'auto-handoff',
): void {
  const ownDeviceId = deviceIdentityStore.getState().deviceId;
  const peers = (liveSyncStore.getState().group?.devices ?? []).filter(
    (d) => d.deviceId !== ownDeviceId,
  );
  if (peers.length === 0) {
    if (fallback === 'pause') {
      fireAndForget(pauseIfPlaying(), 'livesync-hw-failover-pause');
    }
    return;
  }
  const requestId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  activeProbe = {
    requestId,
    route,
    fallback,
    responses: new Map(),
    timer: setTimeout(finishHwFailoverProbe, HW_PROBE_TIMEOUT_MS),
  };
  console.log('[LiveSync] Hardware target lost, probing peers for:', route.name);
  for (const peer of peers) {
    send({
      type: 'signal',
      toDeviceId: peer.deviceId,
      payload: {
        kind: HW_FAILOVER_PROBE_KIND,
        requestId,
        route: { name: route.name, modelName: route.modelName, protocol: route.protocol },
      },
    });
  }
}

/** Probe-Deadline: Entscheidung über die bisher eingetroffenen Antworten. */
function finishHwFailoverProbe(): void {
  const probe = activeProbe;
  if (!probe) return;
  clearHwFailoverState();
  hwFailoverCooldownUntil = Date.now() + HW_FAILOVER_COOLDOWN_MS;
  const candidates = [...probe.responses.entries()].map(([deviceId, response]) => ({
    deviceId,
    reachable: response.reachable,
    battery: response.battery,
  }));
  const best = chooseHwFailoverCandidate(candidates);
  if (best) {
    console.log('[LiveSync] Handing session over to peer:', best.deviceId);
    requestHandoff(best.deviceId, { resume: true });
  } else if (probe.fallback === 'pause') {
    fireAndForget(pauseIfPlaying(), 'livesync-hw-failover-pause');
  } else {
    // Regel 2 ohne D-erreichbaren Peer: Session über Auto-Handoff retten
    // (PROTOCOL.md v2.1, das Relay wählt den Abonnenten mit neuestem lastSeen).
    console.log('[LiveSync] No peer reaches the target, auto-handoff');
    requestHandoff(null, { resume: true });
  }
}

/** Probe-Antwort eines Peers einsammeln (Owner-Seite). */
function handleHwFailoverProbeResponse(fromDeviceId: string, payload: Record<string, unknown>): void {
  if (!activeProbe) return;
  if (payload.requestId !== activeProbe.requestId) return;
  if (fromDeviceId === deviceIdentityStore.getState().deviceId) return;
  const reachable = payload.reachable;
  if (reachable !== 'active' && reachable !== 'visible' && reachable !== 'no') return;
  activeProbe.responses.set(fromDeviceId, {
    reachable,
    battery: normalizeHwFailoverBattery(payload.battery),
  });
}

/**
 * Probe eines Owners beantworten (Peer-Seite): Kann dieses Gerät D erreichen?
 * 'active' = D ist die eigene aktive Route; 'visible' = D in der (On-Demand-)
 * Discovery gefunden und per Cast.connect erreichbar; sonst 'no'.
 */
async function handleHwFailoverProbe(fromDeviceId: string, payload: Record<string, unknown>): Promise<void> {
  if (typeof fromDeviceId !== 'string' || fromDeviceId.length === 0) return;
  if (fromDeviceId === deviceIdentityStore.getState().deviceId) return;
  const route = payload.route as HwFailoverRoute | undefined;
  if (
    !payload.requestId ||
    !route ||
    typeof route.name !== 'string' ||
    typeof route.protocol !== 'string'
  ) {
    return;
  }
  const key = hardwareRouteKey(route);
  const lastKnownBattery = await readHwFailoverBattery();
  const reply = (reachable: 'active' | 'visible' | 'no'): void => {
    send({
      type: 'signal',
      toDeviceId: fromDeviceId,
      payload: {
        kind: HW_FAILOVER_PROBE_RESPONSE_KIND,
        requestId: payload.requestId,
        reachable,
        battery: lastKnownBattery,
      },
    });
  };

  const ownAudio = audioRouteToHardwareRoute(activeAudioRoute);
  if (ownAudio && hardwareRouteKey(ownAudio) === key) {
    reply('active');
    return;
  }
  const ownCast = castRouteToHardwareRoute(activeCastRoute);
  if (ownCast && hardwareRouteKey(ownCast) === key) {
    pendingHwAccept = {
      route,
      receiverId: activeCastRoute!.receiverId,
      expiresAt: Date.now() + HW_ACCEPT_VALIDITY_MS,
    };
    reply('active');
    return;
  }
  if (isCastProtocol(route.protocol)) {
    const receiverId = await findReceiverByRouteKey(key);
    if (receiverId) {
      pendingHwAccept = {
        route,
        receiverId,
        expiresAt: Date.now() + HW_ACCEPT_VALIDITY_MS,
      };
      reply('visible');
    } else {
      reply('no');
    }
  } else {
    // OS-verwaltet (Bluetooth): App kann nicht selbst verbinden — nur die
    // aktive Route zählt, sonst unerreichbar.
    reply('no');
  }
}

/** Protokoll, für das die App selbst verbinden kann (Cast-Discovery). */
function isCastProtocol(protocol: string): boolean {
  return (
    protocol === 'airplay' ||
    protocol === 'chromecast' ||
    protocol === 'dlna' ||
    protocol === 'sonos'
  );
}

/**
 * ReceiverId für ein Ziel per Discovery finden. Discovery läuft normalerweise
 * nur, während das RoutePickerSheet offen ist — deshalb hier On-Demand-Scanning
 * (nur starten/stoppen, wenn nicht schon gescannt wird).
 */
async function findReceiverByRouteKey(key: string): Promise<string | null> {
  const match = (): CastReceiver | undefined =>
    Cast.getReceivers().find((receiver) =>
      hardwareRouteKey({
        name: receiver.name,
        modelName: receiver.modelName,
        protocol: receiver.castProtocol,
      }) === key,
    );
  const direct = match();
  if (direct) return direct.id;
  let started = false;
  try {
    if (!Cast.isDiscovering()) {
      await Cast.startDiscovery();
      started = true;
    }
    const deadline = Date.now() + HW_PEER_DISCOVERY_WAIT_MS;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      const found = match();
      if (found) return found.id;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (started) {
      Cast.stopDiscovery().catch(() => {
        // Scannen war eh nur für die Probe gestartet — Ignorierfehler harmlos.
      });
    }
  }
}

/**
 * takeover_granted für eine Hardware-Failover-Übernahme: D selbst erreichen
 * (aktiv oder per Connect) und erst dann die Session fortsetzen. Schlägt das
 * fehl, bleibt dieses Gerät Owner ohne Ton — es spielt nichts Ungewolltes.
 */
async function resumeHwFailoverGrant(
  accept: { route: HwFailoverRoute; receiverId: string | null },
  msg: Parameters<typeof resumeRemoteSession>[0],
): Promise<void> {
  const key = hardwareRouteKey(accept.route);
  const ownAudio = audioRouteToHardwareRoute(activeAudioRoute);
  if (ownAudio && hardwareRouteKey(ownAudio) === key) {
    await resumeRemoteSession(msg);
    return;
  }
  const ownCast = castRouteToHardwareRoute(activeCastRoute);
  if (ownCast && hardwareRouteKey(ownCast) === key) {
    await resumeRemoteSession(msg);
    return;
  }
  if (!accept.receiverId) {
    console.warn('[LiveSync] HW failover grant declined: target route gone');
    return;
  }
  try {
    const connected = await withTimeout(
      () => Cast.connect(accept.receiverId!),
      HW_ACCEPT_CONNECT_TIMEOUT_MS,
    );
    if (connected === 'timeout') {
      console.warn('[LiveSync] HW failover grant declined: connect timeout');
      return;
    }
    await resumeRemoteSession(msg);
  } catch (error) {
    console.warn('[LiveSync] HW failover grant declined: connect failed:', error);
  }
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
/**
 * Nach Duplikat-Kick oder Geräte-Secret-Mismatch (PROTOCOL.md) nicht
 * automatisch neu verbinden - beides ein Identitätskonflikt um dieselbe
 * deviceId, den ein Reconnect nicht von selbst löst.
 */
let blockedByDeviceConflict = false;
let playerWatcherUnsubscribe: (() => void) | null = null;
/**
 * Warum kommt der nächste welcome: session_create, session_switch oder hello
 * (Reconnect)? Nach create übernimmt laufende lokale Wiedergabe die neue
 * Session; nach switch NICHT (bloßes Ansehen soll keine Ownership klauen);
 * nach hello wie gehabt den stummen Play nachholen.
 */
let sessionWelcomeMode: 'create' | 'switch' | null = null;

// --- P2P-Data-Plane (PROTOCOL.md v1.3): WebRTC-Mesh über DataChannels ---

/**
 * WebRTC-Mesh — überlebt Relay-Reconnects (ein Mesh pro App-Lauf), Signaling
 * läuft immer über die jeweils aktuelle WebSocket. null, solange kein
 * natives WebRTC-Modul verfügbar ist (Expo Go / JS-Only-Umgebung): Dann
 * bleibt alles beim Relay-Weg.
 */
let mesh: LivesyncMesh | null = null;
/** Gespielter Uhren-Offset zum Owner (Owner-Uhr minus eigene Uhr), für die Positions-Extrapolation von P2P-State (positionTs = Sender-Uhr). */
let clockOffsetMs = 0;
/** Letzter ausgesendeter clock_ping; nur die passende Antwort zählt. */
let pendingClockPing: { deviceId: string; t0: number } | null = null;
/** Queue-Darstellung des letzten P2P-State-Broadcasts — eigenes Dirty-Flag, das des Relay-Wegs wird nicht konsumiert (und umgekehrt). */
let lastSentP2PQueueKey: string | null = null;
let p2pStateTimer: ReturnType<typeof setInterval> | null = null;
let clockSyncTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Mesh anlegen (idempotent). Ohne natives WebRTC bleibt mesh null — jeder
 * P2P-Versuch fällt dann auf den Relay-Weg zurück.
 */
function ensureMesh(): void {
  if (mesh) return;
  mesh = LivesyncMesh.create({
    localDeviceId: deviceIdentityStore.getState().deviceId,
    onMessage: handleMeshMessage,
    onPeerOpen: () => {
      // Neuer Peer hat offene Kanäle: einmal die volle Queue nachschicken,
      // damit spät beigetretene Betrachter sie haben.
      lastSentP2PQueueKey = null;
    },
    onSignal: (toDeviceId, payload) => {
      send({ type: 'signal', toDeviceId, payload });
    },
  });
}

/**
 * P2P-Nachricht über einen DataChannel (PROTOCOL.md v1.3). Peers sind nicht
 * vertrauenswürdig: parseMeshMessage prüft gegen ein festes Schema, alles
 * Unbekannte wird verworfen.
 */
function handleMeshMessage({ data, fromDeviceId }: MeshMessageEvent): void {
  const msg = parseMeshMessage(data);
  if (!msg) return;

  switch (msg.type) {
    case 'clock_ping':
      // Nur der Owner beantwortet Uhrzeit-Anfragen von Betrachtern.
      if (!isOwner) return;
      mesh?.send(fromDeviceId, 'command', {
        t0: msg.t0,
        t1: Date.now(),
        type: 'clock_pong',
      });
      return;
    case 'clock_pong': {
      // Nur die Antwort auf unseren eigenen ausstehenden Ping, nur vom
      // Owner, nur mit plausibler RTT.
      const owner = liveSyncStore.getState().group?.activeDeviceId ?? null;
      const pending = pendingClockPing;
      if (
        !pending ||
        pending.deviceId !== fromDeviceId ||
        pending.t0 !== msg.t0 ||
        fromDeviceId !== owner
      ) {
        return;
      }
      pendingClockPing = null;
      const rtt = Date.now() - msg.t0;
      if (rtt < 0 || rtt > MAX_CLOCK_RTT_MS) return;
      const offset = msg.t1 + rtt / 2 - Date.now();
      clockOffsetMs = clockOffsetMs === 0 ? offset : (clockOffsetMs + offset) / 2;
      return;
    }
    case 'command':
      // Kommando-Ausführung auf dem Owner — identisch für Relay-Weg
      // (command_forward) und P2P-Weg (command via DataChannel).
      if (msg.action === 'play_tracks') {
        handleCommandForward(msg.action, undefined, msg.queue, msg.queueIndex);
      } else {
        handleCommandForward(msg.action, msg.value);
      }
      return;
    case 'state':
      // Epoch/Owner entscheidet zentral das Relay (Split-Brain-Schutz,
      // PROTOCOL.md). P2P-State darf sie NICHT setzen, sonst könnte ein
      // Peer sich per state zum Owner erklären oder die epoch hochtreiben.
      // Er wird validiert (parseMeshMessage) und sonst ignoriert — die
      // Betrachter-UI läuft weiter auf den Relay-State-Broadcasts.
      return;
  }
}

/** Mesh sauber abbauen (Live-Sync aus / App-Ende). */
function closeMesh(): void {
  mesh?.close();
  mesh = null;
  pendingClockPing = null;
  lastSentP2PQueueKey = null;
}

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
  // Geräteliste an den WebRTC-Mesh angleichen (PROTOCOL.md v1.3): Neue
  // Peers bauen eine Direktverbindung auf, weggegangene werden abgebaut.
  mesh?.setPeers(group.devices.map((d) => d.deviceId));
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
 * Queue + Position und spielt nahtlos weiter. Ohne targetDeviceId (v2.1)
 * wählt das Relay das Ziel selbst (Auto-Handoff, neuester lastSeen).
 */
export function requestHandoff(
  targetDeviceId: string | null,
  options?: { resume?: boolean },
): void {
  const msg: Record<string, unknown> = {
    type: 'handoff_request',
    epoch,
    resume: options?.resume === true,
  };
  if (targetDeviceId) msg.targetDeviceId = targetDeviceId;
  send(msg);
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
 * Fernbefehl an den Owner: bevorzugt P2P (WebRTC DataChannel, minimale
 * Latenz), sonst wie bisher über das Relay, das den Befehl an den Owner
 * reicht (PROTOCOL.md: command wird nicht selbst ausgeführt).
 */
export function sendCommand(action: RemoteCommandAction, value?: number | string): void {
  const owner = liveSyncStore.getState().group?.activeDeviceId ?? null;
  // P2P-Payload braucht wie die Relay-Nachricht das type-Feld — der Empfänger
  // validiert Mesh-Nachrichten gegen das feste Schema (parseMeshMessage).
  if (owner && mesh?.send(owner, 'command', { type: 'command', action, value })) return;
  send({ type: 'command', action, value });
}

/**
 * Fernstart beim Owner (PROTOCOL.md v2.5): queue (trackIds) + queueIndex statt
 * value — der Owner lädt die Metadaten selbst, ersetzt seine Queue und spielt
 * ab queueIndex. Wie sendCommand bevorzugt P2P (WebRTC DataChannel), sonst über
 * das Relay, das queue/queueIndex validiert und weiterreicht.
 */
export function sendPlayTracks(queue: string[], queueIndex: number): void {
  // Das Relay verwirft Queues über MAX_PLAY_TRACKS_QUEUE stumm — bei
  // übergroßem Kontext (pathologischer Fall) nur den getippten Titel senden
  // statt den Befehl komplett zu verlieren.
  let effectiveQueue = queue;
  let effectiveIndex = queueIndex;
  if (queue.length > MAX_PLAY_TRACKS_QUEUE) {
    const trackId = queue[queueIndex] ?? queue[0];
    if (!trackId) return;
    console.warn('[LiveSync] play_tracks queue too large, sending tapped track only');
    effectiveQueue = [trackId];
    effectiveIndex = 0;
  }
  const owner = liveSyncStore.getState().group?.activeDeviceId ?? null;
  if (
    owner &&
    mesh?.send(owner, 'command', {
      type: 'command',
      action: 'play_tracks',
      queue: effectiveQueue,
      queueIndex: effectiveIndex,
    })
  ) {
    return;
  }
  send({
    type: 'command',
    action: 'play_tracks',
    queue: effectiveQueue,
    queueIndex: effectiveIndex,
  });
}

/**
 * Soll ein Titeltap an den Owner der abonnierten Session gehen statt lokal
 * spielen? Ja, wenn Live-Sync aktiv + verbunden und ein ANDERES Gerät gerade
 * Owner ist (der Tap startet dann dort — „Handy als Fernbedienung").
 */
export function shouldRemotePlayToOwner(): boolean {
  const state = liveSyncStore.getState();
  return (
    state.enabled &&
    state.connected &&
    !state.isOwner &&
    !!state.group?.activeDeviceId
  );
}

/**
 * Titeltap fernstarten, wenn ein anderes Gerät die abonnierte Session besitzt:
 * play_tracks (Titel + Kontext-Queue) an den Owner senden und kurz per Toast
 * bestätigen, wo es jetzt spielt. Gibt true zurück, wenn der Tap verbraucht
 * wurde — der Aufrufer (playTrack) darf dann lokal nichts anfassen.
 */
export function maybePlayRemotelyOnOwner(track: Child, queue: Child[]): boolean {
  if (!shouldRemotePlayToOwner()) return false;
  sendPlayTracks(queue.map((c) => c.id), Math.max(0, queue.indexOf(track)));
  const { group } = liveSyncStore.getState();
  const ownerName = group?.devices.find((d) => d.deviceId === group.activeDeviceId)?.deviceName;
  playbackToastStore.getState().flashSuccess(
    i18n.t('liveSyncSessionOwner', { device: ownerName ?? '' }),
  );
  return true;
}

/**
 * Songs zu einer Liste von trackIds parallel (chunked) vom eigenen Server
 * laden. Das Relay transportiert bewusst nur IDs — Metadaten holt sich jedes
 * Gerät selbst (Owner-fetch-Prinzip). Reihenfolge = Erstvorkommen, Duplikate
 * werden entfernt.
 */
async function fetchChildrenByIds(api: NonNullable<ReturnType<typeof getApi>>, trackIds: string[]): Promise<Child[]> {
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
  return children;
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

  const children: Child[] = await fetchChildrenByIds(api, trackIds);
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
 * queue/queueIndex werden nur bei action 'play_tracks' (v2.5) belegt.
 */
function handleCommandForward(
  action: string,
  value?: unknown,
  queue?: string[],
  queueIndex?: number,
): void {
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
    case 'play_tracks': {
      // Fernstart mit Queue (v2.5): ein Betrachter hat einen Titel getippt —
      // der Owner lädt die Metadaten selbst, ersetzt seine Queue und spielt
      // ab queueIndex sofort los.
      const trackIds = queue ?? [];
      if (trackIds.length === 0) return;
      const index =
        typeof queueIndex === 'number' && Number.isInteger(queueIndex) && queueIndex >= 0
          ? queueIndex
          : 0;
      fireAndForget(
        (async () => {
          const api = getApi();
          if (!api) {
            console.warn('[LiveSync] play_tracks skipped: no API (offline?)');
            return;
          }
          const children = await fetchChildrenByIds(api, trackIds);
          if (children.length === 0) {
            console.warn('[LiveSync] play_tracks failed: songs not found');
            return;
          }
          suppressAutoTakeover();
          const restored = await playerControls!.restoreServerQueue(
            children,
            index < children.length ? index : 0,
            0,
          );
          if (restored && playbackState !== 'playing') {
            suppressAutoTakeover();
            await playerControls!.togglePlayPause();
          }
        })(),
        'livesync-command-play-tracks',
      );
      break;
    }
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
    case 'signal': {
      // 1:1-Weiterleitung des Relays (PROTOCOL.md v1.3) — Payload uninterpretiert.
      // Hier laufen die WebRTC-Signaling-Payloads (offer/answer/candidate)
      // und die Hardware-Failover-Proben des Owners samt Antworten.
      const payload = msg.payload;
      if (!payload || typeof payload !== 'object') break;
      if (typeof msg.fromDeviceId !== 'string') break;
      const kind = (payload as { kind?: unknown }).kind;
      if (kind === 'offer' || kind === 'answer' || kind === 'candidate') {
        mesh?.handleSignal(msg.fromDeviceId, payload);
      } else if (kind === HW_FAILOVER_PROBE_KIND) {
        fireAndForget(
          handleHwFailoverProbe(msg.fromDeviceId, payload as Record<string, unknown>),
          'livesync-hw-probe',
        );
      } else if (kind === HW_FAILOVER_PROBE_RESPONSE_KIND) {
        handleHwFailoverProbeResponse(msg.fromDeviceId, payload as Record<string, unknown>);
      }
      break;
    }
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
        // Bei einer Hardware-Failover-Übernahme (positive Probe-Antwort auf D
        // ausstehend) wird D zuerst selbst verbunden und nur bei Erfolg fortgesetzt.
        const accept = pendingHwAccept;
        pendingHwAccept = null;
        if (accept && Date.now() < accept.expiresAt) {
          fireAndForget(resumeHwFailoverGrant(accept, msg), 'livesync-hw-resume');
        } else {
          fireAndForget(resumeRemoteSession(msg), 'livesync-resume');
        }
      }
      break;
    }
    case 'takeover_rejected':
      epoch = msg.epoch;
      break;
    case 'command_forward':
      handleCommandForward(msg.action, msg.value, msg.queue, msg.queueIndex);
      break;
    case 'stale':
      setOwnerState(false);
      break;
    case 'pong':
      lastPongTime = Date.now();
      break;
    case 'error':
      console.warn('[LiveSync] Server error:', msg.message);
      if (
        typeof msg.message === 'string' &&
        (msg.message.includes('duplicate device id') ||
          msg.message.includes('device secret mismatch'))
      ) {
        // PROTOCOL.md v1.1 / "Geräte-Bindung": entweder hat eine neuere
        // Verbindung unsere deviceId übernommen, oder eine fremde Verbindung
        // hat versucht, sie ohne (oder mit falschem) deviceSecret zu
        // beanspruchen und wurde abgelehnt. In beiden Fällen nicht
        // automatisch neu verbinden — das würde entweder die andere
        // Verbindung kicken (Endlos-Pingpong) oder gegen einen echten
        // Kaperungsversuch anrennen, ohne je Erfolg zu haben.
        blockedByDeviceConflict = true;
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
  // P2P-State (v1.3): on-change + alle 500ms direkt an die Peers — das
  // Relay-Heartbeat bleibt parallel als Liveness-/Fallback-Weg laufen.
  p2pStateTimer = setInterval(() => {
    if (!isOwner || !mesh || !mesh.hasOpenPeer()) return;
    const { currentTrack, currentTrackIndex, playbackState, position, queue } =
      playerStore.getState();
    const state: Record<string, unknown> = {
      type: 'state',
      epoch,
      activeDeviceId: deviceIdentityStore.getState().deviceId,
      trackId: currentTrack?.id ?? null,
      positionMs: Math.max(0, Math.round(position * 1000)),
      // Sender-Uhr (nicht Server-Uhr) — Extrapolation beim Betrachter gegen
      // den per clock_ping geschätzten Uhren-Offset.
      positionTs: Date.now(),
      isPlaying: playbackState === 'playing',
    };
    // Queue nur mitschicken, wenn sie sich geändert hat — eigenes Dirty-Flag,
    // getrennt vom Relay-Weg (beide Transporte können unabhängig fallen).
    const queueKey = JSON.stringify([queue.map((child) => child.id), currentTrackIndex]);
    if (queueKey !== lastSentP2PQueueKey) {
      state.queue = queue.map((child) => child.id);
      state.queueIndex = currentTrackIndex;
      lastSentP2PQueueKey = queueKey;
    }
    mesh.broadcast('state', state);
  }, P2P_STATE_INTERVAL_MS);
  // Uhren-Offset zum Owner schätzen (RTT/2-Methode), ca. alle 10s.
  clockSyncTimer = setInterval(() => {
    if (!mesh || isOwner) return;
    const owner = liveSyncStore.getState().group?.activeDeviceId ?? null;
    if (!owner) return;
    const t0 = Date.now();
    pendingClockPing = { deviceId: owner, t0 };
    mesh.send(owner, 'command', { t0, type: 'clock_ping' });
  }, P2P_CLOCK_SYNC_INTERVAL_MS);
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
  if (p2pStateTimer) {
    clearInterval(p2pStateTimer);
    p2pStateTimer = null;
  }
  if (clockSyncTimer) {
    clearInterval(clockSyncTimer);
    clockSyncTimer = null;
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
    if (state.playbackState === 'playing') {
      // Für den Hardware-Failover: wann lief Wiedergabe zuletzt? (Progress-
      // Updates feuern den Watcher laufend, das Fenster bleibt dadurch frisch.)
      lastPlayingAt = Date.now();
    }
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

// --- Regel 2: niedriger Akku gibt die Session proaktiv ab ---

let batteryWatcherDisposers: Array<() => void> = [];
/** Einmal pro Unterschreiten der Schwelle auslösen (re-arm beim Laden/Übersteigen). */
let lowBatteryArmed = true;

/**
 * Akku-Verlust-Vermutung prüfen: Owner, spielend, verbunden, unter der Schwelle
 * und im Akkubetrieb → Session proaktiv abgeben. Mit aktivem geteiltem Ziel D
 * läuft dieselbe Probe wie beim Verbindungsverlust (bester Peer übernimmt am
 * Ziel); ohne Ziel bzw. ohne D-erreichbaren Peer greift der Auto-Handoff.
 */
function evaluateLowBatteryHandoff(): void {
  fireAndForget(
    (async () => {
      const battery = await readHwFailoverBattery();
      const belowThreshold =
        !battery.charging && battery.level !== null && battery.level < LOW_BATTERY_LEVEL;
      // Re-arm unabhängig vom Owner-Status, sonst bleibt die Flagge hängen,
      // wenn das Gerät die Session schon abgegeben hat.
      if (!belowThreshold) {
        lowBatteryArmed = true;
        return;
      }
      if (!lowBatteryArmed) return;
      if (!isOwner || !liveSyncStore.getState().connected) return;
      if (playerStore.getState().playbackState !== 'playing') return;
      if (activeProbe || Date.now() < hwFailoverCooldownUntil) return;
      lowBatteryArmed = false;
      const route = currentSharedRoute();
      if (route) {
        startHwFailoverProbe(route, 'auto-handoff');
      } else {
        hwFailoverCooldownUntil = Date.now() + HW_FAILOVER_COOLDOWN_MS;
        requestHandoff(null, { resume: true });
      }
    })(),
    'livesync-low-battery-handoff',
  );
}

/** Akku-Änderungen beobachten (einmalig, idempotent). */
function ensureBatteryWatcher(): void {
  if (batteryWatcherDisposers.length > 0) return;
  try {
    const levelSub = Battery.addBatteryLevelListener(() => evaluateLowBatteryHandoff());
    const stateSub = Battery.addBatteryStateListener(() => evaluateLowBatteryHandoff());
    batteryWatcherDisposers = [
      () => levelSub.remove(),
      () => stateSub.remove(),
    ];
  } catch {
    // expo-battery nicht verfügbar (z.B. JS-Only-Umgebung) — Regel 2 bleibt stumm.
  }
}

/**
 * Verbindung zum Relay aufbauen. Stiller No-op, wenn Live-Sync aus ist oder
 * kein Login vorliegt.
 */
export async function connect(): Promise<void> {
  if (!liveSyncStore.getState().enabled) return;
  if (blockedByDeviceConflict) return;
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
  // Mesh vor der Verbindung anlegen, damit Signaling sofort durchgeht; er
  // überlebt Relay-Reconnects (create ist ein No-op, wenn er schon existiert).
  ensureMesh();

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
        client: 'substreamer',
        version: PROTOCOL_VERSION,
        credential,
        deviceId,
        deviceName: deviceLabel,
        deviceSecret: getOrCreateDeviceSecret(),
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
  clearHwFailoverState();
}

function scheduleReconnect(): void {
  stopReconnect();
  if (blockedByDeviceConflict) return;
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
    blockedByDeviceConflict = false;
    ensurePlayerWatcher();
    void connect();
  } else {
    setOwnerState(false);
    closeMesh();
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
  ensureBatteryWatcher();
  if (liveSyncStore.getState().enabled) {
    void connect();
  }
}

/** Aufräumen (App-Ende/Tests). */
export function cleanupLiveSyncService(): void {
  disconnect();
  closeMesh();
  if (playerWatcherUnsubscribe) {
    playerWatcherUnsubscribe();
    playerWatcherUnsubscribe = null;
  }
  for (const dispose of hardwareWatcherDisposers) dispose();
  hardwareWatcherDisposers = [];
  for (const dispose of batteryWatcherDisposers) dispose();
  batteryWatcherDisposers = [];
  setOwnerState(false);
  console.log('[LiveSync] Service cleaned up');
}
