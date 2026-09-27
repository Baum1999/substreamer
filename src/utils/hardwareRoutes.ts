import type { AudioRoute } from 'react-native-queue-player';

import type { HardwareRoute } from '../store/liveSyncStore';

/**
 * Match-Schlüssel für Hardware-Routes über die Session (PROTOCOL.md v2.2):
 * name + modelName + protocol, normalisiert. Bestmögliche Näherung — die
 * Discovery liefert keine durchgehend geräteübergreifend eindeutige ID
 * (Bluetooth-MAC nur mit Permission, AirPlay-1-Fallback lokal abgeleitet).
 * Zwei baugleiche Geräte mit identischem Namen werden daher fälschlich
 * zusammengefasst — bekanntes, akzeptiertes Risiko.
 */
export function hardwareRouteKey(route: {
  name: string;
  modelName: string;
  protocol: string;
}): string {
  return [
    route.protocol,
    route.name.trim().toLowerCase(),
    route.modelName.trim().toLowerCase(),
  ].join('|');
}

/**
 * OS-verwaltete Audio-Ausgabe als Hardware-Route, wenn sie ein externes Ziel
 * ist, das auch Peers sehen können (Bluetooth, AirPlay). Kabel/USB/HDMI hängen
 * physisch am eigenen Gerät — keine geteilten Ziele, nie melden.
 */
export function audioRouteToHardwareRoute(route: AudioRoute | null): HardwareRoute | null {
  if (!route || !route.isExternal || route.name.length === 0) return null;
  const protocol = route.kind.startsWith('bluetooth')
    ? 'bluetooth'
    : route.kind === 'airplay'
      ? 'airplay'
      : null;
  return protocol ? { name: route.name, modelName: '', protocol, isActive: true } : null;
}
