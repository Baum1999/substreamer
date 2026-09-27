import type { RouteInfo } from '../types';
import { mergeHardwareRoutes } from '../hardwareRouteMerge';

/** Minimal gültige RouteInfo wie im Picker. */
function makeRoute(overrides: Partial<RouteInfo> = {}): RouteInfo {
  return {
    id: 'chromecast:abc',
    protocol: 'chromecast',
    protocolVersion: '',
    name: 'Living Room',
    modelName: '',
    iconHint: 'speaker',
    capabilities: {
      supportsRemoteVolume: true,
      streamingModel: 'pushPcm',
      requiresPairing: false,
    },
    isActive: false,
    isConnecting: false,
    ...overrides,
  };
}

const bluetoothRoute = (name: string, isActive = true) => ({
  name,
  modelName: '',
  protocol: 'bluetooth',
  isActive,
});

describe('mergeHardwareRoutes (v2.2)', () => {
  it('fuegt peer-routes, die das eigene Ziel matchen, als via an die eigene Zeile', () => {
    const merged = mergeHardwareRoutes({
      ownRoutes: [makeRoute()],
      peers: [
        {
          deviceId: 'peer-b',
          deviceName: 'iPad',
          routes: [{ name: ' living room ', modelName: '', protocol: 'chromecast', isActive: false }],
        },
      ],
      ownAudioRoute: null,
      ownDeviceLabel: 'Pixel 8',
    });
    expect(merged.viaByOwnKey['chromecast|living room|']).toEqual(['iPad']);
    expect(merged.displayOnly).toEqual([]);
  });

  it('ein target, das nur peers sehen, wird zu EINER zeile egal wieviele peers es melden', () => {
    const merged = mergeHardwareRoutes({
      ownRoutes: [],
      peers: [
        {
          deviceId: 'peer-b',
          deviceName: 'iPad',
          routes: [bluetoothRoute('JBL Flip', true)],
        },
        {
          deviceId: 'peer-c',
          deviceName: 'Fairphone',
          routes: [bluetoothRoute('JBL Flip', false)],
        },
      ],
      ownAudioRoute: null,
      ownDeviceLabel: 'Pixel 8',
    });
    expect(merged.displayOnly).toHaveLength(1);
    expect(merged.displayOnly[0]).toEqual({
      name: 'JBL Flip',
      modelName: '',
      protocol: 'bluetooth',
      isActive: true,
      viaDeviceNames: ['iPad', 'Fairphone'],
    });
  });

  it('die eigene OS-audio-route bereichert die via-liste, erzeugt aber nie eine eigene zeile', () => {
    const merged = mergeHardwareRoutes({
      ownRoutes: [],
      peers: [
        {
          deviceId: 'peer-b',
          deviceName: 'iPad',
          routes: [bluetoothRoute('JBL Flip')],
        },
      ],
      ownAudioRoute: bluetoothRoute('JBL Flip'),
      ownDeviceLabel: 'Pixel 8',
    });
    expect(merged.displayOnly).toHaveLength(1);
    expect(merged.displayOnly[0].viaDeviceNames).toEqual(['iPad', 'Pixel 8']);

    // Ohne peer-meldung entsteht keine zeile (Single-Device-UI unveraendert)
    const solo = mergeHardwareRoutes({
      ownRoutes: [],
      peers: [],
      ownAudioRoute: bluetoothRoute('JBL Flip'),
      ownDeviceLabel: 'Pixel 8',
    });
    expect(solo.displayOnly).toEqual([]);
  });

  it('eigene audio-route auf einem entdeckten receiver-ziel landet in dessen via-liste', () => {
    const merged = mergeHardwareRoutes({
      ownRoutes: [makeRoute({ name: 'Living Room', protocol: 'airplay' })],
      peers: [],
      ownAudioRoute: { name: 'Living Room', modelName: '', protocol: 'airplay', isActive: true },
      ownDeviceLabel: 'Pixel 8',
    });
    expect(merged.viaByOwnKey['airplay|living room|']).toEqual(['Pixel 8']);
    expect(merged.displayOnly).toEqual([]);
  });

  it('gleicher name, anderes protokoll bleibt getrennt', () => {
    const merged = mergeHardwareRoutes({
      ownRoutes: [makeRoute({ protocol: 'chromecast' })],
      peers: [
        {
          deviceId: 'peer-b',
          deviceName: 'iPad',
          routes: [{ name: 'Living Room', modelName: '', protocol: 'airplay', isActive: false }],
        },
      ],
      ownAudioRoute: null,
      ownDeviceLabel: 'Pixel 8',
    });
    expect(merged.viaByOwnKey['chromecast|living room|']).toEqual([]);
    expect(merged.displayOnly).toHaveLength(1);
    expect(merged.displayOnly[0].protocol).toBe('airplay');
  });

  it('modelName geht in den match mit: gleiches geraet anderer modellstand bleibt getrennt', () => {
    const merged = mergeHardwareRoutes({
      ownRoutes: [makeRoute({ modelName: 'HomePod' })],
      peers: [
        {
          deviceId: 'peer-b',
          deviceName: 'iPad',
          routes: [
            { name: 'Living Room', modelName: '', protocol: 'chromecast', isActive: false },
          ],
        },
      ],
      ownAudioRoute: null,
      ownDeviceLabel: 'Pixel 8',
    });
    expect(merged.viaByOwnKey['chromecast|living room|homepod']).toEqual([]);
    expect(merged.displayOnly).toHaveLength(1);
  });

  it('peer-only-ziele sind nach name sortiert und geraetenamen dedupliziert', () => {
    const merged = mergeHardwareRoutes({
      ownRoutes: [],
      peers: [
        {
          deviceId: 'peer-b',
          deviceName: 'Zeta',
          routes: [
            { name: 'Speaker 2', modelName: '', protocol: 'sonos', isActive: false },
            { name: 'Speaker 1', modelName: '', protocol: 'sonos', isActive: false },
          ],
        },
        {
          deviceId: 'peer-c',
          deviceName: 'Zeta',
          routes: [{ name: 'Speaker 1', modelName: '', protocol: 'sonos', isActive: true }],
        },
      ],
      ownAudioRoute: null,
      ownDeviceLabel: 'Pixel 8',
    });
    expect(merged.displayOnly.map((r) => r.name)).toEqual(['Speaker 1', 'Speaker 2']);
    expect(merged.displayOnly[0].viaDeviceNames).toEqual(['Zeta']);
    expect(merged.displayOnly[0].isActive).toBe(true);
  });
});
