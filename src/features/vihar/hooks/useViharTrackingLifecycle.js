import { useEffect } from 'react';
import { useViharStore } from './useViharStore';
import { useAuthStore } from '../../auth/hooks/useAuthStore';
import { locationTelemetryService } from '../services/locationTelemetryService';
import { holdService } from '../services/holdService';
import { subViharService } from '../services/subViharService';
import notifee from '@notifee/react-native';
import { useNotificationStore } from '../../notifications/hooks/useNotificationStore';
import { viharAlarmService } from '../services/viharAlarmService';

// Group Vihar events sent by the database (see 20260926_group_vihar_invitations.sql).
const GROUP_EVENTS = new Set([
  'VIHAR_INVITE',
  'VIHAR_INVITE_ACCEPTED',
  'VIHAR_INVITE_REJECTED',
  'VIHAR_MEMBER_LEFT',
  'VIHAR_JOIN_REQUEST',
  'VIHAR_JOIN_APPROVED',
  'VIHAR_JOIN_DECLINED',
  'VIHAR_STARTED',
  'VIHAR_ENDED',
  'VIHAR_CANCELLED',
]);

/**
 * Single owner of the GPS tracking lifecycle for the sevak app.
 * Mounted once in SevakNavigator. Starts tracking whenever the store has an ACTIVE vihar
 * (fresh start, app restart, scheduled vihar started) and stops it when the vihar ends.
 * Screens never start/stop tracking themselves – they only subscribe.
 */
export function useViharTrackingLifecycle() {
  const userId = useAuthStore((s) => s.user?.id);
  const activeVihar = useViharStore((s) => s.activeVihar);
  const loadViharState = useViharStore((s) => s.loadViharState);

  // Restore an already running vihar after an app restart.
  useEffect(() => {
    if (userId) loadViharState(userId);
  }, [userId, loadViharState]);

  // 30-minute wake-up alarms: keep one alarm per scheduled Vihar (created or accepted),
  // moved when the Vihar is edited and removed when it is cancelled, started or left.
  const scheduledVihars = useViharStore((s) => s.scheduledVihars);
  const scheduledLoaded = useViharStore((s) => s.scheduledLoaded);
  useEffect(() => {
    if (userId && scheduledLoaded) viharAlarmService.sync(scheduledVihars);
  }, [userId, scheduledLoaded, scheduledVihars]);

  // "I'm awake" button on the wake-up alarm while the app is open.
  useEffect(() => notifee.onForegroundEvent((event) => {
    viharAlarmService.handleEvent(event);
  }), []);

  // Group Vihar: when another sevika starts / ends the shared Vihar, or an invitation
  // arrives, reload so this phone starts / stops tracking and shows the change.
  useEffect(() => {
    if (!userId) return undefined;
    let lastSeenId = useNotificationStore.getState().notifications?.[0]?.id;
    let timer = null;
    const unsubscribe = useNotificationStore.subscribe((state) => {
      const latest = state.notifications?.[0];
      if (!latest || latest.id === lastSeenId) return;
      lastSeenId = latest.id;
      const event = latest.metadata?.event;
      if (!GROUP_EVENTS.has(event)) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        useViharStore.getState().loadViharState(userId);
      }, 800);
    });
    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, [userId]);

  const viharId = activeVihar?.status && activeVihar.status !== 'ACTIVE' ? null : activeVihar?.id;

  useEffect(() => {
    let cancelled = false;

    if (!viharId || !userId) {
      if (locationTelemetryService.isTracking) locationTelemetryService.stopTracking();
      return undefined;
    }

    (async () => {
      let subViharId = null;
      try {
        const { data } = await subViharService.getActiveSubVihar(viharId);
        subViharId = data?.id || null;
      } catch {
        // optional
      }
      if (cancelled) return;

      await locationTelemetryService.startTracking({
        viharId,
        subViharId,
        vihar: useViharStore.getState().activeVihar,
        // Scheduled Vihars keep the map route they were planned with (deviation checks).
        route: useViharStore.getState().activeVihar?.planned_route_polyline || null,
      });

      try {
        const { data: hold } = await holdService.getActiveHold(viharId);
        if (!cancelled) locationTelemetryService.setHoldActive(Boolean(hold));
      } catch {
        // optional
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [viharId, userId]);
}
