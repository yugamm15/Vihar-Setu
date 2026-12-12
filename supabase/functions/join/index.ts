// Supabase Edge Function: join
//
// The invite link shared on WhatsApp is
//   https://<project>.supabase.co/functions/v1/join?c=K7QMX2PA
//
// On an Android phone it forwards to the Vihar Setu app (viharsetu://join/<code>). If the
// app is not installed, Chrome opens the ?fallback=1 page instead, which explains what to do.
//
// Security: this function never touches the database and never reveals anything about the
// Vihar. It only checks that the code LOOKS valid (8 characters, A-Z / 2-9) and forwards it.
// The app then asks the server, as the logged-in sevika, whether the code is real.
//
// Deploy with JWT verification OFF (a browser opening a link has no login token):
//   supabase functions deploy join --no-verify-jwt

const CODE_RE = /^[A-Z2-9]{8}$/;

const text = (body: string, status = 200) =>
  new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  });

const howToJoin = (code: string) =>
  [
    'Vihar Setu: join a Vihar',
    '',
    `Your Vihar code: ${code}`,
    '',
    'If you have the Vihar Setu app:',
    '  open the app, then Vihar tab > "Join with code" > enter the code above.',
    '',
    'If you do not have the app yet:',
    '  ask your Vihar leader or area admin to send you the Vihar Setu app,',
    '  install it, sign up, and use the code once your account is approved.',
    '',
    'A sevika of the Vihar will approve your request before you join.',
  ].join('\n');

Deno.serve((req) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return text('Method not allowed', 405);
  }

  const url = new URL(req.url);
  const code = (url.searchParams.get('c') || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!CODE_RE.test(code)) {
    return text('This Vihar link is not valid. Ask the sevika who sent it to share it again.', 400);
  }

  const isAndroid = /Android/i.test(req.headers.get('user-agent') || '');
  if (url.searchParams.get('fallback') === '1' || !isAndroid) {
    return text(howToJoin(code));
  }

  const base = (Deno.env.get('SUPABASE_URL') || '').replace(/\/+$/, '');
  const fallback = `${base}/functions/v1/join?c=${code}&fallback=1`;
  // Chrome on Android: open the app if installed, otherwise show the fallback page.
  const intent =
    `intent://join/${code}#Intent;scheme=viharsetu;package=com.viharsetu;` +
    `S.browser_fallback_url=${encodeURIComponent(fallback)};end`;

  return new Response(null, {
    status: 302,
    headers: { Location: intent, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' },
  });
});
