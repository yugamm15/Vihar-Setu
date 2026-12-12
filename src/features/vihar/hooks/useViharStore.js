import { create } from 'zustand';
import { viharService } from '../services/viharService';
import { storage } from '../../../core/storage/asyncStorage';
import { getFreshFix, checkGate, describeStartGateFailure, cleanServerError } from '../services/gpsGate';
import { checkViharPayloadEndpoints } from '../services/routeRules';

export const useViharStore = create((set, get) => ({
  activeVihar: null, // null when no vihar is running (idle state)
  scheduledVihars: [],
  // True once scheduled Vihars were fetched from the server at least once (wake-up alarm sync).
  scheduledLoaded: false,
  isLoading: false,
  error: null,
  isAlarmTriggered: false,
  invitations: [], // pending Vihar invitations for this sevika
  lastInviteResults: null, // result of the latest "invite sevikas" call

  /**
   * Load active and planned vihars from Supabase
   */
  loadViharState: async (userId) => {
    if (!userId) return;
    set({ isLoading: true, error: null });

    try {
      const { data: active } = await viharService.getActiveVihar(userId);
      const { data: scheduled, error: scheduledError } = await viharService.getScheduledVihars(userId);
      const { data: invitations } = await viharService.getMyInvitations();

      set({
        activeVihar: active || null,
        // Offline / failed fetch: keep what we had so wake-up alarms are not wiped.
        scheduledVihars: scheduledError ? get().scheduledVihars : scheduled || [],
        scheduledLoaded: get().scheduledLoaded || !scheduledError,
        invitations: invitations || [],
        isLoading: false,
      });
    } catch (e) {
      console.warn('[ViharStore] loadViharState error:', e);
      set({ isLoading: false });
    }
  },

  // ---------------------------------------------------------------------------
  // Group Vihar invitations
  // ---------------------------------------------------------------------------

  /** Invite sevikas by mobile number. Returns { results, error } and never throws. */
  inviteSevikas: async (viharId, phones) => {
    const list = (phones || []).map((p) => String(p || '').trim()).filter(Boolean);
    if (!viharId || !list.length) return null;
    const { data, error } = await viharService.inviteSevaks(viharId, list);
    const result = {
      results: data?.results || [],
      error: error ? cleanServerError(error, 'Could not send invitations.') : null,
    };
    set({ lastInviteResults: result });
    return result;
  },

  loadInvitations: async () => {
    const { data } = await viharService.getMyInvitations();
    set({ invitations: data || [] });
    return data || [];
  },

  /** Accept or reject. On accept the shared Vihar appears in her Vihar tab (and starts tracking if running). */
  respondToInvitation: async (userId, invitationId, accept) => {
    const { error } = await viharService.respondToInvitation(invitationId, accept);
    if (error) {
      await get().loadInvitations();
      return { ok: false, error: cleanServerError(error, 'Could not answer the invitation.') };
    }
    set({ invitations: get().invitations.filter((i) => i.invitation_id !== invitationId) });
    if (accept) await get().loadViharState(userId);
    return { ok: true, error: null };
  },

  /** A joined sevika leaves a group Vihar (the creator cancels instead). */
  leaveGroupVihar: async (userId, viharId) => {
    const { error } = await viharService.leaveVihar(viharId);
    if (error) return { ok: false, error: cleanServerError(error, 'Could not leave the Vihar.') };
    await get().loadViharState(userId);
    return { ok: true, error: null };
  },

  clearInviteResults: () => set({ lastInviteResults: null }),

  /**
   * Start an Immediate Vihar
   */
  startImmediateVihar: async (userId, payload) => {
    set({ isLoading: true, error: null });
    const fail = (message) => {
      set({ isLoading: false, error: message });
      return false;
    };

    const endpoints = checkViharPayloadEndpoints(payload);
    if (!endpoints.ok) return fail(endpoints.message);

    // 100 m start rule: the phone must be at the starting point.
    let fix;
    try {
      fix = await getFreshFix();
    } catch (e) {
      return fail(e.message);
    }
    const gate = checkGate(fix, payload.source_lat, payload.source_lng);
    if (!gate.within) return fail(describeStartGateFailure(gate, fix));

    const clientUuid = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
    const durationMins = payload.estimated_duration_mins || 60;
    const { data: started, error } = await viharService.startViharRPC({
      client_uuid: clientUuid,
      source_name: payload.source_name,
      source_lat: payload.source_lat,
      source_lng: payload.source_lng,
      dest_name: payload.dest_name,
      dest_lat: payload.dest_lat,
      dest_lng: payload.dest_lng,
      expected_arrival: new Date(Date.now() + durationMins * 60000).toISOString(),
      notes: payload.notes || '',
      route_geometry: payload.planned_route_polyline || '',
      total_distance_km: payload.total_distance_km || 0,
      estimated_duration_mins: durationMins,
      participant_ids: [],
      device_lat: fix.latitude,
      device_lng: fix.longitude,
      accuracy: fix.accuracy,
      fix_time: fix.fixTime,
      is_mock: fix.isMock,
    });
    if (error || !started?.vihar_id) {
      return fail(cleanServerError(error, 'Failed to start Vihar. Please try again.'));
    }

    const lastInviteResults = await get().inviteSevikas(started.vihar_id, payload.invitePhones);
    const { data } = await viharService.getActiveVihar(userId);
    set({
      lastInviteResults,
      activeVihar: data || {
        ...payload,
        id: started.vihar_id,
        user_id: userId,
        status: 'ACTIVE',
        safety_status: 'SAFE',
        started_at: started.started_at || new Date().toISOString(),
      },
      isLoading: false,
      error: null,
    });
    return true;
  },

  /**
   * Schedule a Future Vihar with 30-min Alarm
   */
  scheduleFutureVihar: async (userId, payload) => {
    const endpoints = checkViharPayloadEndpoints(payload);
    if (!endpoints.ok) {
      set({ isLoading: false, error: endpoints.message });
      return false;
    }
    set({ isLoading: true, error: null });
    const { data, error } = await viharService.createVihar(userId, {
      ...payload,
      status: 'PLANNED',
    });

    if (error || !data) {
      set({
        isLoading: false,
        error: error?.message || 'Failed to schedule Vihar. Please try again.',
      });
      return false;
    }

    const lastInviteResults = await get().inviteSevikas(data.id, payload.invitePhones);
    const currentScheduled = get().scheduledVihars;
    set({
      lastInviteResults,
      scheduledVihars: [{ ...data, is_creator: true }, ...currentScheduled],
      isLoading: false,
      error: null,
    });
    return true;
  },

  /**
   * Update a scheduled Vihar
   */
  updateScheduledVihar: async (userId, viharId, payload) => {
    if (payload?.source_lat != null && payload?.dest_lat != null) {
      const endpoints = checkViharPayloadEndpoints(payload);
      if (!endpoints.ok) {
        set({ isLoading: false, error: endpoints.message });
        return false;
      }
    }
    set({ isLoading: true, error: null });
    const { data, error } = await viharService.updateScheduledVihar(userId, viharId, payload);

    if (error || !data) {
      set({
        isLoading: false,
        error: error?.message || 'Failed to update scheduled Vihar. Please try again.',
      });
      return false;
    }

    set({
      scheduledVihars: get().scheduledVihars.map((vihar) =>
        vihar.id === viharId ? data : vihar
      ),
      isLoading: false,
      error: null,
    });
    return true;
  },

  /**
   * Start a Scheduled Vihar
   */
  startScheduled: async (viharId) => {
    set({ isLoading: true, error: null });
    const fail = (message) => {
      set({ isLoading: false, error: message });
      return false;
    };

    // 100 m start rule: the phone must be at the starting point.
    const scheduled = get().scheduledVihars.find((v) => v.id === viharId);
    let fix;
    try {
      fix = await getFreshFix();
    } catch (e) {
      return fail(e.message);
    }
    if (scheduled) {
      const gate = checkGate(fix, scheduled.source_lat, scheduled.source_lng);
      if (!gate.within) return fail(describeStartGateFailure(gate, fix));
    }

    const { data, error } = await viharService.startScheduledVihar(viharId, fix);

    if (error || !data) {
      return fail(cleanServerError(error, 'Failed to start the scheduled Vihar.'));
    }

    const filtered = get().scheduledVihars.filter((v) => v.id !== viharId);
    set({
      activeVihar: data,
      scheduledVihars: filtered,
      isLoading: false,
    });
    return true;
  },

  /**
   * Complete Active Vihar
   */
  completeActiveVihar: async (viharId, stats) => {
    set({ isLoading: true, error: null });
    const { data, error } = await viharService.completeVihar(viharId, stats);
    if (error || !data) {
      set({
        isLoading: false,
        error: cleanServerError(error, 'Failed to complete Vihar. Please try again.'),
        endReasonRequired: /REASON_REQUIRED/.test(error?.message || ''),
      });
      return false;
    }

    set({
      activeVihar: null,
      isLoading: false,
      error: null,
      endReasonRequired: false,
    });
    return true;
  },

  /**
   * Cancel Scheduled Vihar
   */
  cancelScheduled: async (viharId) => {
    set({ isLoading: true });
    const result = await viharService.cancelScheduledVihar(viharId);
    if (!result.success) {
      set({
        isLoading: false,
        error: result.error?.message || 'Failed to cancel scheduled Vihar.',
      });
      return false;
    }
    const filtered = get().scheduledVihars.filter((v) => v.id !== viharId);
    set({
      scheduledVihars: filtered,
      isLoading: false,
    });
    return true;
  },

  activeEmergency: null,

  /**
   * Trigger Real Emergency SOS (Multi-Tier Women Safety Engine)
   */
  triggerEmergency: async ({ userId, viharId, latitude, longitude, batteryPercentage, triggerType, notes }) => {
    set({ isLoading: true });
    const { data, error } = await viharService.triggerEmergencySOS({
      userId,
      viharId,
      latitude,
      longitude,
      batteryPercentage,
      triggerType,
      notes,
    });

    if (error || !data) {
      set({ isLoading: false, error: error?.message || 'Emergency broadcast failed' });
      return null;
    }

    const currentActive = get().activeVihar;
    if (currentActive && currentActive.id === viharId) {
      set({
        activeVihar: { ...currentActive, safety_status: 'EMERGENCY' },
      });
    }

    set({
      activeEmergency: data,
      isLoading: false,
      error: null,
    });
    return data;
  },

  /**
   * Disarm / Cancel Emergency by Sevak (e.g. False Alarm or Safe Recovery)
   */
  disarmEmergency: async (emergencyId, viharId, reason) => {
    set({ isLoading: true });
    const { error } = await viharService.cancelEmergencyBySevak(emergencyId, viharId, reason);
    if (error) {
      set({ isLoading: false, error: error.message || 'Failed to disarm emergency.' });
      return false;
    }

    const currentActive = get().activeVihar;
    if (currentActive && currentActive.id === viharId) {
      set({
        activeVihar: { ...currentActive, safety_status: 'SAFE' },
      });
    }

    set({
      activeEmergency: null,
      isLoading: false,
      error: null,
    });
    return true;
  },

  /**
   * Put a freshly started vihar (from ViharDetails / start_vihar RPC) into the store.
   * useViharTrackingLifecycle watches activeVihar and starts / stops GPS tracking.
   */
  setActiveVihar: (vihar) => {
    set({ activeVihar: vihar || null, error: null });
  },

  clearActiveVihar: () => {
    set({ activeVihar: null, activeEmergency: null });
  },

  /**
   * Trigger Pre-Vihar 30-min Alarm state
   */
  setAlarmTriggered: (triggered) => {
    set({ isAlarmTriggered: triggered });
  },
}));
