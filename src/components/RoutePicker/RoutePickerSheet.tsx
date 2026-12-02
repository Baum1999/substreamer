import Ionicons from '@react-native-vector-icons/ionicons/static';
import MaterialCommunityIcons from '@react-native-vector-icons/material-design-icons/static';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { Linking, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { Cast, useAudioRoute } from 'react-native-queue-player';
import { useTranslation } from 'react-i18next';

import {
  createSession,
  requestHandoff,
  requestTakeover,
  switchSession,
} from '../../services/liveSyncService';
import { deviceIdentityStore } from '../../store/deviceIdentityStore';
import { DEFAULT_SESSION_ID, liveSyncStore } from '../../store/liveSyncStore';
import { audioRouteToHardwareRoute, hardwareRouteKey } from '../../utils/hardwareRoutes';
import { BottomSheet } from '../BottomSheet';
import {
  CAST_ACTIVE_LOCAL_SUBTITLE,
  SHEET_TITLE,
  SYSTEM_ROUTE_ACTIVE_LOCAL_SUBTITLE,
  displayRowSubtitle,
  rowSubtitle,
  viaDevicesSuffix,
} from './copy';
import { type DisplayOnlyRoute, mergeHardwareRoutes } from './hardwareRouteMerge';
import { iconForHardwareRoute } from './iconForRoute';
import { RouteRow } from './RouteRow';
import { type RouteInfo, type RoutePickerTheme } from './types';
import { useRouteDiscovery } from './useRouteDiscovery';
import { useRoutePickerStore } from './useRoutePickerStore';
import { useRoutePickerTheme } from './useRoutePickerTheme';

/**
 * How long the picker stays open after a successful connect so the newly active
 * route's highlight paints before dismissal.
 */
const ACTIVE_HIGHLIGHT_HOLD_MS = 600;

export interface RoutePickerSheetProps {
  /** Optional theme override; falls back to the app theme. */
  theme?: Partial<RoutePickerTheme>;
}

/**
 * Audio route picker bottom sheet. Mounts once at the root layout (self-
 * contained, like the app's other global sheets); any screen opens it via
 * `useRoutePickerStore().open()`. Discovery lives in an inner component so it
 * only runs while the sheet is open (our BottomSheet unmounts its children when
 * hidden). PIN entry for AirPlay pairing is inline; the sheet lifts above the
 * keyboard via the shared BottomSheet.
 */
export function RoutePickerSheet({ theme }: RoutePickerSheetProps = {}) {
  const t = useRoutePickerTheme(theme);
  const isOpen = useRoutePickerStore((s) => s.isOpen);
  const close = useRoutePickerStore((s) => s.close);
  return (
    <BottomSheet visible={isOpen} onClose={close} maxHeight="75%">
      {isOpen && <RoutePickerContent theme={t} onClose={close} />}
    </BottomSheet>
  );
}

function RoutePickerContent({ theme: t, onClose }: { theme: RoutePickerTheme; onClose: () => void }) {
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    },
    [],
  );

  const { routes, state, connect, disconnect, requestPermission } = useRouteDiscovery();
  const audioRoute = useAudioRoute();

  // iOS AirPlay / Bluetooth are OS-managed — they surface as the system audio
  // route, not a discovered receiver. The "AirPlay & Bluetooth" row stands in
  // for exactly those.
  const systemRouteActive =
    Platform.OS === 'ios' &&
    (audioRoute.kind === 'airplay' || audioRoute.kind.startsWith('bluetooth'));

  // On iOS, hide non-active AirPlay rows (they belong to the system picker
  // delegate row). The active AirPlay row stays so there's an in-sheet
  // disconnect target.
  const visibleRoutes = useMemo(
    () =>
      Platform.OS === 'ios'
        ? routes.filter((r) => r.protocol !== 'airplay' || r.isActive)
        : routes,
    [routes],
  );

  const localRoute = visibleRoutes[0];
  const effectiveLocalRoute =
    localRoute && systemRouteActive ? { ...localRoute, isActive: false } : localRoute;
  const discoveredRoutes = visibleRoutes.slice(1);
  const renderedRoutes = effectiveLocalRoute
    ? [effectiveLocalRoute, ...discoveredRoutes]
    : discoveredRoutes;
  const showSearching = state === 'scanning' && discoveredRoutes.length === 0;

  // LiveSync Route-Sharing (PROTOCOL.md v2.2): Dasselbe physische Ziel, das
  // auch Peers sehen, wird zu EINER Zeile zusammengeführt statt pro Peer
  // einer — die Zeile zeigt, über welche Geräte das Ziel erreichbar ist.
  const peerRoutes = liveSyncStore((s) => s.peerRoutes);
  const group = liveSyncStore((s) => s.group);
  const merged = useMemo(() => {
    const deviceNames = new Map(group?.devices.map((d) => [d.deviceId, d.deviceName]));
    const peers = Object.entries(peerRoutes).map(([deviceId, routes]) => ({
      deviceId,
      deviceName: deviceNames.get(deviceId) ?? deviceId,
      routes,
    }));
    return mergeHardwareRoutes({
      ownRoutes: discoveredRoutes,
      peers,
      ownAudioRoute: audioRouteToHardwareRoute(audioRoute),
      ownDeviceLabel: deviceIdentityStore.getState().deviceLabel,
    });
  }, [discoveredRoutes, peerRoutes, group, audioRoute]);

  const viaNamesFor = useCallback(
    (route: RouteInfo): string[] =>
      route.protocol === 'local' ? [] : (merged.viaByOwnKey[hardwareRouteKey(route)] ?? []),
    [merged],
  );

  const handleConnect = useCallback(
    (id: string, password?: string) => {
      connect(id, password)
        .then(() => {
          // Route is live + the row is marked active. Hold so its highlight
          // paints, then dismiss (which stops discovery via unmount).
          if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
          closeTimerRef.current = setTimeout(onClose, ACTIVE_HIGHLIGHT_HOLD_MS);
        })
        .catch((err: unknown) => {
          const code =
            err && typeof err === 'object' && 'code' in err
              ? (err as { code: unknown }).code
              : undefined;
          const isExpected =
            code === Cast.CastErrorCodes.AUTH_REQUIRED ||
            code === Cast.CastErrorCodes.CONNECT_FAILED;
          if (!isExpected) {
            // eslint-disable-next-line no-console
            console.warn('[RoutePicker] connect failed with unknown code', err);
          }
        });
    },
    [connect, onClose],
  );

  return (
    <View>
      <View style={styles.header}>
        <Text style={[styles.headerKicker, { color: t.textSubtle }]}>{SHEET_TITLE}</Text>
      </View>
      <View>
        <LiveSyncTakeoverRow theme={t} onClose={onClose} />
        {renderedRoutes.map((r, idx) => {
          const viaNames = viaNamesFor(r);
          const localOverride = localSubtitleOverride(r, systemRouteActive);
          const viaOverride =
            viaNames.length > 0 ? rowSubtitle(r) + viaDevicesSuffix(viaNames) : undefined;
          return (
            <View key={routeKey(r)}>
              <RouteRow
                route={r}
                subtitleOverride={localOverride ?? viaOverride}
                onConnect={handleConnect}
                onDisconnect={() => void disconnect()}
                theme={t}
              />
              {Platform.OS === 'ios' && idx === 0 && (
                <SystemPickerRow theme={t} active={systemRouteActive} routeName={audioRoute.name} />
              )}
            </View>
          );
        })}
        {merged.displayOnly.map((r) => (
          <PeerRouteRow key={`peer-${r.protocol}-${r.name}`} route={r} theme={t} />
        ))}
        <LiveSyncDeviceRows theme={t} onClose={onClose} />
      </View>
      {showSearching && (
        <View style={styles.empty}>
          <Text style={{ color: t.textSubtle }}>Looking for nearby devices…</Text>
        </View>
      )}
      {/* Never asked, or asked and not yet answered. Settings is the WRONG place to send
          anyone here: iOS only lists an app under Privacy > Local Network once it has
          asked, so an un-asked user finds no entry to toggle. Offer the prompt instead. */}
      {state === 'permission-pending' && (
        <View style={styles.empty}>
          <Text style={{ color: t.text, fontWeight: '600' }}>
            Allow Substreamer to find devices
          </Text>
          <Text style={{ color: t.textSubtle, fontSize: 12, marginTop: 4, textAlign: 'center' }}>
            Chromecast and speakers are discovered on your local network.
          </Text>
          <Pressable
            testID="route-picker-request-permission"
            onPress={() => { void requestPermission(); }}
            accessibilityRole="button"
            hitSlop={8}
          >
            <Text style={{ color: t.accent, fontSize: 13, marginTop: 8, fontWeight: '600' }}>
              Allow Local Network access
            </Text>
          </Pressable>
        </View>
      )}
      {state === 'permission-denied' && (
        <View style={styles.empty}>
          <Text style={{ color: t.errorIndicator, fontWeight: '600' }}>
            Local Network access is off
          </Text>
          {/* Only once genuinely denied has the app been asked, so it now HAS an entry in
              Settings and sending the user there actually leads somewhere. */}
          <Pressable
            testID="route-picker-open-settings"
            onPress={() => { void Linking.openSettings(); }}
            accessibilityRole="button"
            hitSlop={8}
          >
            <Text style={{ color: t.accent, fontSize: 12, marginTop: 4 }}>
              Turn on Local Network for Substreamer in Settings.
            </Text>
          </Pressable>
        </View>
      )}
      {state === 'error' && (
        <View style={styles.empty}>
          <Text style={{ color: t.errorIndicator, fontSize: 12 }}>Cast unavailable on this build</Text>
        </View>
      )}
      <LiveSyncSessionsSection theme={t} onClose={onClose} />
    </View>
  );
}

