import { supabase } from '../../../core/config/supabase';
import { ENV } from '../../../core/config/env';
import {
  decodePolyline,
  decodePolylineLatLng,
  calculateDistanceMeters,
} from '../../../core/geo/geoUtils';
import { JAIN_UPASHRAYS } from '../../../core/constants/jainUpashrays';

/**
 * Ola Maps integration (Places + Routing) for Vihar planning.
 *
 * Provider order for every call:
 *   1. Ola Maps REST API directly            (when ENV.OLA_MAPS_API_KEY is set)
 *   2. Supabase edge functions               (`maps-search`, `maps-route`; key kept server side)
 *   3. Offline fallback                      (local Upashray list / straight-line estimate)
 *
 * Every route returned carries `source` ('OLA' | 'EDGE' | 'FALLBACK') and `isApproximate`.
 * The deviation engine relies on `isApproximate` to avoid false 50 m / 100 m alarms
 * against a straight line that does not follow roads.
 */

const OLA_BASE_URL = 'https://api.olamaps.io';
const REQUEST_TIMEOUT_MS = 9000;
// Walking pace used for Vihar ETA: 4.5 km/h (1.25 m/s)
const DEFAULT_WALKING_SPEED_MS = 1.25;
const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
const ROUTE_CACHE_TTL_MS = 10 * 60 * 1000;

const searchCache = new Map(); // key -> { at, data }
const routeCache = new Map(); // key -> { at, data }
const reverseCache = new Map(); // key -> { at, data }

const getApiKey = () => (ENV.OLA_MAPS_API_KEY || '').trim();

export const isOlaMapsConfigured = () => getApiKey().length > 0;

const uuid = () =>
  'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });

const readCache = (cache, key, ttl) => {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.data;
  if (hit) cache.delete(key);
  return null;
};

const writeCache = (cache, key, data) => {
  if (cache.size > 200) {
    const firstKey = cache.keys().next().value;
    cache.delete(firstKey);
  }
  cache.set(key, { at: Date.now(), data });
};

