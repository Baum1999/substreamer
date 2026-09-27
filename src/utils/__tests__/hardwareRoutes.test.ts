import { audioRouteToHardwareRoute, hardwareRouteKey } from '../hardwareRoutes';

describe('hardwareRouteKey', () => {
  it('normalises case and whitespace so peers matching loosely still merge', () => {
    const a = hardwareRouteKey({ name: 'JBL Flip', modelName: '', protocol: 'bluetooth' });
    const b = hardwareRouteKey({ name: '  jbl flip  ', modelName: '', protocol: 'bluetooth' });
    expect(a).toBe(b);
  });

  it('differs by protocol even with identical name/model', () => {
    const bt = hardwareRouteKey({ name: 'Living Room', modelName: '', protocol: 'bluetooth' });
    const cast = hardwareRouteKey({ name: 'Living Room', modelName: '', protocol: 'chromecast' });
    expect(bt).not.toBe(cast);
  });
});

describe('audioRouteToHardwareRoute', () => {
  it('returns null for null input', () => {
    expect(audioRouteToHardwareRoute(null)).toBeNull();
  });

  it('returns null for the local/internal route (not external)', () => {
    expect(
      audioRouteToHardwareRoute({
        kind: 'speaker',
        name: 'iPhone Speaker',
        identifier: '',
        isExternal: false,
        isSystemManaged: true,
      }),
    ).toBeNull();
  });

  it('returns null when the external route has no name', () => {
    expect(
      audioRouteToHardwareRoute({
        kind: 'bluetoothA2DP',
        name: '',
        identifier: 'aa:bb',
        isExternal: true,
        isSystemManaged: true,
      }),
    ).toBeNull();
  });

  it('maps a bluetooth-prefixed kind to protocol "bluetooth"', () => {
    expect(
      audioRouteToHardwareRoute({
        kind: 'bluetoothA2DP',
        name: 'JBL Flip',
        identifier: 'aa:bb',
        isExternal: true,
        isSystemManaged: true,
      }),
    ).toEqual({ name: 'JBL Flip', modelName: '', protocol: 'bluetooth', isActive: true });
  });

  it('maps the airplay kind to protocol "airplay"', () => {
    expect(
      audioRouteToHardwareRoute({
        kind: 'airplay',
        name: 'Living Room',
        identifier: '',
        isExternal: true,
        isSystemManaged: true,
      }),
    ).toEqual({ name: 'Living Room', modelName: '', protocol: 'airplay', isActive: true });
  });

  it('returns null for an external route whose kind is neither bluetooth nor airplay', () => {
    expect(
      audioRouteToHardwareRoute({
        kind: 'usb',
        name: 'USB DAC',
        identifier: '',
        isExternal: true,
        isSystemManaged: true,
      }),
    ).toBeNull();
  });
});
