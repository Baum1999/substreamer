jest.mock('../../../hooks/useTheme', () => ({
  useTheme: () => ({
    colors: {
      primary: '#ff6600',
      textPrimary: '#ffffff',
      textSecondary: '#888888',
      border: '#333333',
      card: '#1e1e1e',
      inputBg: '#2a2a2a',
    },
  }),
}));

// Passthrough BottomSheet: renders children only while visible (mirrors the
// real primitive's unmount-when-hidden behaviour) without gesture-handler.
jest.mock('../../BottomSheet', () => {
  const { View } = require('react-native');
  return {
    BottomSheet: ({ visible, children }: { visible: boolean; children: React.ReactNode }) =>
      visible ? <View testID="bottom-sheet">{children}</View> : null,
  };
});

jest.mock('../../../services/liveSyncService', () => ({
  createSession: jest.fn(),
  switchSession: jest.fn(),
  requestTakeover: jest.fn(),
  requestHandoff: jest.fn(),
}));

import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { Linking } from 'react-native';

import { SHEET_TITLE } from '../copy';
import { RoutePickerSheet } from '../RoutePickerSheet';
import { useRoutePickerStore } from '../useRoutePickerStore';
import { deviceIdentityStore } from '../../../store/deviceIdentityStore';
import {
  liveSyncStore,
  type LiveSyncGroupState,
  type LiveSyncSessionSummary,
} from '../../../store/liveSyncStore';

const rnqp = require('react-native-queue-player');
const liveSyncService = require('../../../services/liveSyncService');

/** Settle the discovery promise that the mounted content kicks off on mount. */
const flush = () => act(async () => {});

function makeSession(
  overrides: Partial<LiveSyncSessionSummary> = {},
): LiveSyncSessionSummary {
  return {
    sessionId: 'default',
    createdAt: 0,
    activeDeviceId: null,
    isPlaying: false,
    trackId: null,
    devices: [],
    ...overrides,
  };
}

beforeEach(() => {
  liveSyncStore.setState({
    enabled: false,
    connected: true,
    sessionId: 'default',
    sessions: [],
  });
});

describe('RoutePickerSheet', () => {
  beforeEach(() => {
    rnqp.Cast.startDiscovery.mockClear();
    rnqp.Cast.stopDiscovery.mockClear();
    rnqp.Cast.requestLocalNetworkPermission.mockClear();
    rnqp.Cast.getLocalNetworkPermissionState.mockReturnValue('granted');
    rnqp.__setCastSnapshot({});
    act(() => useRoutePickerStore.getState().close());
  });

  it('renders nothing while closed', async () => {
    render(<RoutePickerSheet />);
    expect(screen.queryByTestId('bottom-sheet')).toBeNull();
    expect(rnqp.Cast.startDiscovery).not.toHaveBeenCalled();
    await flush();
  });

  it('mounts the picker content and starts discovery when opened', async () => {
    act(() => useRoutePickerStore.getState().open());
    render(<RoutePickerSheet />);
    expect(screen.getByTestId('bottom-sheet')).toBeTruthy();
    expect(screen.getByText(SHEET_TITLE)).toBeTruthy();
    // Discovery is scoped to the open sheet (mounted inner content only).
    expect(rnqp.Cast.startDiscovery).toHaveBeenCalled();
    // Already granted: no probe (and no prompt) needed.
    expect(rnqp.Cast.requestLocalNetworkPermission).not.toHaveBeenCalled();
    await flush();
  });

  it('runs the local-network probe when the permission is not yet granted', async () => {
    rnqp.Cast.getLocalNetworkPermissionState.mockReturnValue('undetermined');
    act(() => useRoutePickerStore.getState().open());
    render(<RoutePickerSheet />);
    expect(rnqp.Cast.requestLocalNetworkPermission).toHaveBeenCalledTimes(1);
    await flush();
  });

  it('shows the denied state with a tappable Open Settings when local network is denied', async () => {
    rnqp.__setCastSnapshot({ permission: 'denied' });
    const openSettings = jest.spyOn(Linking, 'openSettings').mockResolvedValue(undefined);
    act(() => useRoutePickerStore.getState().open());
    render(<RoutePickerSheet />);
    expect(screen.getByText('Local Network access is off')).toBeTruthy();
    fireEvent.press(screen.getByTestId('route-picker-open-settings'));
    expect(openSettings).toHaveBeenCalledTimes(1);
    openSettings.mockRestore();
    await flush();
  });

  it('stops discovery when the sheet closes (content unmounts)', async () => {
    act(() => useRoutePickerStore.getState().open());
    const { rerender } = render(<RoutePickerSheet />);
    expect(rnqp.Cast.startDiscovery).toHaveBeenCalled();
    act(() => useRoutePickerStore.getState().close());
    rerender(<RoutePickerSheet />);
    expect(rnqp.Cast.stopDiscovery).toHaveBeenCalled();
    await flush();
  });

  it('offers the in-app prompt, not Settings, when permission was never asked', async () => {
    // iOS only lists an app under Privacy > Local Network once it has ASKED. Sending an
    // un-asked user to Settings lands them on a screen with no entry to toggle.
    rnqp.Cast.getLocalNetworkPermissionState.mockReturnValue('undetermined');
    rnqp.__setCastSnapshot({ permission: 'undetermined' });
    act(() => useRoutePickerStore.getState().open());
    render(<RoutePickerSheet />);

    expect(screen.queryByTestId('route-picker-open-settings')).toBeNull();
    fireEvent.press(screen.getByTestId('route-picker-request-permission'));
    expect(rnqp.Cast.requestLocalNetworkPermission).toHaveBeenCalled();
    await flush();
  });
});