/** Ola sometimes returns numbers, sometimes { value, text } objects. */
const num = (v) => {
  if (v == null) return 0;
  if (typeof v === 'number') return v;
  if (typeof v === 'object' && v.value != null) return Number(v.value) || 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

const toLatLng = (p) => ({
  lat: Number(p?.latitude ?? p?.lat),
  lng: Number(p?.longitude ?? p?.lng),
});

const isValidCoord = ({ lat, lng }) =>
  Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;

/**
 * fetch with timeout + Ola auth. Throws on non-2xx so callers can fall through.
 */
async function olaFetch(path, params = {}, { method = 'GET' } = {}) {
  const apiKey = getApiKey();
  if (!apiKey) throw new Error('OLA_MAPS_API_KEY not configured');

  const query = Object.entries({ ...params, api_key: apiKey })
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&');

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = setTimeout(() => controller?.abort(), REQUEST_TIMEOUT_MS);

  try {
    const res = await fetch(`${OLA_BASE_URL}${path}?${query}`, {
      method,
      headers: {
        Accept: 'application/json',
        'X-Request-Id': uuid(),
      },
      signal: controller?.signal,
    });
    if (!res.ok) {
      let detail = '';
      try {
        detail = (await res.text()).slice(0, 200);
      } catch (e) {
        // ignore
      }
      const err = new Error(`Ola Maps ${path} HTTP ${res.status} ${detail}`);
      err.status = res.status;
      throw err;
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Response normalisers
// ---------------------------------------------------------------------------

const normalisePredictions = (predictions = []) =>
  predictions
    .map((p, idx) => {
      const loc = p.geometry?.location || {};
      return {
        id: p.place_id || p.reference || `place_${idx}`,
        placeId: p.place_id || p.reference || null,
        name: p.structured_formatting?.main_text || p.description || 'Unnamed place',
        description: p.structured_formatting?.secondary_text || p.description || '',
        latitude: loc.lat != null ? Number(loc.lat) : null,
        longitude: loc.lng != null ? Number(loc.lng) : null,
        distanceMeters: p.distance_meters != null ? Number(p.distance_meters) : null,
        isUpashray: false,
      };
    })
    .filter((p) => p.name);

const buildRoute = ({ idx, distanceMeters, encoded, rawSteps, source, warnings = [] }) => {
  const coordinates = decodePolylineLatLng(encoded);
  const geojsonCoords = decodePolyline(encoded);
  const durationSeconds = Math.round(distanceMeters / DEFAULT_WALKING_SPEED_MS);

  const steps = (rawSteps || []).map((s) => ({
    instruction:
      (s.instructions || s.instruction || '').replace(/<[^>]*>?/gm, '').trim() ||
      'Continue along the route',
    distanceMeters: num(s.distance),
    durationSeconds: Math.round(num(s.distance) / DEFAULT_WALKING_SPEED_MS),
    maneuver: s.maneuver || 'straight',
    startLocation: s.start_location || null,
    endLocation: s.end_location || null,
  }));

  return {
    id: `route_${source.toLowerCase()}_${idx}`,
    label: idx === 0 ? 'Best Route' : `Alternative ${idx}`,
    isBest: idx === 0,
    source,
    isApproximate: false,
    distanceMeters: Math.round(distanceMeters),
    distanceKm: Number((distanceMeters / 1000).toFixed(2)),
    durationMinutes: Math.max(1, Math.round(durationSeconds / 60)),
    durationSeconds,
    // ISO text, not a Date: route objects travel in navigation params, which must be serializable.
    etaDate: new Date(Date.now() + durationSeconds * 1000).toISOString(),
    overviewPolyline: encoded,
    coordinates,
    geojsonCoords,
    steps,
    warnings: [
      'Route follows roads and may include highways. Check the road before starting.',
      ...warnings,
    ],
  };
};

const normaliseRoutes = (routes = [], source) =>
  routes
    .map((r, idx) => {
      const legs = Array.isArray(r.legs) ? r.legs : [];
      const legDistance = legs.reduce((sum, l) => sum + num(l.distance), 0);
      const encoded =
        typeof r.overview_polyline === 'string'
          ? r.overview_polyline
          : r.overview_polyline?.points || '';
      if (!encoded) return null;

      let distanceMeters = legDistance || num(r.distance);
      if (!distanceMeters) {
        // compute from geometry when provider omits distance
        const pts = decodePolyline(encoded);
        for (let i = 1; i < pts.length; i++) {
          distanceMeters += calculateDistanceMeters(pts[i - 1][1], pts[i - 1][0], pts[i][1], pts[i][0]);
        }
      }

      return buildRoute({
        idx,
        distanceMeters,
        encoded,
        rawSteps: legs.flatMap((l) => l.steps || []),
        source,
        warnings: Array.isArray(r.warnings) ? r.warnings.filter((w) => typeof w === 'string') : [],
      });
    })
    .filter(Boolean)
    // Best = shortest walking distance; alternatives after it
    .sort((a, b) => a.distanceMeters - b.distanceMeters)
    .map((r, idx) => ({
      ...r,
      id: `route_${source.toLowerCase()}_${idx}`,
      isBest: idx === 0,
      label: idx === 0 ? 'Best Route' : `Alternative ${idx}`,
    }));

const buildStraightLineRoute = (originCoords, destCoords) => {
  const straightDistM = calculateDistanceMeters(
    originCoords.lat,
    originCoords.lng,
    destCoords.lat,
    destCoords.lng
  );
  // Typical urban road winding factor
  const estimatedDistanceMeters = Math.round(straightDistM * 1.25);
  const durationSeconds = Math.round(estimatedDistanceMeters / DEFAULT_WALKING_SPEED_MS);

  const coordinates = [];
  const geojsonCoords = [];
  const segments = 20;
  for (let i = 0; i <= segments; i++) {
    const ratio = i / segments;
    const lat = originCoords.lat + ratio * (destCoords.lat - originCoords.lat);
    const lng = originCoords.lng + ratio * (destCoords.lng - originCoords.lng);
    coordinates.push({ latitude: lat, longitude: lng });
    geojsonCoords.push([lng, lat]);
  }

  return {
    id: 'route_direct_fallback',
    label: 'Direct estimate (offline)',
    isBest: true,
    source: 'FALLBACK',
    isApproximate: true,
    distanceMeters: estimatedDistanceMeters,
    distanceKm: Number((estimatedDistanceMeters / 1000).toFixed(2)),
    durationMinutes: Math.max(1, Math.round(durationSeconds / 60)),
    durationSeconds,
    etaDate: new Date(Date.now() + durationSeconds * 1000),
    overviewPolyline: encodePolyline(coordinates),
    coordinates,
    geojsonCoords,
    steps: [
      {
        instruction: 'Proceed towards the destination Upashray',
        distanceMeters: estimatedDistanceMeters,
        durationSeconds,
        maneuver: 'straight',
      },
    ],
    warnings: [
      'Road route unavailable (no network or Ola Maps not configured). Showing a straight-line estimate.',
      'Only the 500 m safety alert is active for this estimate; 50 m / 100 m alerts need a road route.',
    ],
  };
};

/**
 * Encode [{latitude, longitude}] into a Google/Ola polyline (precision 5).
 */
export function encodePolyline(points = []) {
  let lastLat = 0;
  let lastLng = 0;
  let result = '';
  const encodeValue = (value) => {
    let v = value < 0 ? ~(value << 1) : value << 1;
    let out = '';
    while (v >= 0x20) {
      out += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
      v >>= 5;
    }
    out += String.fromCharCode(v + 63);
    return out;
  };
  for (const p of points) {
    const lat = Math.round(p.latitude * 1e5);
    const lng = Math.round(p.longitude * 1e5);
    result += encodeValue(lat - lastLat) + encodeValue(lng - lastLng);
    lastLat = lat;
    lastLng = lng;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export const olaMapsService = {
  isConfigured: isOlaMapsConfigured,

  /**
   * Place autocomplete. Local Upashrays are always merged first (instant + offline).
   * @returns {Promise<{data: Array, error: any, source: string}>}
   */
  async searchPlaces(query, userLat = null, userLng = null) {
    const trimmed = (query || '').trim();
    if (trimmed.length === 0) return { data: [], error: null, source: 'NONE' };

    const lower = trimmed.toLowerCase();
    const localMatches = JAIN_UPASHRAYS.filter(
      (u) =>
        u.name.toLowerCase().includes(lower) ||
        (u.area && u.area.toLowerCase().includes(lower)) ||
        (u.address && u.address.toLowerCase().includes(lower))
    ).map((u) => ({
      id: u.id,
      placeId: null,
      name: u.name,
      description: u.address || `${u.area || 'Surat'}, Gujarat`,
      latitude: u.lat,
      longitude: u.lng,
      isUpashray: true,
    }));

    // Remote search only makes sense from 2 characters
    if (trimmed.length < 2) return { data: localMatches, error: null, source: 'LOCAL' };

    const locationBias =
      userLat != null && userLng != null ? `${Number(userLat).toFixed(4)},${Number(userLng).toFixed(4)}` : '';
    const cacheKey = `${lower}|${locationBias}`;
    const cached = readCache(searchCache, cacheKey, SEARCH_CACHE_TTL_MS);

    let remote = cached;
    let source = cached ? 'CACHE' : 'LOCAL';
    let lastError = null;

    if (!remote && isOlaMapsConfigured()) {
      try {
        const json = await olaFetch('/places/v1/autocomplete', {
          input: trimmed,
          location: locationBias || undefined,
          radius: locationBias ? 50000 : undefined,
        });
        remote = normalisePredictions(json?.predictions);
        source = 'OLA';
      } catch (e) {
        lastError = e;
        console.warn('[olaMapsService] Ola autocomplete failed:', e?.message);
      }
    }

    if (!remote) {
      try {
        const { data, error } = await supabase.functions.invoke('maps-search', {
          body: { action: 'autocomplete', query: trimmed, lat: userLat, lng: userLng },
        });
        if (!error && Array.isArray(data?.predictions)) {
          remote = normalisePredictions(data.predictions);
          source = 'EDGE';
        } else if (error) {
          lastError = error;
        }
      } catch (e) {
        lastError = e;
      }
    }

    if (remote && source !== 'CACHE') writeCache(searchCache, cacheKey, remote);

    const combined = [...localMatches];
    for (const r of remote || []) {
      if (!combined.some((c) => c.name.toLowerCase() === r.name.toLowerCase())) {
        combined.push(r);
      }
    }

    return {
      data: combined,
      error: remote ? null : lastError,
      source,
    };
  },

  /**
   * Resolve lat/lng for an autocomplete result that came without geometry.
   * @returns {Promise<{latitude:number, longitude:number, address?:string}|null>}
   */
  async getPlaceDetails(place) {
    if (!place) return null;
    if (place.latitude != null && place.longitude != null) {
      return { latitude: place.latitude, longitude: place.longitude, address: place.description };
    }
    if (!place.placeId) return null;

    if (isOlaMapsConfigured()) {
      try {
        const json = await olaFetch('/places/v1/details', { place_id: place.placeId });
        const loc = json?.result?.geometry?.location;
        if (loc?.lat != null) {
          return {
            latitude: Number(loc.lat),
            longitude: Number(loc.lng),
            address: json.result.formatted_address || place.description,
          };
        }
      } catch (e) {
        console.warn('[olaMapsService] place details failed:', e?.message);
      }
    }

    try {
      const { data, error } = await supabase.functions.invoke('maps-search', {
        body: { action: 'details', place_id: place.placeId },
      });
      const loc = data?.result?.geometry?.location;
      if (!error && loc?.lat != null) {
        return {
          latitude: Number(loc.lat),
          longitude: Number(loc.lng),
          address: data.result.formatted_address || place.description,
        };
      }
    } catch (e) {
      // fall through
    }
    return null;
  },

  /**
   * Reverse geocode coordinate to a friendly address.
   */
  async reverseGeocode(lat, lng) {
    const latN = Number(lat);
    const lngN = Number(lng);
    const fallbackLabel = {
      address: `${latN.toFixed(5)}, ${lngN.toFixed(5)}`,
      name: `Location (${latN.toFixed(4)}, ${lngN.toFixed(4)})`,
    };
    if (!Number.isFinite(latN) || !Number.isFinite(lngN)) return fallbackLabel;

    const key = `${latN.toFixed(4)},${lngN.toFixed(4)}`;
    const cached = readCache(reverseCache, key, SEARCH_CACHE_TTL_MS);
    if (cached) return cached;

    const pick = (results) => {
      const first = results?.[0];
      if (!first) return null;
      const address = first.formatted_address || first.name;
      if (!address) return null;
      return { address, name: first.name || address.split(',')[0] };
    };

    let result = null;

    if (isOlaMapsConfigured()) {
      try {
        const json = await olaFetch('/places/v1/reverse-geocode', { latlng: `${latN},${lngN}` });
        result = pick(json?.results);
      } catch (e) {
        console.warn('[olaMapsService] reverse geocode failed:', e?.message);
      }
    }

    if (!result) {
      try {
        const { data, error } = await supabase.functions.invoke('maps-search', {
          body: { action: 'reverse', lat: latN, lng: lngN },
        });
        if (!error) result = pick(data?.results);
      } catch (e) {
        // fall through
      }
    }

    if (!result) {
      // nearest known Upashray within 300 m
      let nearest = null;
      let minDist = Infinity;
      for (const u of JAIN_UPASHRAYS) {
        const d = calculateDistanceMeters(latN, lngN, u.lat, u.lng);
        if (d < minDist) {
          minDist = d;
          nearest = u;
        }
      }
      result =
        nearest && minDist < 300
          ? { address: `${nearest.name}, ${nearest.area}`, name: nearest.name }
          : fallbackLabel;
    } else {
      writeCache(reverseCache, key, result);
    }

    return result;
  },

  /**
   * Walking directions with alternatives.
   * @returns {Promise<{data: Array<Route>, error: any, source: 'OLA'|'EDGE'|'FALLBACK'}>}
   */
  async getWalkingRoute(origin, destination, waypoints = []) {
    const originCoords = toLatLng(origin);
    const destCoords = toLatLng(destination);

    if (!isValidCoord(originCoords) || !isValidCoord(destCoords)) {
      return { data: [], error: new Error('Invalid origin or destination'), source: 'NONE' };
    }

    const cacheKey = [
      originCoords.lat.toFixed(5),
      originCoords.lng.toFixed(5),
      destCoords.lat.toFixed(5),
      destCoords.lng.toFixed(5),
      (waypoints || []).map((w) => `${toLatLng(w).lat},${toLatLng(w).lng}`).join(';'),
    ].join('|');
    const cached = readCache(routeCache, cacheKey, ROUTE_CACHE_TTL_MS);
    if (cached) {
      // refresh ETA on cache hit
      return {
        data: cached.map((r) => ({ ...r, etaDate: new Date(Date.now() + r.durationSeconds * 1000) })),
        error: null,
        source: cached[0]?.source || 'CACHE',
      };
    }

    const waypointParam = (waypoints || [])
      .map(toLatLng)
      .filter(isValidCoord)
      .map((w) => `${w.lat},${w.lng}`)
      .join('|');

    let lastError = null;

    // 1. Ola Maps directly
    if (isOlaMapsConfigured()) {
      const baseParams = {
        origin: `${originCoords.lat},${originCoords.lng}`,
        destination: `${destCoords.lat},${destCoords.lng}`,
        waypoints: waypointParam || undefined,
        alternatives: true,
        steps: true,
        overview: 'full',
        language: 'en',
        traffic_metadata: false,
      };
      // Walking profile first; some Ola plans only expose the default (driving) profile.
      for (const mode of ['walking', undefined]) {
        try {
          const json = await olaFetch('/routing/v1/directions', { ...baseParams, mode }, { method: 'POST' });
          const routes = normaliseRoutes(json?.routes, 'OLA');
          if (routes.length > 0) {
            writeCache(routeCache, cacheKey, routes);
            return { data: routes, error: null, source: 'OLA' };
          }
        } catch (e) {
          lastError = e;
          console.warn(`[olaMapsService] Ola directions (${mode || 'default'}) failed:`, e?.message);
          if (e?.status === 401 || e?.status === 403) break; // bad key: don't retry
        }
      }
    }

    // 2. Edge function proxy
    try {
      const { data, error } = await supabase.functions.invoke('maps-route', {
        body: { origin: originCoords, destination: destCoords, waypoints, mode: 'walking' },
      });
      if (!error && Array.isArray(data?.routes)) {
        const routes = normaliseRoutes(data.routes, 'EDGE');
        if (routes.length > 0) {
          writeCache(routeCache, cacheKey, routes);
          return { data: routes, error: null, source: 'EDGE' };
        }
      } else if (error) {
        lastError = error;
      }
    } catch (e) {
      lastError = e;
    }

    // 3. Straight-line estimate
    return {
      data: [buildStraightLineRoute(originCoords, destCoords)],
      error: lastError,
      source: 'FALLBACK',
    };
  },

  /**
   * Weather advisory for a coordinate (Open-Meteo, free, attribution required).
   */
  async getWeatherSummary(lat, lng) {
    try {
      const roundedLat = Number(lat).toFixed(2);
      const roundedLng = Number(lng).toFixed(2);

      const url = `https://api.open-meteo.com/v1/forecast?latitude=${roundedLat}&longitude=${roundedLng}&current=temperature_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m&hourly=precipitation_probability&daily=sunrise,sunset&timezone=auto`;

      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const json = await response.json();

      const current = json.current || {};
      const daily = json.daily || {};
      const hourly = json.hourly || {};

      const rainProb = (hourly.precipitation_probability || [])[0] || 0;
      const apparentTemp = current.apparent_temperature || current.temperature_2m || 30;
      const windSpeed = current.wind_speed_10m || 0;

      let condition = 'CLEAR';
      if (current.precipitation > 0 || rainProb >= 60) condition = 'RAIN';
      else if (apparentTemp >= 38) condition = 'HEAT';
      else if (windSpeed >= 40) condition = 'STRONG_WIND';

      return {
        temperatureC: Math.round(current.temperature_2m || 30),
        apparentTempC: Math.round(apparentTemp),
        condition,
        precipitationMm: current.precipitation || 0,
        rainProbabilityPct: rainProb,
        windSpeedKmph: Math.round(windSpeed),
        sunrise: daily.sunrise?.[0]
          ? new Date(daily.sunrise[0]).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
          : '06:00 AM',
        sunset: daily.sunset?.[0]
          ? new Date(daily.sunset[0]).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
          : '06:30 PM',
        attribution: 'Weather data by Open-Meteo.com',
      };
    } catch (e) {
      console.warn('[olaMapsService] Open-Meteo fetch fallback:', e?.message);
      return {
        temperatureC: 30,
        apparentTempC: 32,
        condition: 'CLEAR',
        precipitationMm: 0,
        rainProbabilityPct: 10,
        windSpeedKmph: 12,
        sunrise: '06:00 AM',
        sunset: '06:30 PM',
        attribution: 'Weather data by Open-Meteo.com',
      };
    }
  },
};
