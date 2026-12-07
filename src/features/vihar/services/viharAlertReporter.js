import { supabase } from '../../../core/config/supabase';
import { offlineSyncService } from './offlineSyncService';

/**
 * Sends a deviation / halt alert to the server through the report_vihar_alert RPC.
 * The RPC writes route_events, updates vihar_live_state and fans out notifications
 * (level 3 / unresponsive halt → area Vihar Admin + Super Admins).
 *
 * If the device is offline (or the call fails with a transient error) the alert is queued
 * and replayed by offlineSyncService ('VIHAR_ALERT').
 *
 * @param {object} alert
 * @param {string} alert.viharId
 * @param {'DEVIATION'|'DEVIATION_RESOLVED'|'STATIONARY'|'STATIONARY_UNRESPONSIVE'|'STATIONARY_RESOLVED'} alert.type
 */
export async function reportViharAlert({
  viharId,
  type,
  level = null,
  distanceMeters = null,
  latitude = null,
  longitude = null,
  durationSeconds = null,
  episodeId = null,
  message = null,
}) {
  if (!viharId || !type) return { queued: false, error: 'missing vihar/type' };

  const payload = {
    p_vihar_id: viharId,
    p_alert_type: type,
    p_level: level,
    p_distance_m: distanceMeters == null ? null : Math.round(distanceMeters),
    p_latitude: latitude,
    p_longitude: longitude,
    p_duration_seconds: durationSeconds == null ? null : Math.round(durationSeconds),
    p_episode_id: episodeId,
    p_message: message,
  };

  if (!offlineSyncService.isOnline) {
    await offlineSyncService.enqueue('VIHAR_ALERT', payload);
    return { queued: true };
  }

  try {
    const { data, error } = await supabase.rpc('report_vihar_alert', payload);
    if (error) {
      const code = String(error.code || '');
      // Data / permission errors will never succeed on retry.
      if (code.startsWith('22') || code.startsWith('23') || code === '42501') {
        console.warn('[ViharAlert] rejected:', error.message);
        return { queued: false, error };
      }
      await offlineSyncService.enqueue('VIHAR_ALERT', payload);
      return { queued: true, error };
    }
    return { queued: false, data };
  } catch (e) {
    await offlineSyncService.enqueue('VIHAR_ALERT', payload);
    return { queued: true, error: e };
  }
}

export const newEpisodeId = (prefix) =>
  `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