describe('RoutePickerSheet play-sessions section', () => {
  beforeEach(() => {
    rnqp.Cast.startDiscovery.mockClear();
    rnqp.Cast.stopDiscovery.mockClear();
    liveSyncService.createSession.mockClear();
    liveSyncService.switchSession.mockClear();
    act(() => useRoutePickerStore.getState().close());
    liveSyncStore.setState({
      enabled: true,
      connected: true,
      sessionId: 'default',
      sessions: [
        makeSession({
          sessionId: 'default',
          activeDeviceId: 'device-other',
          isPlaying: true,
          devices: [{ deviceId: 'device-other', deviceName: 'Wohnzimmer' }],
        }),
        makeSession({ sessionId: 's2' }),
      ],
    });
  });

  afterEach(() => {
    act(() => useRoutePickerStore.getState().close());
  });

  it('is hidden while Live Sync is disabled', async () => {
    liveSyncStore.setState({ enabled: false });
    act(() => useRoutePickerStore.getState().open());
    render(<RoutePickerSheet />);
    expect(screen.queryByText('Play sessions')).toBeNull();
    await flush();
  });

  it('lists the account sessions with owner and state', async () => {
    act(() => useRoutePickerStore.getState().open());
    render(<RoutePickerSheet />);
    expect(screen.getByText('Play sessions')).toBeTruthy();
    expect(screen.getByText('Shared session')).toBeTruthy();
    expect(screen.getByText('Playing on Wohnzimmer')).toBeTruthy();
    expect(screen.getByText('Session 1')).toBeTruthy();
    expect(screen.getByText('Nobody is playing')).toBeTruthy();
    expect(screen.getByText('New session')).toBeTruthy();
    await flush();
  });

  it('switches to the tapped session and closes the sheet', async () => {
    act(() => useRoutePickerStore.getState().open());
    render(<RoutePickerSheet />);
    fireEvent.press(screen.getByText('Session 1'));
    expect(liveSyncService.switchSession).toHaveBeenCalledWith('s2');
    expect(screen.queryByTestId('bottom-sheet')).toBeNull();
    await flush();
  });

  it('creates a new session and closes the sheet', async () => {
    act(() => useRoutePickerStore.getState().open());
    render(<RoutePickerSheet />);
    fireEvent.press(screen.getByText('New session'));
    expect(liveSyncService.createSession).toHaveBeenCalled();
    expect(screen.queryByTestId('bottom-sheet')).toBeNull();
    await flush();
  });

  it('keeps the current session row inert', async () => {
    act(() => useRoutePickerStore.getState().open());
    render(<RoutePickerSheet />);
    fireEvent.press(screen.getByText('Shared session'));
    expect(liveSyncService.switchSession).not.toHaveBeenCalled();
    await flush();
  });

  it('disables session actions while disconnected', async () => {
    liveSyncStore.setState({ connected: false });
    act(() => useRoutePickerStore.getState().open());
    render(<RoutePickerSheet />);
    fireEvent.press(screen.getByText('Session 1'));
    fireEvent.press(screen.getByText('New session'));
    expect(liveSyncService.switchSession).not.toHaveBeenCalled();
    expect(liveSyncService.createSession).not.toHaveBeenCalled();
    await flush();
  });
});

