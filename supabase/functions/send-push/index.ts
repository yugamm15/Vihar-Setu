// Edge function: send-push
// Called by the database (trigger push_on_notification, via pg_net) for every new row in
// public.notifications. Sends it to all of that user's phones with Firebase Cloud Messaging
// (HTTP v1), so SOS / deviation / halt / approval alerts arrive even when the app is closed.
//
// Body:    { notification_id: uuid }
// Header:  x-push-secret: <PUSH_WEBHOOK_SECRET>   (same value as vault secret push_webhook_secret)
//
// Deploy:  supabase functions deploy send-push --no-verify-jwt
// Secrets: supabase secrets set PUSH_WEBHOOK_SECRET=<long random text>
//          supabase secrets set FCM_SERVICE_ACCOUNT="$(cat service-account.json)"
// (SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided automatically.)

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';

type ServiceAccount = { project_id: string; client_email: string; private_key: string };

/**
 * Accepts the Firebase service-account key however it was pasted into the dashboard:
 * plain JSON, JSON whose "\n" escapes became real line breaks, JSON wrapped in quotes,
 * or base64. Returns an error message (never the key) when it cannot be read.
 */
function parseServiceAccount(raw: string | undefined): ServiceAccount | string {
  let text = (raw || '').trim();
  if (!text) return 'FCM_SERVICE_ACCOUNT secret is not set on this function';
  if (text.startsWith('"')) {
    try {
      const inner = JSON.parse(text);
      if (typeof inner === 'string') text = inner.trim();
    } catch {
      text = text.slice(1, -1).trim();
    }
  } else if (text.startsWith("'") && text.endsWith("'")) {
    text = text.slice(1, -1).trim();
  }
  if (!text.startsWith('{')) {
    try {
      text = atob(text).trim();
    } catch {
      return 'FCM_SERVICE_ACCOUNT is not JSON (paste the whole service-account .json file)';
    }
  }
  const attempts = [text, text.replace(/\r?\n/g, '\\n')];
  for (const candidate of attempts) {
    try {
      let parsed = JSON.parse(candidate);
      if (typeof parsed === 'string') parsed = JSON.parse(parsed);
      if (parsed?.client_email && parsed?.private_key && parsed?.project_id) {
        parsed.private_key = String(parsed.private_key).replace(/\\n/g, '\n');
        return parsed as ServiceAccount;
      }
      return 'FCM_SERVICE_ACCOUNT JSON is missing client_email / private_key / project_id';
    } catch {
      // try the next form
    }
  }
  return `FCM_SERVICE_ACCOUNT is not valid JSON (got ${text.length} characters; expected about 2300)`;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

// Must match PUSH_CHANNEL_ID in src/features/notifications/services/pushService.js
const ANDROID_CHANNEL_ID = 'admin-safety-alerts';

const b64url = (bytes: Uint8Array | string) => {
  const raw = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
  let bin = '';
  raw.forEach((b) => (bin += String.fromCharCode(b)));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const pemToDer = (pem: string) => {
  const body = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const bin = atob(body);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
};

let cachedToken: { value: string; exp: number } | null = null;

async function getGoogleAccessToken(sa: ServiceAccount): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedToken.exp - 60 > now) return cachedToken.value;

  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(
    JSON.stringify({
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    })
  );
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToDer(sa.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${header}.${claims}`))
  );
  const assertion = `${header}.${claims}.${b64url(signature)}`;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) throw new Error(`google oauth failed: ${JSON.stringify(data)}`);
  cachedToken = { value: data.access_token, exp: now + Number(data.expires_in || 3600) };
  return cachedToken.value;
}

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);

  // Trim: values pasted into the dashboard often carry a stray space or line break.
  const expected = (Deno.env.get('PUSH_WEBHOOK_SECRET') || '').trim();
  if (!expected) {
    return json({ error: 'PUSH_WEBHOOK_SECRET is not set on this function' }, 500);
  }
  if ((req.headers.get('x-push-secret') || '').trim() !== expected) {
    return json({ error: 'unauthorized' }, 401);
  }

  const sa = parseServiceAccount(Deno.env.get('FCM_SERVICE_ACCOUNT'));
  if (typeof sa === 'string') return json({ error: sa }, 500);

  const { notification_id } = await req.json().catch(() => ({}));
  if (!notification_id) return json({ error: 'notification_id required' }, 400);

  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false },
  });

  const { data: n, error: nErr } = await admin
    .from('notifications')
    .select('id, user_id, vihar_id, title, body, type, severity, metadata')
    .eq('id', notification_id)
    .maybeSingle();
  if (nErr || !n) return json({ error: 'notification not found' }, 404);

  const { data: tokens } = await admin.from('push_tokens').select('token').eq('user_id', n.user_id);
  if (!tokens?.length) return json({ sent: 0, reason: 'no tokens' });

  const accessToken = await getGoogleAccessToken(sa);
  const isUrgent = n.severity === 'CRITICAL' || n.type === 'EMERGENCY';

  let sent = 0;
  const stale: string[] = [];
  for (const { token } of tokens) {
    const message = {
      token,
      // Shown by Android itself when the app is closed.
      notification: { title: n.title, body: n.body },
      // Used by the app when it is open (same id as the in-app alert → no duplicates).
      data: {
        notification_id: String(n.id),
        type: String(n.type || ''),
        severity: String(n.severity || 'INFO'),
        vihar_id: n.vihar_id ? String(n.vihar_id) : '',
        title: String(n.title || ''),
        body: String(n.body || ''),
        metadata: JSON.stringify(n.metadata || {}),
      },
      android: {
        priority: 'HIGH', // wakes the phone from Doze
        ttl: isUrgent ? '3600s' : '86400s',
        notification: {
          channel_id: ANDROID_CHANNEL_ID,
          tag: String(n.id),
          default_sound: true,
          default_vibrate_timings: true,
          notification_priority: isUrgent ? 'PRIORITY_MAX' : 'PRIORITY_HIGH',
          visibility: 'PUBLIC',
          color: isUrgent ? '#B91C1C' : '#7A1F1F',
        },
      },
    };

    const res = await fetch(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message }),
    });
    if (res.ok) {
      sent++;
    } else {
      const err = await res.json().catch(() => ({}));
      const code = err?.error?.details?.find?.((d: { errorCode?: string }) => d.errorCode)?.errorCode;
      // App uninstalled / token rotated: forget it.
      if (res.status === 404 || code === 'UNREGISTERED' || code === 'INVALID_ARGUMENT') stale.push(token);
      console.warn('[send-push] FCM error', res.status, JSON.stringify(err));
    }
  }

  if (stale.length) await admin.from('push_tokens').delete().in('token', stale);
  return json({ sent, removed: stale.length });
});
