// Shared helpers for the Ola Maps proxy edge functions.
// Secret required:  supabase secrets set OLA_MAPS_API_KEY=<your key>

export const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });

const OLA_BASE_URL = 'https://api.olamaps.io';

export async function olaFetch(
  path: string,
  params: Record<string, string | number | boolean | undefined | null>,
  method: 'GET' | 'POST' = 'GET',
) {
  const apiKey = Deno.env.get('OLA_MAPS_API_KEY');
  if (!apiKey) {
    throw new Error('OLA_MAPS_API_KEY secret is not set');
  }

  const url = new URL(`${OLA_BASE_URL}${path}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  url.searchParams.set('api_key', apiKey);

  const res = await fetch(url.toString(), {
    method,
    headers: { Accept: 'application/json', 'X-Request-Id': crypto.randomUUID() },
    signal: AbortSignal.timeout(9000),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Ola ${path} HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  return await res.json();
}

/** Only signed-in app users may use the proxy (protects the Ola quota). */
export function requireAuthHeader(req: Request): Response | null {
  const auth = req.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ')) {
    return json({ error: 'Unauthorized' }, 401);
  }
  return null;
}