/**
 * Live Sync: Spielt ein anderes Gerät die abonnierte Session, ist es das
 * eigentliche Ausgabeziel - es steht deshalb oben in "Listening on", mit
 * Takeover, der die Session an Position übernimmt (PROTOCOL.md v1.1, resume).
 */
function LiveSyncTakeoverRow({
  theme,
  onClose,
}: {
  theme: RoutePickerTheme;
  onClose: () => void;
}) {
  const { t } = useTranslation();

  const enabled = liveSyncStore((s) => s.enabled);
  const connected = liveSyncStore((s) => s.connected);
  const isOwner = liveSyncStore((s) => s.isOwner);
  const group = liveSyncStore((s) => s.group);

  const handleTakeover = useCallback(() => {
    requestTakeover({ resume: true });
    onClose();
  }, [onClose]);

  if (!enabled || !connected || isOwner || !group?.activeDeviceId) return null;

  const owner = group.devices.find((d) => d.deviceId === group.activeDeviceId);

  return (
    <View style={[styles.row, { borderBottomColor: theme.border }]}>
      <View style={[styles.iconBox, { backgroundColor: theme.surface }]}>
        <MaterialCommunityIcons name="devices" size={22} color={theme.accent} />
      </View>
      <View style={styles.labelStack}>
        <Text style={{ color: theme.text, fontSize: 15, fontWeight: '600' }} numberOfLines={1}>
          {owner?.deviceName ?? group.activeDeviceId}
        </Text>
        <Text style={{ color: theme.textSubtle, fontSize: 12 }} numberOfLines={1}>
          {t('liveSyncOwnerBadge')}
        </Text>
      </View>
      <Pressable
        onPress={handleTakeover}
        accessibilityRole="button"
        hitSlop={8}
        style={({ pressed }) => pressed && styles.pressed}
      >
        <Text style={{ color: theme.accent, fontSize: 13, fontWeight: '600' }}>
          {t('liveSyncTakeOver')}
        </Text>
      </Pressable>
    </View>
  );
}

