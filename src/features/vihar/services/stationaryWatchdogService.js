import { calculateDistanceMeters } from '../../../core/geo/geoUtils';
import { alertEffectsService } from './alertEffectsService';
import { reportViharAlert, newEpisodeId } from './viharAlertReporter';

/**
 * Stationary (halt) watchdog.
 *
 * If the sevak stays within HALT_RADIUS_M of one spot for HALT_MINUTES while a vihar is
 * active and no hold is running:
 *   1. local alarm notification + "Are you safe?" screen on the device
 *   2. STATIONARY alert → server notifies the area Vihar Admin
 *   3. if not answered within RESPONSE_SECONDS → STATIONARY_UNRESPONSIVE → server notifies
 *      the area Vihar Admin and all Super Admins (critical).
 *
 * The check runs on a timer, not only on GPS fixes: Android stops delivering fixes when the
 * phone does not move (distanceFilter), which is exactly the case we need to catch.
 */

export const HALT_MINUTES = 5;
export const HALT_RADIUS_M = 30;
export const RESPONSE_SECONDS = 120;
const TICK_MS = 15000;
const MAX_ACCURACY_M = 60;

class StationaryWatchdogService {
  constructor() {
    this.listeners = new Set();
    this.timerId = null;
    this.viharId = null;
    this.holdActive = false;
    this._resetAnchor();
  }

  _resetAnchor(coords = null) {
    this.anchor = coords ? { latitude: coords.latitude, longitude: coords.longitude } : null;
    this.anchorSince = coords ? Date.now() : null;
    this.lastCoords = coords || this.lastCoords || null;
    this.alertActive = false;
    this.alertRaisedAt = null;
    this.escalated = false;
    this.episodeId = null;
  }

  start(viharId) {
    this.viharId = viharId;
    this._resetAnchor();
    if (!this.timerId) {
      this.timerId = setInterval(() => this._tick(), TICK_MS);
    }
    this._notify({ type: 'STARTED' });
  }

  stop() {
    if (this.timerId) {
      clearInterval(this.timerId);
      this.timerId = null;
    }
    const hadAlert = this.alertActive;
    this.viharId = null;
    this._resetAnchor();
    if (hadAlert) alertEffectsService.clearHalt();
    this._notify({ type: 'STOPPED' });
  }

  setHoldActive(active) {
    const next = Boolean(active);
    if (next === this.holdActive) return;
    this.holdActive = next;
    if (next && this.alertActive) {
      // Sevak started a planned hold from the "Are you safe?" screen.
      this._resolve('Hold started');
    }
    this._resetAnchor(this.lastCoords);
    this._notify({ type: next ? 'HOLD_ACTIVE' : 'HOLD_ENDED' });
  }

  /** Feed every GPS fix. */
  updatePosition(coords) {
    if (!coords || !Number.isFinite(coords.latitude) || !Number.isFinite(coords.longitude)) return;
    if (Number.isFinite(coords.accuracy) && coords.accuracy > MAX_ACCURACY_M) return;
    this.lastCoords = coords;

    if (!this.anchor) {
      this._resetAnchor(coords);
      return;
    }

    const moved = calculateDistanceMeters(
      this.anchor.latitude,
      this.anchor.longitude,
      coords.latitude,
      coords.longitude
    );

    if (moved > HALT_RADIUS_M) {
      if (this.alertActive) this._resolve('Movement resumed');
      this._resetAnchor(coords);
      this._notify({ type: 'MOVING' });
    }
  }

  _tick() {
    if (!this.viharId || this.holdActive || !this.anchorSince) return;
    const now = Date.now();
    const haltedSeconds = (now - this.anchorSince) / 1000;

    if (!this.alertActive && haltedSeconds >= HALT_MINUTES * 60) {
      this.alertActive = true;
      this.alertRaisedAt = now;
      this.episodeId = newEpisodeId('halt');
      const minutes = Math.round(haltedSeconds / 60);
      alertEffectsService.haltAlarm(minutes);
      reportViharAlert({
        viharId: this.viharId,
        type: 'STATIONARY',
        latitude: this.anchor?.latitude,
        longitude: this.anchor?.longitude,
        durationSeconds: haltedSeconds,
        episodeId: this.episodeId,
      });
      this._notify({
        type: 'TRIGGER_SAFETY_CHECK',
        elapsedMinutes: minutes,
        responseSeconds: RESPONSE_SECONDS,
        coords: this.anchor,
      });
      return;
    }

    if (this.alertActive && !this.escalated && now - this.alertRaisedAt >= RESPONSE_SECONDS * 1000) {
      this._escalate();
    }
  }

  _escalate() {
    if (this.escalated || !this.viharId) return;
    this.escalated = true;
    const haltedSeconds = this.anchorSince ? (Date.now() - this.anchorSince) / 1000 : 0;
    alertEffectsService.haltEscalated();
    reportViharAlert({
      viharId: this.viharId,
      type: 'STATIONARY_UNRESPONSIVE',
      latitude: this.anchor?.latitude,
      longitude: this.anchor?.longitude,
      durationSeconds: haltedSeconds,
      episodeId: this.episodeId,
    });
    this._notify({ type: 'ESCALATED_TO_ADMIN', elapsedMinutes: Math.round(haltedSeconds / 60) });
  }

  _resolve(reason) {
    if (!this.alertActive) return;
    const haltedSeconds = this.anchorSince ? (Date.now() - this.anchorSince) / 1000 : 0;
    if (this.viharId) {
      reportViharAlert({
        viharId: this.viharId,
        type: 'STATIONARY_RESOLVED',
        latitude: this.lastCoords?.latitude,
        longitude: this.lastCoords?.longitude,
        durationSeconds: haltedSeconds,
        episodeId: this.episodeId,
        message: reason,
      });
    }
    alertEffectsService.clearHalt();
    this.alertActive = false;
    this.escalated = false;
    this.episodeId = null;
    this._notify({ type: 'DISARMED', reason });
  }

  /** Sevak pressed "I am safe" – restart the 5 minute window from now. */
  acknowledgeSafe() {
    this._resolve('Sevak confirmed safe');
    this._resetAnchor(this.lastCoords);
    this._notify({ type: 'ACKNOWLEDGED_SAFE' });
  }

  /** Manual escalation from the screen ("I need help"). */
  escalateNow() {
    if (!this.alertActive) {
      this.alertActive = true;
      this.alertRaisedAt = Date.now();
      this.episodeId = newEpisodeId('halt');
    }
    this._escalate();
  }

  getSnapshot() {
    return {
      isWatching: Boolean(this.viharId),
      holdActive: this.holdActive,
      stationarySince: this.anchorSince && this.alertActive ? new Date(this.anchorSince).toISOString() : null,
      haltedSeconds: this.anchorSince ? Math.round((Date.now() - this.anchorSince) / 1000) : 0,
      alertActive: this.alertActive,
      escalated: this.escalated,
    };
  }

  subscribe(callback) {
    this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  }

  _notify(event) {
    this.listeners.forEach((cb) => {
      try {
        cb(event, this.getSnapshot());
      } catch (err) {
        console.warn('[StationaryWatchdog] listener error:', err?.message);
      }
    });
  }

  reset() {
    this._resetAnchor(this.lastCoords);
  }
}

export const stationaryWatchdogService = new StationaryWatchdogService();
