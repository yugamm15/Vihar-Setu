import { distanceToPolyline, decodePolyline, calculateDistanceMeters } from '../../../core/geo/geoUtils';
import { alertEffectsService } from './alertEffectsService';
import { reportViharAlert, newEpisodeId } from './viharAlertReporter';

/**
 * Route Deviation Engine
 *
 * Checks every GPS fix against the planned walking route.
 *   Level 1  ≥ 50 m   → local alarm ("wrong direction")
 *   Level 2  ≥ 100 m  → louder local alarm, repeated every minute until acknowledged
 *   Level 3  ≥ 500 m  → critical alarm + area Vihar Admin and Super Admin are notified (server side)
 * Back within 35 m   → "back on route", episode closed.
 *
 * False alarm protection:
 *   - fixes with accuracy worse than 40 m are ignored
 *   - a level must be seen on ≥ 2 fixes spread over ≥ 8 s before it is raised
 *   - levels only step down when clearly below the threshold (hysteresis)
 *   - while a hold is active nothing is evaluated
 *   - if the planned route is only an approximate straight line (no road route was available),
 *     only the 500 m level is used, because 50/100 m off a straight line is normal on real roads.
 */

export const DEVIATION_THRESHOLDS_M = { 1: 50, 2: 100, 3: 500 };
const RETURN_TO_ROUTE_M = 35;
const STEP_DOWN_FACTOR = 0.8;
const SUSTAIN_MS = 8000;
const SUSTAIN_FIXES = 2;
const MAX_ACCURACY_M = 40;
const REPEAT_ALARM_MS = 60000;

export const DEVIATION_TIERS = { ON_TRACK: 0, TIER_1: 1, TIER_2: 2, TIER_3: 3 };

export const DEVIATION_STATUS = {
  ON_TRACK: 'ON_TRACK',
  WARNING_LEVEL_1: 'WARNING_LEVEL_1',
  CRITICAL_LEVEL_2: 'CRITICAL_LEVEL_2',
  CRITICAL_LEVEL_3: 'CRITICAL_LEVEL_3',
};

const STATUS_BY_LEVEL = [
  DEVIATION_STATUS.ON_TRACK,
  DEVIATION_STATUS.WARNING_LEVEL_1,
  DEVIATION_STATUS.CRITICAL_LEVEL_2,
  DEVIATION_STATUS.CRITICAL_LEVEL_3,
];

/** A route whose every vertex lies on the start→end chord is a straight-line fallback. */
export function isStraightLineRoute(points) {
  if (!points || points.length < 2) return false;
  if (points.length === 2) return true;
  const [sLng, sLat] = points[0];
  const [eLng, eLat] = points[points.length - 1];
  const chord = calculateDistanceMeters(sLat, sLng, eLat, eLng);
  if (chord < 200) return false;
  const chordLine = [points[0], points[points.length - 1]];
  return points.every(([lng, lat]) => distanceToPolyline({ latitude: lat, longitude: lng }, chordLine) < 3);
}

class RouteDeviationEngine {
  constructor() {
    this.polylinePoints = [];
    this.approximateRoute = false;
    this.listeners = new Set();
    this._resetState();
  }

  _resetState() {
    this.level = 0;
    this.distanceMeters = 0;
    this.maxDistanceMeters = 0;
    this.episodeId = null;
    this.episodeStartedAt = null;
    this.candidateLevel = 0;
    this.candidateSince = null;
    this.candidateFixes = 0;
    this.acknowledged = false;
    this.lastAlarmAt = 0;
    this.lastCoords = null;
  }

  /**
   * @param {string|Array} route encoded polyline, or array of [lng,lat] / {latitude,longitude}
   * @param {{approximate?: boolean}} options
   */
  setRoute(route, options = {}) {
    let points = [];
    if (typeof route === 'string' && route.length > 0) {
      try {
        points = decodePolyline(route);
      } catch (e) {
        console.warn('[DeviationEngine] Could not decode route polyline:', e?.message);
      }
    } else if (Array.isArray(route)) {
      points = route
        .map((p) => (Array.isArray(p) ? p : [p.longitude ?? p.lng, p.latitude ?? p.lat]))
        .filter(([lng, lat]) => Number.isFinite(lng) && Number.isFinite(lat));
    }
    this.polylinePoints = points;
    this.approximateRoute = Boolean(options.approximate) || isStraightLineRoute(points);
    this._notify();
  }

  hasRoute() {
    return this.polylinePoints.length >= 2;
  }

  clearRoute() {
    this.polylinePoints = [];
    this.approximateRoute = false;
    this.reset();
  }

  reset() {
    this._resetState();
    alertEffectsService.clearDeviation();
    this._notify();
  }

  _levelForDistance(distance) {
    if (this.approximateRoute) {
      return distance >= DEVIATION_THRESHOLDS_M[3] ? 3 : 0;
    }
    if (distance >= DEVIATION_THRESHOLDS_M[3]) return 3;
    if (distance >= DEVIATION_THRESHOLDS_M[2]) return 2;
    if (distance >= DEVIATION_THRESHOLDS_M[1]) return 1;
    return 0;
  }