/**
 * Live Sync: die übrigen Geräte der Session, die gerade nicht spielen (z. B. die
 * Stereoanlage am NAS). Antippen übergibt die Session dorthin; das spielende
 * Gerät steht in LiveSyncTakeoverRow.
 */
function LiveSyncDeviceRows({
  theme,
  onClose,
}: {
  theme: RoutePickerTheme;
  onClose: () => void;
}) {
  const { t } = useTranslation();

  const enabled = liveSyncStore((s) => s.enabled);
  const connected = liveSyncStore((s) => s.connected);
  const group = liveSyncStore((s) => s.group);
  const selfDeviceId = deviceIdentityStore((s) => s.deviceId);

  const handleHandoff = useCallback(
    (deviceId: string) => {
      requestHandoff(deviceId, { resume: true });
      onClose();
    },
    [onClose],
  );

  if (!enabled || !connected || !group) return null;

  return group.devices
    .filter((d) => d.deviceId !== selfDeviceId && d.deviceId !== group.activeDeviceId)
    .map((device) => (
      <Pressable
        key={device.deviceId}
        testID={`livesync-device-row-${device.deviceId}`}
        onPress={() => handleHandoff(device.deviceId)}
        accessibilityRole="button"
        accessibilityLabel={`${t('liveSyncHandoff')}: ${device.deviceName}`}
        style={({ pressed }) => [
          styles.row,
          { borderBottomColor: theme.border },
          pressed && { backgroundColor: theme.surface },
        ]}
      >
        <View style={[styles.iconBox, { backgroundColor: theme.surface }]}>
          <MaterialCommunityIcons name="devices" size={22} color={theme.text} />
        </View>
        <View style={styles.labelStack}>
          <Text style={{ color: theme.text, fontSize: 15, fontWeight: '600' }} numberOfLines={1}>
            {device.deviceName}
          </Text>
        </View>
        <Text style={{ color: theme.accent, fontSize: 13, fontWeight: '600' }}>
          {t('liveSyncHandoff')}
        </Text>
      </Pressable>
    ));
}

