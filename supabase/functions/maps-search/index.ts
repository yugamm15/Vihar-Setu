// Edge function: maps-search
// Proxies Ola Maps Places APIs so the API key never ships inside the app.
//
// Body:
//   { action: 'autocomplete', query: string, lat?: number, lng?: number }
//   { action: 'details', place_id: string }
//   { action: 'reverse', lat: number, lng: number }
//
// Deploy:  supabase functions deploy maps-search
// Secret:  supabase secrets set OLA_MAPS_API_KEY=<key>

import { corsHeaders, json, olaFetch, requireAuthHeader } from '../_shared/ola.ts';

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  const unauth = requireAuthHeader(req);
  if (unauth) return unauth;

  try {
    const body = await req.json().catch(() => ({}));
    const action = body?.action;

    if (action === 'autocomplete') {
      const query = String(body.query || '').trim();
      if (query.length < 2) return json({ predictions: [] });
      const hasBias = Number.isFinite(Number(body.lat)) && Number.isFinite(Number(body.lng)) && body.lat !== null;
      const data = await olaFetch('/places/v1/autocomplete', {
        input: query,
        location: hasBias ? `${body.lat},${body.lng}` : undefined,
        radius: hasBias ? 50000 : undefined,
      });
      return json({ predictions: data?.predictions ?? [] });
    }

    if (action === 'details') {
      if (!body.place_id) return json({ error: 'place_id required' }, 400);
      const data = await olaFetch('/places/v1/details', { place_id: body.place_id });
      return json({ result: data?.result ?? null });
    }

    if (action === 'reverse') {
      const lat = Number(body.lat);
      const lng = Number(body.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return json({ error: 'lat/lng required' }, 400);
      const data = await olaFetch('/places/v1/reverse-geocode', { latlng: `${lat},${lng}` });
      return json({ results: data?.results ?? [] });
    }

    return json({ error: `Unknown action: ${action}` }, 400);
  } catch (e) {
    console.error('[maps-search]', e);
    return json({ error: (e as Error).message }, 502);
  }
});
