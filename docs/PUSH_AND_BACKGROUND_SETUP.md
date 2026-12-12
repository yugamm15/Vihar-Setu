# Push alerts, background tracking and real contacts — one-time setup

The code is in the app. These steps connect it to your own Supabase and Firebase accounts.
Do them in order.

## 1. Run the new database migrations (Supabase → SQL Editor)

Run each file's full contents, in this order:

| File | What it does |
| --- | --- |
| `supabase/migrations/20260928_hide_incomplete_signups.sql` | A sevika who verified her OTP but has not submitted name / mobile / area is hidden from admin and super-admin lists, counts and requests. |
| `supabase/migrations/20260929_sos_without_fake_location.sql` | SOS saves even before the first GPS fix (no fake Surat coordinates). Adds the empty `central_helpdesk_phone` setting. |
| `supabase/migrations/20260930_push_notifications.sql` | Phone push tokens, SOS → alerts for area admins + super admins + the Vihar team, and every alert → push. |
| `supabase/migrations/20260931_central_helpdesk_contact.sql` | Editable central helpdesk (super admin) name + number, with audit log. |
| `supabase/migrations/20261001_vihar_invite_links.sql` | Join a group Vihar by shared link / code, with approval by a sevika of the Vihar. |
| `supabase/migrations/20261002_vihar_same_place_guard.sql` | Refuses a Vihar whose start and destination are the same place (closer than 200 m). |
| `supabase/migrations/20261003_vihar_history_and_announcements_fix.sql` | Super Admin announcements actually send notifications; Vihar history (start / finish / sevikas), Sub-Vihar status and late GPS points are recorded. |
| `supabase/migrations/20261004_admin_live_detail_fix.sql` | Admin live screen shows the real sevika, phone, battery, network, distance and GPS track (only for admins allowed to see that Vihar); Help / SOS alerts reliably reach the area admin and every Super Admin. |
| `supabase/migrations/20261005_accurate_sevika_locations.sql` | Every sevika's own live position for admins; the Vihar marker follows the lead sevika, never jumps back in time, and rough GPS fixes never replace good ones; GPS track without rough fixes. |

## 2. Real contact numbers (no dummy numbers in the app any more)

- **Area admin number:** Super Admin → Area Management → set each area's admin phone.
  Sevikas' "Vihar desk" / "Area admin" buttons and the SOS SMS backup use it.
- **Central helpdesk (super admin) name + number:** Super Admin → More → Configuration →
  **Central Helpdesk Contact** → Change → Save. It can be changed any time and every change is
  audit-logged. Admins call it, and sevikas fall back to it when their area has no admin number.
- **Each sevika's emergency contact:** she sets it in her Profile.

If a number is missing, the button says so (and points to 112 / 181) instead of dialling a fake number.

## 3. Firebase project (free) — needed for alerts on a closed phone

1. <https://console.firebase.google.com> → **Add project** (Analytics not needed).
2. **Add app → Android**, package name **`com.viharsetu`**.
3. Download **`google-services.json`** → put it at `android/app/google-services.json`
   (it is git-ignored; do not commit it).
4. Project settings → **Service accounts** → **Generate new private key** → saves a JSON file.
   Keep it private; never put it in the app or the repo.

## 4. Deploy the push function (terminal, Supabase CLI)

```powershell
npx supabase login
npx supabase link --project-ref <your-project-ref>
npx supabase secrets set PUSH_WEBHOOK_SECRET=<long-random-text>
npx supabase secrets set FCM_SERVICE_ACCOUNT="$(Get-Content -Raw path\to\service-account.json)"
npx supabase functions deploy send-push --no-verify-jwt
```

## 5. Tell the database where the function is (SQL Editor)

```sql
select vault.create_secret('https://<your-project-ref>.supabase.co/functions/v1/send-push', 'push_function_url');
select vault.create_secret('<the same long-random-text as PUSH_WEBHOOK_SECRET>', 'push_webhook_secret');
```

## 6. Rebuild the app

`google-services.json` is read at build time, so rebuild once (`npx react-native run-android`).
Until it is added the app builds and works normally, just without push.

## How it behaves

| Situation | Sevika's tracking | Admin gets SOS / deviation / halt |
| --- | --- | --- |
| App open | ✅ | ✅ instantly (live connection) |
| Screen locked / other app open | ✅ foreground service + wake lock | ✅ push |
| App swiped away from recents | ✅ foreground service keeps running | ✅ push |
| Phone killed the app (battery saver) | ⚠️ stops — a "Vihar tracking stopped" alarm rings within ~6 min; reopening resumes | ✅ push |
| Phone switched off / force-stopped | ❌ (Android allows nothing) — admins see the last location | ✅ push when it comes back online |

At the start of each Vihar the sevika is asked once to allow the app to run in the background
(battery optimisation). Saying **Allow** is what keeps tracking alive on Vivo / Oppo / Xiaomi /
Samsung phones with aggressive battery savers.

## Join a Vihar by link (WhatsApp)

1. Run `supabase/migrations/20261001_vihar_invite_links.sql` in the SQL Editor.
2. Edge Functions → **Deploy a new function** → name it exactly **`join`** → paste
   `supabase/functions/join/index.ts` → Deploy → Settings → turn **Enforce JWT verification OFF**
   (a browser opening a link has no login). It needs no secrets and never reads the database.
3. In the app: Vihar tab → a Vihar → **Share invite link**. The receiver taps the link (or types
   the code under **Join a Vihar with code**) and a sevika of the Vihar approves the request.

Safety: only approved sevikas can use a code; every request needs approval; codes stop when the
Vihar ends, after 48 h, or on **Stop link**; wrong codes are limited to 10 per 15 minutes.
