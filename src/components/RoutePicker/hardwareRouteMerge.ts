import type { HardwareRoute } from '../../store/liveSyncStore';
import { baseCollator } from '../../utils/intl';
import { hardwareRouteKey } from '../../utils/hardwareRoutes';
import type { RouteInfo } from './types';

/** Ein Peer-Gerät mit den von ihm gemeldeten Hardware-Routes (v2.2). */
export interface PeerRoutesEntry {
  deviceId: string;
  /** Menschenlesbarer Gerätename (GroupState.devices), Fallback deviceId. */
  deviceName: string;
  routes: HardwareRoute[];
}

/**
 * Ziel, das nur Peers sehen — auf diesem Gerät nicht entdeckt. Reine
 * Anzeige-Zeile: Dieses Gerät kann darüber (noch) nicht verbinden.
 */
export interface DisplayOnlyRoute {
  name: string;
  modelName: string;
  protocol: string;
  /** Mindestens ein Beitragendes Gerät gibt das Ziel als aktiv aus. */
  isActive: boolean;
  /** Namen aller Geräte, über die das Ziel erreichbar ist. */
  viaDeviceNames: string[];
}

export interface MergedHardwareRoutes {
  /**
   * via-Gerätenamen je eigene Receiver-Zeile, Schlüssel wie
   * hardwareRouteKey — dieselben Targets aus Peer-Sicht zu einer Zeile
   * zusammengeführt statt pro Peer eine eigene.
   */
  viaByOwnKey: Record<string, string[]>;
  /** Nur von Peers gesehene Targets, sortiert nach Name. */
  displayOnly: DisplayOnlyRoute[];
}

/**
 * Zusammenführen gleicher Hardware-Routes (PROTOCOL.md v2.2): Peers, die
 * dasselbe physische Ziel sehen wie dieses Gerät (Match über name +
 * modelName + protocol), landen als via-Zusatz auf der vorhandenen Zeile;
 * Targets, die nur Peers sehen, werden zu je einer Anzeige-Zeile gruppiert —
 * auch wenn mehrere Peers dasselbe melden. Die eigene OS-Audio-Route
 * (Bluetooth/AirPlay) erzeugt nie eine eigene Zeile, bereichert aber die
 * via-Liste, wenn ein Peer dasselbe Ziel meldet.
 */
export function mergeHardwareRoutes(input: {
  ownRoutes: RouteInfo[];
  peers: PeerRoutesEntry[];
  ownAudioRoute: HardwareRoute | null;
  ownDeviceLabel: string;
}): MergedHardwareRoutes {
  const { ownRoutes, peers, ownAudioRoute, ownDeviceLabel } = input;

  const viaByOwnKey: Record<string, string[]> = {};
  for (const route of ownRoutes) {
    viaByOwnKey[hardwareRouteKey(route)] = [];
  }

  const displayByKey = new Map<string, DisplayOnlyRoute>();
  const addVia = (key: string, deviceName: string): void => {
    const own = viaByOwnKey[key];
    if (own && !own.includes(deviceName)) own.push(deviceName);
  };
  const addDisplay = (route: HardwareRoute, deviceName: string): void => {
    const key = hardwareRouteKey(route);
    const existing = displayByKey.get(key);
    if (existing) {
      existing.isActive = existing.isActive || route.isActive;
      if (!existing.viaDeviceNames.includes(deviceName)) {
        existing.viaDeviceNames.push(deviceName);
      }
    } else {
      displayByKey.set(key, {
        name: route.name,
        modelName: route.modelName,
        protocol: route.protocol,
        isActive: route.isActive,
        viaDeviceNames: [deviceName],
      });
    }
  };

  for (const peer of peers) {
    for (const route of peer.routes) {
      const key = hardwareRouteKey(route);
      if (key in viaByOwnKey) addVia(key, peer.deviceName);
      else addDisplay(route, peer.deviceName);
    }
  }

  if (ownAudioRoute) {
    const key = hardwareRouteKey(ownAudioRoute);
    addVia(key, ownDeviceLabel);
    const display = displayByKey.get(key);
    if (display && !display.viaDeviceNames.includes(ownDeviceLabel)) {
      display.viaDeviceNames.push(ownDeviceLabel);
    }
  }

  const displayOnly = [...displayByKey.values()].sort(
    (a, b) =>
      baseCollator.compare(a.name, b.name) ||
      baseCollator.compare(a.protocol, b.protocol),
  );

  return { viaByOwnKey, displayOnly };
}
