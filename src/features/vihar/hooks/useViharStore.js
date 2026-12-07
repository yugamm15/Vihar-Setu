import { create } from 'zustand';
import { viharService } from '../services/viharService';
import { storage } from '../../../core/storage/asyncStorage';

export const useViharStore = create((set, get) => ({
  activeVihar: null, // null when no vihar is running (idle state)
  scheduledVihars: [],
  isLoading: false,
  error: null,
  isAlarmTriggered: false,

  /**
   * Load active and planned vihars from Supabase
   */
  loadViharState: async (userId) => {
    if (!userId) return;
    set({ isLoading: true, error: null });

    try {
      const { data: active } = await viharService.getActiveVihar(userId);
      const { data: scheduled } = await viharService.getScheduledVihars(userId);

      set({
        activeVihar: active || null,
        scheduledVihars: scheduled || [],
        isLoading: false,
      });
    } catch (e) {
      console.warn('[ViharStore] loadViharState error:', e);
      set({ isLoading: false });
    }
  },

  /**
   * Start an Immediate Vihar
   */
  startImmediateVihar: async (userId, payload) => {
    set({ isLoading: true, error: null });
    const { data, error } = await viharService.createVihar(userId, {
      ...payload,
      status: 'ACTIVE',
    });

    if (error || !data) {
      set({
        isLoading: false,
        error: error?.message || 'Failed to start Vihar. Please try again.',
      });
      return false;
    }

    set({
      activeVihar: data,
      isLoading: false,
      error: null,
    });
    return true;
  },

  /**
   * Schedule a Future Vihar with 30-min Alarm
   */
  scheduleFutureVihar: async (userId, payload) => {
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

    const currentScheduled = get().scheduledVihars;
    set({
      scheduledVihars: [data, ...currentScheduled],
      isLoading: false,
      error: null,
    });
    return true;
  },

  /**
   * Update a scheduled Vihar
   */
  updateScheduledVihar: async (userId, viharId, payload) => {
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
    set({ isLoading: true });
    const { data, error } = await viharService.startScheduledVihar(viharId);

    if (error || !data) {
      set({ isLoading: false });
      return false;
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
    set({ isLoading: true });
    const { data, error } = await viharService.completeVihar(viharId, stats);
    if (error || !data) {
      set({
        isLoading: false,
        error: error?.message || 'Failed to complete Vihar. Please try again.',
      });
      return false;
    }

    set({
      activeVihar: null,
      isLoading: false,
      error: null,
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
