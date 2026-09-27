/**
 * Tests für die Hardware-Failover-Entscheidung (utils/hwFailover.ts).
 *
 * Priorität: Erreichbarkeit von D (active > visible) vor dem Akku-Zustand.
 * Innerhalb derselben Stufe entscheidet Netzstrom vor Akkubetrieb, dann der
 * höhere Ladestand, dann die deviceId.
 */

import {
  LOW_BATTERY_LEVEL,
  chooseHwFailoverCandidate,
  normalizeHwFailoverBattery,
  type HwFailoverCandidate,
} from '../hwFailover';

function candidate(
  deviceId: string,
  reachable: HwFailoverCandidate['reachable'],
  battery?: { level?: number | null; charging?: boolean },
): HwFailoverCandidate {
  return {
    deviceId,
    reachable,
    battery: {
      level: battery?.level === undefined ? 0.5 : battery.level,
      charging: battery?.charging ?? false,
    },
  };
}

describe('chooseHwFailoverCandidate', () => {
  it('gibt null zurück, wenn niemand das Ziel erreichen kann', () => {
    expect(chooseHwFailoverCandidate([])).toBeNull();
    expect(
      chooseHwFailoverCandidate([
        candidate('a', 'no'),
        candidate('b', 'no'),
      ]),
    ).toBeNull();
  });

  it('active schlägt visible — unabhängig vom Akku', () => {
    const best = chooseHwFailoverCandidate([
      candidate('a', 'visible', { level: 1, charging: true }),
      candidate('b', 'active', { level: 0.05, charging: false }),
    ]);
    expect(best?.deviceId).toBe('b');
  });

  it('Gerät am Netzstrom wird innerhalb derselben Stufe bevorzugt', () => {
    const best = chooseHwFailoverCandidate([
      candidate('a', 'visible', { level: 0.2, charging: false }),
      candidate('b', 'visible', { level: 0.9, charging: true }),
    ]);
    expect(best?.deviceId).toBe('b');
  });

  it('Netzstrom verliert gegen die bessere Verbindungsstufe (Tiebreaker nur danach)', () => {
    const best = chooseHwFailoverCandidate([
      candidate('a', 'active', { level: 0.1, charging: false }),
      candidate('b', 'visible', { level: 1, charging: true }),
    ]);
    expect(best?.deviceId).toBe('a');
  });

  it('bei gleicher Stufe und gleichem Ladestatus gewinnt der höhere Akkustand', () => {
    const best = chooseHwFailoverCandidate([
      candidate('a', 'active', { level: 0.4, charging: false }),
      candidate('b', 'active', { level: 0.7, charging: false }),
    ]);
    expect(best?.deviceId).toBe('b');
  });

  it('unbekannter Akkustand (null) verliert gegen bekannten, gewinnt aber nicht gegen charging', () => {
    const best = chooseHwFailoverCandidate([
      candidate('a', 'visible', { level: null, charging: false }),
      candidate('b', 'visible', { level: 0.1, charging: false }),
    ]);
    expect(best?.deviceId).toBe('b');

    const withCharger = chooseHwFailoverCandidate([
      candidate('a', 'visible', { level: null, charging: false }),
      candidate('b', 'visible', { level: null, charging: true }),
    ]);
    expect(withCharger?.deviceId).toBe('b');
  });

  it('vollkommen gleichwertige Kandidaten fallen deterministisch auf die deviceId', () => {
    const best = chooseHwFailoverCandidate([
      candidate('peer-z', 'active', { level: 0.5, charging: false }),
      candidate('peer-a', 'active', { level: 0.5, charging: false }),
    ]);
    expect(best?.deviceId).toBe('peer-a');
  });

  it('LOW_BATTERY_LEVEL liegt bei 10% (User-Vorgabe, hartkodiert)', () => {
    expect(LOW_BATTERY_LEVEL).toBe(0.1);
  });
});

describe('normalizeHwFailoverBattery', () => {
  it('härtet gültige Angaben', () => {
    expect(normalizeHwFailoverBattery({ level: 0.42, charging: true })).toEqual({
      level: 0.42,
      charging: true,
    });
  });

  it('ungültiger oder fehlender Ladestand wird null', () => {
    expect(normalizeHwFailoverBattery({ level: 1.5, charging: false }).level).toBeNull();
    expect(normalizeHwFailoverBattery({ level: -1, charging: false }).level).toBeNull();
    expect(normalizeHwFailoverBattery({}).level).toBeNull();
    expect(normalizeHwFailoverBattery(null).level).toBeNull();
  });

  it('charging nur bei explizitem true', () => {
    expect(normalizeHwFailoverBattery({ level: 0.5 }).charging).toBe(false);
    expect(normalizeHwFailoverBattery({ level: 0.5, charging: 'yes' }).charging).toBe(false);
    expect(normalizeHwFailoverBattery({ level: 0.5, charging: true }).charging).toBe(true);
  });
});
