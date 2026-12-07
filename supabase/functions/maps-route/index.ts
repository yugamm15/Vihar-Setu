// Edge function: maps-route
// Proxies Ola Maps Directions (walking profile, with alternatives).
//
// Body: { origin: {lat,lng}, destination: {lat,lng}, waypoints?: [{lat,lng}], mode?: 'walking' }
// Returns Ola's raw { routes: [...] } so the app's normaliser handles both paths identically.
//
// Deploy:  supabase functions deploy maps-route
// Secret:  supabase secrets set OLA_MAPS_API_KEY=<key>

import { corsHeaders, json, olaFetch, requireAuthHeader } from '../_shared/ola.ts';

type LatLng = { lat: number; lng: number; latitude?: number; longitude?: number };

const toPair = (p: LatLng) => {
  const lat = Number(p?.lat ?? p?.latitude);
  const lng = Number(p?.lng ?? p?.longitude);
  return Number.isFinite(lat) && Number.isFinite(lng) ? `${lat},${lng}` : null;
};

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  const unauth = requireAuthHeader(req);
  if (unauth) return unauth;

  try {
    const body = await req.json().catch(() => ({}));
    const origin = toPair(body.origin);
    const destination = toPair(body.destination);
    if (!origin || !destination) return json({ error: 'origin and destination required' }, 400);

    const waypoints = Array.isArray(body.waypoints)
      ? body.waypoints.map(toPair).filter(Boolean).join('|')
      : '';

    const params = {
      origin,
      destination,
      waypoints: waypoints || undefined,
      alternatives: true,
      steps: true,
      overview: 'full',
      language: 'en',
      traffic_metadata: false,
    };

    let lastErr: unknown = null;
    for (const mode of [body.mode || 'walking', undefined]) {
      try {
        const data = await olaFetch('/routing/v1/directions', { ...params, mode }, 'POST');
        if (Array.isArray(data?.routes) && data.routes.length > 0) {
          return json({ routes: data.routes, mode: mode ?? 'default' });
        }
      } catch (e) {
        lastErr = e;
      }
    }

    return json({ routes: [], error: (lastErr as Error)?.message ?? 'No route found' }, 502);
  } catch (e) {
    console.error('[maps-route]', e);
    return json({ error: (e as Error).message }, 502);
  }
});