describe('RoutePickerSheet: peer hardware routes (v2.2)', () => {
  const jblRoute = { name: 'JBL Flip', modelName: '', protocol: 'bluetooth', isActive: true };

  beforeEach(() => {
    act(() => useRoutePickerStore.getState().close());
    liveSyncStore.setState({ peerRoutes: {}, group: null });
    rnqp.__cast?.reset?.();
  });

  it('zeigt ein von zwei peers gemeldetes ziel als EINE zeile mit via-geraeten', async () => {
    liveSyncStore.setState({
      peerRoutes: {
        'peer-b': [jblRoute],
        'peer-c': [jblRoute],
      },
      group: {
        devices: [
          { deviceId: 'peer-b', deviceName: 'iPad' },
          { deviceId: 'peer-c', deviceName: 'Fairphone' },
        ],
      } as LiveSyncGroupState,
    });
    act(() => useRoutePickerStore.getState().open());
    render(<RoutePickerSheet />);
    const rows = screen.getAllByTestId('route-row-peer-JBL Flip');
    expect(rows).toHaveLength(1);
    expect(screen.getByText('Bluetooth • via iPad, Fairphone')).toBeTruthy();
    await flush();
  });

  it('rendert keine peer-zeilen, wenn kein peer routes meldet', async () => {
    act(() => useRoutePickerStore.getState().open());
    render(<RoutePickerSheet />);
    expect(screen.queryAllByTestId(/route-row-peer-/)).toHaveLength(0);
    await flush();
  });

  it('haengt die via-geraete an die eigene receiver-zeile, wenn ein peer dasselbe ziel sieht', async () => {
    const originalUseCast = rnqp.useCast;
    rnqp.useCast = () => ({
      route: { castProtocol: 'local', name: '', receiverId: '' },
      receivers: [
        {
          id: 'chromecast:abc',
          castProtocol: 'chromecast',
          name: 'Living Room',
          iconHint: 'speaker',
          capabilities: {},
          protocolVersion: '',
          modelName: 'Google Home',
        },
      ],
      isDiscovering: true,
      permission: 'granted',
      isAvailable: true,
    });
    liveSyncStore.setState({
      peerRoutes: {
        'peer-b': [{ name: 'Living Room', modelName: 'Google Home', protocol: 'chromecast', isActive: false }],
      },
      group: { devices: [{ deviceId: 'peer-b', deviceName: 'iPad' }] } as LiveSyncGroupState,
    });

    try {
      act(() => useRoutePickerStore.getState().open());
      render(<RoutePickerSheet />);
      expect(screen.getAllByTestId('route-row-chromecast:abc')).toHaveLength(1);
      expect(screen.getByText('Chromecast • Google Home • via iPad')).toBeTruthy();
      // und keine zusaetzliche peer-zeile fuer dasselbe ziel
      expect(screen.queryAllByTestId('route-row-peer-Living Room')).toHaveLength(0);
      await flush();
    } finally {
      rnqp.useCast = originalUseCast;
    }
  });
});