/**
 * Live Sync "Play sessions" section: the account's play sessions plus the
 * "New session" action. Rendered only while Live Sync is enabled; tapping a
 * row switches the session (or creates one) and closes the sheet.
 */
function LiveSyncSessionsSection({
  theme,
  onClose,
}: {
  theme: RoutePickerTheme;
  onClose: () => void;
}) {
  const { t } = useTranslation();

  const enabled = liveSyncStore((s) => s.enabled);
  const connected = liveSyncStore((s) => s.connected);
  const currentSessionId = liveSyncStore((s) => s.sessionId);
  const sessions = liveSyncStore((s) => s.sessions);

  const handleSwitch = useCallback(
    (sessionId: string) => {
      switchSession(sessionId);
      onClose();
    },
    [onClose],
  );

  const handleCreate = useCallback(() => {
    createSession();
    onClose();
  }, [onClose]);

  if (!enabled) return null;

  return (
    <View style={styles.sessions}>
      <View style={styles.header}>
        <Text style={[styles.headerKicker, { color: theme.textSubtle }]}>
          {t('liveSyncSessionsTitle')}
        </Text>
      </View>
      <Text style={[styles.sessionHint, { color: theme.textSubtle }]}>
        {t('liveSyncSessionHint')}
      </Text>

      {sessions.map((session, index) => {
        const owner = session.devices.find((d) => d.deviceId === session.activeDeviceId);
        const isCurrent = session.sessionId === currentSessionId;
        const label =
          session.sessionId === DEFAULT_SESSION_ID
            ? t('liveSyncSharedSession')
            : t('liveSyncSessionLabel', { number: index });
        return (
          <Pressable
            key={session.sessionId}
            onPress={() => handleSwitch(session.sessionId)}
            disabled={!connected || isCurrent}
            style={({ pressed }) => [
              styles.sessionOption,
              index < sessions.length - 1 && { borderBottomColor: theme.border },
              pressed && styles.pressed,
            ]}
          >
            <View style={styles.sessionOptionTextWrap}>
              <Text style={[styles.sessionOptionText, { color: theme.text }]}>{label}</Text>
              <Text style={[styles.sessionOptionHint, { color: theme.textSubtle }]}>
                {session.activeDeviceId
                  ? t('liveSyncSessionOwner', {
                      device: owner?.deviceName ?? session.activeDeviceId,
                    })
                  : t('liveSyncSessionIdle')}
              </Text>
            </View>
            {session.isPlaying && <Ionicons name="play" size={16} color={theme.accent} />}
            {isCurrent && <Ionicons name="checkmark" size={20} color={theme.accent} />}
          </Pressable>
        );
      })}

      <Pressable
        onPress={handleCreate}
        disabled={!connected}
        style={({ pressed }) => [
          styles.sessionOption,
          pressed && styles.pressed,
          { opacity: connected ? 1 : 0.5 },
        ]}
      >
        <View style={styles.sessionOptionTextWrap}>
          <Text style={[styles.sessionOptionText, { color: theme.text }]}>
            {t('liveSyncNewSession')}
          </Text>
          <Text style={[styles.sessionOptionHint, { color: theme.textSubtle }]}>
            {t('liveSyncNewSessionHint')}
          </Text>
        </View>
        <Ionicons name="add-circle-outline" size={20} color={theme.textSubtle} />
      </Pressable>
    </View>
  );
}

function routeKey(r: RouteInfo): string {
  return r.id.length === 0 ? 'local' : r.id;
}

