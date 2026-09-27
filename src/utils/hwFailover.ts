/**
 * Hardware-Failover (PROTOCOL.md v2.2-Umfeld): Entscheidung, welches Peer-
 * Gerät die Session übernimmt, wenn der Session-Owner seine Verbindung zum
 * gemeinsamen Ausgabeziel D komplett verliert.
 *
 * Der Ablauf selbst (Probe via signal-Nachricht, Handoff via handoff_request)
 * lebt im liveSyncService — hier ist nur die reine, testbare Entscheidung:
 *
 * Priorität 1 — Erreichbarkeit von D (Qualitätsmaßstab dieses Ablaufs):
 *   'active' (D ist die aktive Route des Peers) schlägt 'visible' (Peer sieht
 *   D in seiner Cast-Discovery und kann verbinden). 'no' scheidet aus.
 *   Eine niedrigere Stufe verliert auch gegen den besten Akku — Netzstrom ist
 *   nur ein Tiebreaker INNERHALB derselben Stufe.
 * Priorität 2 — Akku: Gerät am Netzstrom vor Akkubetrieb, dann höherer
 *   Ladestand, dann deviceId (deterministisch).
 */

/** Schwelle, ab der ein Gerät im Akkubetrieb die Session proaktiv abgibt. */
export const LOW_BATTERY_LEVEL = 0.1;

export const HW_FAILOVER_PROBE_KIND = 'hwFailoverProbe';
export const HW_FAILOVER_PROBE_RESPONSE_KIND = 'hwFailoverProbeResponse';

/** Zielbeschreibung von D — gleiche Felder wie HardwareRoute (Match über hardwareRouteKey). */
export interface HwFailoverRoute {
  name: string;
  modelName: string;
  protocol: string;
}

export type HwFailoverReachability = 'active' | 'visible' | 'no';

export interface HwFailoverBattery {
  /** 0..1; null = unbekannt (Modul/Nativ-Seite nicht verfügbar). */
  level: number | null;
  charging: boolean;
}

/** signal-Payload: Owner fragt einen Peer, ob es D erreichen kann. */
export interface HwFailoverProbePayload {
  kind: typeof HW_FAILOVER_PROBE_KIND;
  requestId: string;
  route: HwFailoverRoute;
}

/** signal-Payload: Antwort des Peers inklusive eigenem Akku-Zustand. */
export interface HwFailoverProbeResponsePayload {
  kind: typeof HW_FAILOVER_PROBE_RESPONSE_KIND;
  requestId: string;
  reachable: HwFailoverReachability;
  battery: HwFailoverBattery;
}

/** Entscheidungseingabe: Antwort-Wesentliches mit zugeordnetem Absender. */
export interface HwFailoverCandidate {
  deviceId: string;
  reachable: HwFailoverReachability;
  battery: HwFailoverBattery;
}

const QUALITY_RANK: Record<'active' | 'visible', number> = {
  active: 2,
  visible: 1,
};

/** Batterie-Angaben aus einer rohen Payload härten (null statt ungültig). */
export function normalizeHwFailoverBattery(raw: unknown): HwFailoverBattery {
  const obj = (raw ?? {}) as { level?: unknown; charging?: unknown };
  const level =
    typeof obj.level === 'number' && obj.level >= 0 && obj.level <= 1
      ? obj.level
      : null;
  return { level, charging: obj.charging === true };
}

/**
 * Besten Übernahme-Kandidaten wählen. Rückgabe null = kein Peer kann D
 * erreichen (Aufrufer pausiert bzw. fällt auf Auto-Handoff zurück).
 */
export function chooseHwFailoverCandidate(
  candidates: HwFailoverCandidate[],
): HwFailoverCandidate | null {
  const reachable = candidates.filter(
    (c): c is HwFailoverCandidate & { reachable: 'active' | 'visible' } =>
      c.reachable === 'active' || c.reachable === 'visible',
  );
  if (reachable.length === 0) return null;
  reachable.sort((a, b) => {
    const quality = QUALITY_RANK[b.reachable] - QUALITY_RANK[a.reachable];
    if (quality !== 0) return quality;
    if (a.battery.charging !== b.battery.charging) {
      return a.battery.charging ? -1 : 1;
    }
    const levelA = a.battery.level ?? -1;
    const levelB = b.battery.level ?? -1;
    if (levelA !== levelB) return levelB - levelA;
    return a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0;
  });
  return reachable[0];
}