describe('RoutePickerSheet: Live Sync takeover', () => {
  const remoteGroup = {
    sessionId: 'default',
    activeDeviceId: 'mac',
    epoch: 1,
    trackId: 'track-1',
    positionMs: 0,
    positionServerTs: 0,
    isPlaying: true,
    volume: 1,
    queue: ['track-1'],
    queueIndex: 0,
    devices: [{ deviceId: 'mac', deviceName: 'Mac - Feishin', lastSeen: 0 }],
  } as LiveSyncGroupState;

  beforeEach(() => {
    liveSyncService.requestTakeover.mockClear();
    act(() => useRoutePickerStore.getState().close());
    liveSyncStore.setState({
      enabled: true,
      connected: true,
      isOwner: false,
      sessions: [],
      group: remoteGroup,
    });
  });

  afterEach(() => {
    act(() => useRoutePickerStore.getState().close());
    liveSyncStore.setState({ group: null, isOwner: false });
  });

  it('bietet das spielende Geraet an und uebernimmt die Session mit resume', async () => {
    act(() => useRoutePickerStore.getState().open());
    render(<RoutePickerSheet />);
    expect(screen.getByText('Mac - Feishin')).toBeTruthy();
    fireEvent.press(screen.getByText('Play here'));
    expect(liveSyncService.requestTakeover).toHaveBeenCalledWith({ resume: true });
    expect(useRoutePickerStore.getState().isOpen).toBe(false);
    await flush();
  });

  it('bietet keinen Takeover an, wenn dieses Geraet selbst spielt', async () => {
    liveSyncStore.setState({ isOwner: true });
    act(() => useRoutePickerStore.getState().open());
    render(<RoutePickerSheet />);
    expect(screen.queryByText('Play here')).toBeNull();
    await flush();
  });
});

describe('RoutePickerSheet: Live Sync devices', () => {
  const selfDeviceId = deviceIdentityStore.getState().deviceId;
  const group = {
    sessionId: 'default',
    activeDeviceId: selfDeviceId,
    epoch: 1,
    trackId: 'track-1',
    positionMs: 0,
    positionServerTs: 0,
    isPlaying: true,
    volume: 1,
    queue: ['track-1'],
    queueIndex: 0,
    devices: [
      { deviceId: selfDeviceId, deviceName: 'Fairphone', lastSeen: 0 },
      { deviceId: 'stereo', deviceName: 'Stereoanlage', lastSeen: 0 },
      { deviceId: 'mac', deviceName: 'Mac - Feishin', lastSeen: 0 },
    ],
  } as LiveSyncGroupState;

  beforeEach(() => {
    liveSyncService.requestHandoff.mockClear();
    act(() => useRoutePickerStore.getState().close());
    liveSyncStore.setState({
      enabled: true,
      connected: true,
      isOwner: true,
      sessions: [],
      group,
    });
  });

  afterEach(() => {
    act(() => useRoutePickerStore.getState().close());
    liveSyncStore.setState({ group: null, isOwner: false });
  });

  it('listet die uebrigen Geraete und uebergibt die Session beim Antippen', async () => {
    act(() => useRoutePickerStore.getState().open());
    render(<RoutePickerSheet />);
    expect(screen.queryByTestId(`livesync-device-row-${selfDeviceId}`)).toBeNull();
    expect(screen.getByTestId('livesync-device-row-mac')).toBeTruthy();
    fireEvent.press(screen.getByText('Stereoanlage'));
    expect(liveSyncService.requestHandoff).toHaveBeenCalledWith('stereo', { resume: true });
    expect(useRoutePickerStore.getState().isOpen).toBe(false);
    await flush();
  });

  it('listet das spielende Geraet nicht doppelt', async () => {
    liveSyncStore.setState({ isOwner: false, group: { ...group, activeDeviceId: 'mac' } });
    act(() => useRoutePickerStore.getState().open());
    render(<RoutePickerSheet />);
    expect(screen.getAllByText('Mac - Feishin')).toHaveLength(1);
    expect(screen.queryByTestId('livesync-device-row-mac')).toBeNull();
    expect(screen.getByTestId('livesync-device-row-stereo')).toBeTruthy();
    await flush();
  });

  it.each([
    ['Live Sync aus ist', { enabled: false }],
    ['keine Verbindung besteht', { connected: false }],
  ])('zeigt keine Geraete, wenn %s', async (_label, state) => {
    liveSyncStore.setState(state);
    act(() => useRoutePickerStore.getState().open());
    render(<RoutePickerSheet />);
    expect(screen.queryAllByTestId(/livesync-device-row-/)).toHaveLength(0);
    await flush();
  });
});
