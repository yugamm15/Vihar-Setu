/**
 * Decides which GPS fixes from the phone are trustworthy enough to send to admins.
 *
 * Phones also report rough positions (cell tower / Wi-Fi, often 100 m – 2 km off), cached fixes
 * from minutes ago, and the odd glitch that "teleports" far away. Sending those makes the admin's
 * map jump around. This filter keeps:
 *   - fixes with accuracy up to MAX_ACCURACY_M,
 *   - only fresh fixes (taken within MAX_FIX_AGE_MS),
 *   - only movement a person on foot (or a scooter alongside) can make.
 * If no good fix has arrived for FALLBACK_AFTER_MS (e.g. under a roof), a fresh rough fix is
 * accepted anyway so admins still see roughly where the Vihar is; its accuracy circle shows that.
 */
export const GPS_LIMITS = Object.freeze({
  MAX_ACCURACY_M: 75,
  MAX_FIX_AGE_MS: 30000,
  MAX_SPEED_KMH: 60,
  FALLBACK_AFTER_MS: 60000,
  FALLBACK_MAX_ACCURACY_M: 500,
  MAX_JUMP_REJECTS: 3,
});

const toRad = (d) => (d * Math.PI) / 180;

export const distanceMeters = (a, b) => {
  const dLat = toRad(b.latitude - a.latitude);
  const dLng = toRad(b.longitude - a.longitude);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
};

const isValidCoord = (fix) =>
  fix &&
  Number.isFinite(fix.latitude) &&
  Number.isFinite(fix.longitude) &&
  Math.abs(fix.latitude) <= 90 &&
  Math.abs(fix.longitude) <= 180 &&
  !(Math.abs(fix.latitude) < 0.0001 && Math.abs(fix.longitude) < 0.0001);

export class GpsFixFilter {
  constructor(limits = GPS_LIMITS) {
    this.limits = limits;
    this.reset();
  }

  reset() {
    this.lastAccepted = null; // { latitude, longitude, accuracy, timeMs }
    this.lastAcceptedAtMs = 0; // wall-clock time of the last acceptance
    this.jumpRejects = 0;
  }

  /**
   * @param {{latitude:number, longitude:number, accuracy:(number|null), timeMs:number}} fix
   * @param {number} nowMs
   * @returns {{accept: boolean, reason: string, fix?: object}}
   */
  consider(fix, nowMs = Date.now()) {
    const L = this.limits;
    if (!isValidCoord(fix)) return { accept: false, reason: 'invalid' };

    const timeMs = Number.isFinite(fix.timeMs) ? fix.timeMs : nowMs;
    if (nowMs - timeMs > L.MAX_FIX_AGE_MS) return { accept: false, reason: 'stale' };

    const accuracy = Number.isFinite(fix.accuracy) && fix.accuracy >= 0 ? fix.accuracy : null;
    const candidate = { latitude: fix.latitude, longitude: fix.longitude, accuracy, timeMs };
    const last = this.lastAccepted;

    if (last && timeMs <= last.timeMs) return { accept: false, reason: 'out_of_order' };

    const sinceAcceptMs = this.lastAcceptedAtMs ? nowMs - this.lastAcceptedAtMs : Infinity;
    const rough = accuracy == null || accuracy > L.MAX_ACCURACY_M;

    if (rough) {
      const usable = accuracy != null && accuracy <= L.FALLBACK_MAX_ACCURACY_M;
      // Long without a good fix: accept a fresh rough one so the Vihar stays visible.
      if (usable && sinceAcceptMs >= L.FALLBACK_AFTER_MS) {
        return this._accept(candidate, nowMs, 'rough_fallback');
      }
      return { accept: false, reason: 'inaccurate' };
    }

    if (last) {
      const dtSec = (timeMs - last.timeMs) / 1000;
      const allowed =
        (L.MAX_SPEED_KMH / 3.6) * dtSec + (accuracy || 0) + (last.accuracy || 0) + 10;
      const moved = distanceMeters(last, candidate);
      if (moved > allowed) {
        this.jumpRejects += 1;
        // Several good fixes in a row agree on the new place: the old fix was the glitch.
        if (this.jumpRejects < L.MAX_JUMP_REJECTS && sinceAcceptMs < L.FALLBACK_AFTER_MS) {
          return { accept: false, reason: 'jump' };
        }
      }
    }

    return this._accept(candidate, nowMs, 'good');
  }

  _accept(fix, nowMs, reason) {
    this.lastAccepted = fix;
    this.lastAcceptedAtMs = nowMs;
    this.jumpRejects = 0;
    return { accept: true, reason, fix };
  }
}