  /**
   * Evaluate a GPS fix.
   * @param {{latitude:number, longitude:number, accuracy?:number}} coords
   * @param {string} viharId
   * @param {boolean} isHoldActive
   * @returns {number} current level 0-3
   */
  evaluateLocation(coords, viharId, isHoldActive = false) {
    if (!coords || !viharId || !this.hasRoute()) return this.level;
    if (isHoldActive) {
      this.candidateSince = null;
      this.candidateFixes = 0;
      return this.level;
    }
    if (Number.isFinite(coords.accuracy) && coords.accuracy > MAX_ACCURACY_M) return this.level;

    const distance = distanceToPolyline(
      { latitude: coords.latitude, longitude: coords.longitude },
      this.polylinePoints
    );
    this.distanceMeters = distance;
    this.lastCoords = coords;
    const now = Date.now();

    // 1. Back on route
    if (this.level > 0 && distance < RETURN_TO_ROUTE_M) {
      this._closeEpisode(viharId, coords);
      return this.level;
    }

    if (this.level > 0) this.maxDistanceMeters = Math.max(this.maxDistanceMeters, distance);

    const rawLevel = this._levelForDistance(distance);

    // 2. Step down (e.g. walking back from 500 m to 80 m) – no new alarm.
    if (rawLevel < this.level && rawLevel > 0) {
      const threshold = DEVIATION_THRESHOLDS_M[this.level];
      if (distance < threshold * STEP_DOWN_FACTOR) {
        this.level = rawLevel;
        this.candidateSince = null;
        this.candidateFixes = 0;
      }
      this._notify();
      return this.level;
    }

    // 3. Escalation needs a sustained reading
    if (rawLevel > this.level) {
      // The timer keeps running while the reading stays above the current level, even if
      // it moves between e.g. 60 m and 120 m; we escalate to the level seen on the latest fix.
      if (!this.candidateSince) {
        this.candidateSince = now;
        this.candidateFixes = 1;
      } else {
        this.candidateFixes += 1;
      }
      this.candidateLevel = rawLevel;
      if (now - this.candidateSince >= SUSTAIN_MS && this.candidateFixes >= SUSTAIN_FIXES) {
        this._escalate(rawLevel, viharId, coords);
      }
    } else {
      this.candidateSince = null;
      this.candidateFixes = 0;
      this.candidateLevel = 0;
    }

    // 4. Repeat alarm at level ≥ 2 until the sevak acknowledges
    if (this.level >= 2 && !this.acknowledged && now - this.lastAlarmAt >= REPEAT_ALARM_MS) {
      this.lastAlarmAt = now;
      alertEffectsService.deviationAlarm(this.level, distance, { approximateRoute: this.approximateRoute });
    }

    this._notify();
    return this.level;
  }

  _escalate(level, viharId, coords) {
    const previous = this.level;
    this.level = level;
    this.candidateSince = null;
    this.candidateFixes = 0;
    this.candidateLevel = 0;
    this.acknowledged = false;
    this.lastAlarmAt = Date.now();
    this.maxDistanceMeters = Math.max(this.maxDistanceMeters, this.distanceMeters);

    if (previous === 0) {
      this.episodeId = newEpisodeId('dev');
      this.episodeStartedAt = Date.now();
    }

    alertEffectsService.deviationAlarm(level, this.distanceMeters, { approximateRoute: this.approximateRoute });

    reportViharAlert({
      viharId,
      type: 'DEVIATION',
      level,
      distanceMeters: this.distanceMeters,
      latitude: coords.latitude,
      longitude: coords.longitude,
      durationSeconds: this.episodeStartedAt ? (Date.now() - this.episodeStartedAt) / 1000 : 0,
      episodeId: this.episodeId,
      message: this.approximateRoute
        ? `Sevak is ${Math.round(this.distanceMeters)} m away from the approximate (straight line) route.`
        : null,
    });

    this._notify();
  }

  _closeEpisode(viharId, coords) {
    const previous = this.level;
    const durationSeconds = this.episodeStartedAt ? (Date.now() - this.episodeStartedAt) / 1000 : 0;
    const episodeId = this.episodeId;
    const maxDistance = this.maxDistanceMeters;

    this.level = 0;
    this.candidateSince = null;
    this.candidateFixes = 0;
    this.candidateLevel = 0;
    this.episodeId = null;
    this.episodeStartedAt = null;
    this.maxDistanceMeters = 0;
    this.acknowledged = false;

    alertEffectsService.backOnRoute();
    reportViharAlert({
      viharId,
      type: 'DEVIATION_RESOLVED',
      level: previous,
      distanceMeters: maxDistance,
      latitude: coords.latitude,
      longitude: coords.longitude,
      durationSeconds,
      episodeId,
    });
    this._notify();
  }

  /** Sevak tapped "I understand" on the banner – stop repeating the alarm for this level. */
  acknowledge() {
    this.acknowledged = true;
    alertEffectsService.stopVibration();
    this._notify();
  }

  getSnapshot() {
    return {
      tier: this.level,
      level: this.level,
      status: STATUS_BY_LEVEL[this.level] || DEVIATION_STATUS.ON_TRACK,
      deviationMeters: Math.round(this.distanceMeters || 0),
      distanceMeters: this.distanceMeters,
      maxDistanceMeters: this.maxDistanceMeters,
      thresholdMeters: this.level ? DEVIATION_THRESHOLDS_M[this.level] : 0,
      acknowledged: this.acknowledged,
      adminsInformed: this.level >= 3,
      approximateRoute: this.approximateRoute,
      hasRoute: this.hasRoute(),
      episodeId: this.episodeId,
      level2Escalated: this.level >= 2,
    };
  }

  subscribe(listener) {
    this.listeners.add(listener);
    try {
      listener(this.getSnapshot());
    } catch {
      // ignore
    }
    return () => this.listeners.delete(listener);
  }

  _notify() {
    const snap = this.getSnapshot();
    this.listeners.forEach((fn) => {
      try {
        fn(snap);
      } catch (e) {
        console.warn('[DeviationEngine] listener error:', e?.message);
      }
    });
  }
}

export const routeDeviationEngine = new RouteDeviationEngine();
