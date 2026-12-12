import { calculateDistanceMeters } from '../../../core/geo/geoUtils';

/**
 * Start and destination must be at least this far apart. The start and end check-in
 * zones are 100 m each, so closer points overlap and the Vihar could "end" at the start.
 * Keep in sync with public.vihar_min_route_distance_m() in 20261002_vihar_same_place_guard.sql.
 */
export const MIN_VIHAR_DISTANCE_M = 200;

const num = (v) => (v === null || v === undefined || v === '' ? NaN : Number(v));

/**
 * Checks two places ({ latitude, longitude } or { lat, lng }).
 * @returns {{ ok: boolean, distanceMeters: number|null, message: string|null }}
 */
export const checkRouteEndpoints = (origin, destination) => {
  const aLat = num(origin?.latitude ?? origin?.lat);
  const aLng = num(origin?.longitude ?? origin?.lng);
  const bLat = num(destination?.latitude ?? destination?.lat);
  const bLng = num(destination?.longitude ?? destination?.lng);
  if (![aLat, aLng, bLat, bLng].every(Number.isFinite)) {
    return { ok: false, distanceMeters: null, message: 'Please select both Starting Point and Destination.' };
  }
  const distanceMeters = calculateDistanceMeters(aLat, aLng, bLat, bLng);
  if (distanceMeters < MIN_VIHAR_DISTANCE_M) {
    return {
      ok: false,
      distanceMeters,
      message:
        distanceMeters < 1
          ? 'The Starting Point and Destination are the same place. Please choose a different destination.'
          : `The Starting Point and Destination are only ${Math.round(distanceMeters)} m apart. They must be at least ${MIN_VIHAR_DISTANCE_M} m apart.`,
    };
  }
  return { ok: true, distanceMeters, message: null };
};

/** Same check for a vihar payload ({ source_lat, source_lng, dest_lat, dest_lng }). */
export const checkViharPayloadEndpoints = (payload) =>
  checkRouteEndpoints(
    { lat: payload?.source_lat, lng: payload?.source_lng },
    { lat: payload?.dest_lat, lng: payload?.dest_lng }
  );
