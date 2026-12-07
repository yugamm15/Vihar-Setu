import { useEffect } from 'react';
import { useViharStore } from './useViharStore';
import { useAuthStore } from '../../auth/hooks/useAuthStore';
import { locationTelemetryService } from '../services/locationTelemetryService';
import { holdService } from '../services/holdService';
import { subViharService } from '../services/subViharService';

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
