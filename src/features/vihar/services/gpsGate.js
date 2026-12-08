import Geolocation from 'react-native-geolocation-service';
import { calculateDistanceMeters } from '../../../core/geo/geoUtils';

/**
 * 100 m presence check used when starting and ending a Vihar.
 * The same numbers are enforced by the database (start_vihar / start_scheduled_vihar / end_vihar).
 */
export const GATE_RADIUS_M = 100;
export const GATE_MAX_ACCURACY_M = 50;
const MAX_FIX_AGE_MS = 30000;

const toNumber = (v) => (v === null || v === undefined || v === '' ? NaN : Number(v));

/** Fresh high-accuracy GPS fix. Resolves { latitude, longitude, accuracy, fixTime, isMock } or rejects with a readable Error. */
export const getFreshFix = ({ timeout = 20000 } = {}) =>
  new Promise((resolve, reject) => {
    Geolocation.getCurrentPosition(
      (pos) => {
        if (Date.now() - pos.timestamp > MAX_FIX_AGE_MS) {
          reject(new Error('Your GPS location is old. Wait a few seconds in an open area and try again.'));
          return;
        }
        resolve({
          latitude: pos.coords.latitude,
          longitude: pos.coords.longitude,
          accuracy: pos.coords.accuracy,
          speed: pos.coords.speed,
          heading: pos.coords.heading,
          fixTime: new Date(pos.timestamp).toISOString(),
          isMock: Boolean(pos.mocked),
        });
      },
      () => reject(new Error('Could not get your GPS location. Turn on location and try again.')),
      { enableHighAccuracy: true, timeout, maximumAge: 5000, forceRequestLocation: true }
    );
  });

/**
 * Compares a fix with a target point.
 * within = the phone is no more than 100 m from the target AND the GPS reading is accurate enough to trust it.
 */
export const checkGate = (fix, targetLat, targetLng, radius = GATE_RADIUS_M) => {
  const lat = toNumber(targetLat);
  const lng = toNumber(targetLng);
  if (!fix || !Number.isFinite(lat) || !Number.isFinite(lng)) {
    return { within: false, distanceMeters: null, accuracyOk: false, reason: 'NO_TARGET' };
  }
  const distanceMeters = calculateDistanceMeters(fix.latitude, fix.longitude, lat, lng);
  const accuracyOk = !fix.accuracy || fix.accuracy <= GATE_MAX_ACCURACY_M;
  if (fix.isMock) return { within: false, distanceMeters, accuracyOk, reason: 'MOCK' };
  if (!accuracyOk) return { within: false, distanceMeters, accuracyOk, reason: 'POOR_ACCURACY' };
  return {
    within: distanceMeters <= radius,
    distanceMeters,
    accuracyOk,
    reason: distanceMeters <= radius ? 'OK' : 'TOO_FAR',
  };
};

/** Readable sentence for a failed start check. */
export const describeStartGateFailure = (gate, fix) => {
  if (gate.reason === 'MOCK') return 'Fake GPS apps are not allowed. Turn them off and try again.';
  if (gate.reason === 'POOR_ACCURACY') {
    return `GPS accuracy is ±${Math.round(fix?.accuracy || 0)} m (needs ±${GATE_MAX_ACCURACY_M} m or better). Move to an open area and try again.`;
  }
  if (gate.reason === 'NO_TARGET') return 'This Vihar has no starting point location. Edit it and choose the starting point again.';
  return `You are ${Math.round(gate.distanceMeters)} m from the starting point. You can start the Vihar only within ${GATE_RADIUS_M} m of it.`;
};

/** Turns "CODE: message" database errors into the message part. */
export const cleanServerError = (error, fallback) => {
  const raw = error?.message || fallback || 'Something went wrong.';
  if (/Could not find the function|schema cache/i.test(raw)) {
    return 'The server is not updated yet. Ask the admin to run migration 20260925_vihar_start_end_100m_gate.sql in Supabase.';
  }
  return raw.replace(/^[A-Z_]+:\s*/, '');
};