function localSubtitleOverride(route: RouteInfo, systemRouteActive: boolean): string | undefined {
  if (route.protocol !== 'local') return undefined;
  if (systemRouteActive) return SYSTEM_ROUTE_ACTIVE_LOCAL_SUBTITLE;
  if (!route.isActive) return CAST_ACTIVE_LOCAL_SUBTITLE;
  return undefined;
}

/**
 * Reine Anzeige-Zeile: Ziel, das nur Peer-Geräte sehen. Kein Connect — dieses
 * Gerät hat dazu keinen lokalen Receiver-Pfad (automatischer Wechsel über den
 * Pfad eines Peers ist ein späterer Schritt). Zeigt, über welche Geräte das
 * Ziel erreichbar ist und ob dort gerade abgespielt wird.
 */
function PeerRouteRow({ route, theme: t }: { route: DisplayOnlyRoute; theme: RoutePickerTheme }) {
  return (
    <View
      testID={`route-row-peer-${route.name}`}
      style={[styles.row, { borderBottomColor: t.border }]}
      accessibilityLabel={`${route.name}. Available via ${route.viaDeviceNames.join(', ')}`}
    >
      <View style={[styles.iconBox, { backgroundColor: t.surface }]}>
        <MaterialCommunityIcons
          name={iconForHardwareRoute(route)}
          size={22}
          color={route.isActive ? t.accent : t.text}
        />
      </View>
      <View style={styles.labelStack}>
        <Text style={{ color: t.text, fontSize: 15, fontWeight: '600' }} numberOfLines={1}>
          {route.name}
        </Text>
        <Text style={{ color: t.textSubtle, fontSize: 12 }} numberOfLines={1}>
          {displayRowSubtitle(route, route.viaDeviceNames)}
        </Text>
      </View>
      <View style={styles.accessory}>
        {route.isActive && (
          <MaterialCommunityIcons name="check-circle" size={20} color={t.activeIndicator} />
        )}
      </View>
    </View>
  );
}

/** iOS-only delegate row: opens Apple's system route picker (AirPlay/BT/wired). */function SystemPickerRow({
  theme,
  active,
  routeName,
}: {
  theme: RoutePickerTheme;
  active: boolean;
  routeName: string;
}) {
  const subtitle = active && routeName.length > 0 ? routeName : 'Open system picker';
  return (
    <Pressable
      testID="route-row-system-picker"
      onPress={() => {
        void Cast.showSystemPicker().catch(() => {});
      }}
      accessibilityRole="button"
      accessibilityLabel="Open AirPlay and Bluetooth device picker"
      accessibilityState={{ selected: active }}
      style={({ pressed }) => [
        styles.row,
        { borderBottomColor: theme.border },
        pressed && { backgroundColor: theme.surface },
      ]}
    >
      <View style={[styles.iconBox, { backgroundColor: theme.surface }]}>
        <MaterialCommunityIcons name="cast-audio" size={22} color={active ? theme.accent : theme.text} />
      </View>
      <View style={styles.labelStack}>
        <Text style={{ color: theme.text, fontSize: 15, fontWeight: '600' }} numberOfLines={1}>
          AirPlay & Bluetooth
        </Text>
        <Text style={{ color: theme.textSubtle, fontSize: 12 }} numberOfLines={1}>
          {subtitle}
        </Text>
      </View>
      <View style={styles.accessory}>
        {active ? (
          <MaterialCommunityIcons name="check-circle" size={20} color={theme.activeIndicator} />
        ) : (
          <MaterialCommunityIcons name="chevron-right" size={22} color={theme.textSubtle} />
        )}
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  header: {
    paddingHorizontal: 16,
    paddingBottom: 12,
  },
  headerKicker: {
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: 1.2,
    textTransform: 'uppercase',
  },
  empty: { padding: 32, alignItems: 'center' },
  sessions: {
    paddingTop: 8,
  },
  sessionHint: {
    fontSize: 12,
    lineHeight: 16,
    paddingHorizontal: 16,
    paddingBottom: 8,
  },
  sessionOption: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  sessionOptionTextWrap: { flex: 1, gap: 2 },
  sessionOptionText: { fontSize: 16, fontWeight: '500' },
  sessionOptionHint: { fontSize: 12 },
  pressed: { opacity: 0.6 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  iconBox: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  labelStack: { flex: 1, gap: 2 },
  accessory: { width: 28, alignItems: 'center', justifyContent: 'center' },
});
