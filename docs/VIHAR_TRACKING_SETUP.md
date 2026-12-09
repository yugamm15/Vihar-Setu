# Vihar live tracking, route deviation & halt alerts – setup

## 1. Database (Supabase SQL editor, in this order)
1. `supabase/migrations/20260922_sync_device_status_and_battery.sql`
2. `supabase/migrations/20260923_route_deviation_and_halt_alerts.sql`
3. `supabase/migrations/20260924_start_vihar_rpc_fix.sql`: creates `start_vihar` (the "Start Vihar Seva" button). Don't run the old `20260920` file.
4. `supabase/migrations/20260925_vihar_start_end_100m_gate.sql`: 100 m rule. A Vihar (new or scheduled) starts only within 100 m of its starting point. Ending within 100 m of the destination is normal; ending farther away needs a written reason, which is sent to the area Vihar Admin and Super Admins (stored in `vihars.end_reason`).
5. `supabase/migrations/20260926_group_vihar_invitations.sql`: group Vihar. The creator adds other sevikas by mobile number; they get an in-app invitation to accept or reject. Accepted sevikas share the same Vihar (counted once), any of them can start or end it, and all their phones track GPS and get alerts.

These add `ingest_locations_batch` (live lat/lng storage), `report_vihar_alert` (deviation/halt alerts and admin notifications), the new live-state columns, realtime for `notifications` and `vihar_live_state`, and a trigger that closes the admin radar row when a vihar ends.

## 2. Ola Maps (place search + walking routes)
Use one of these:
- **Recommended:** deploy the edge functions and keep the key on the server:
  ```
  supabase secrets set OLA_MAPS_API_KEY=<your key>
  supabase functions deploy maps-search
  supabase functions deploy maps-route
  ```
- **Quick test:** put the key in `src/core/config/localKeys.js` → `OLA_MAPS_API_KEY`. This file is git-ignored, and `npm install` creates it from `localKeys.example.js`. Never put the key in `env.js`, which is committed.

If neither is set, search still finds the built-in upashrays, but routes are approximate straight lines. With an approximate route, only the 500 m alert is used.

## 3. Android build
The maps now use MapLibre with OpenStreetMap tiles, so no Google key is needed. Rebuild the app once, because native modules and the manifest changed:
```
npx react-native run-android
```

## How it works
| Event | Sevak phone | Server / admins |
|---|---|---|
| ≥ 50 m off route (8 s, 2 GPS fixes) | "Wrong direction" notification, vibration, voice, banner | route event logged |
| ≥ 100 m | louder alarm and a full-screen warning that repeats every minute until acknowledged | route event logged, live radar shows level 2 |
| ≥ 500 m | critical alarm | **area Vihar Admin + all Super Admins notified** |
| back within 35 m | "Back on route" | episode closed (admins told if it was a 500 m alert) |
| no movement > 30 m for 5 min, no hold | "Are you safe?" screen + alarm notification | area Vihar Admin notified |
| no answer within 2 min (or "I need help") | – | **Admin + Super Admins notified (critical)** |

- Live position is sent every 15 s, and at least once a minute while standing still. It goes to `vihar_locations` (history) and `vihar_live_state` (radar). The admin and super-admin Live Radar shows it in realtime, along with the deviation level and halt time.
- Starting a hold pauses deviation and halt alarms.
- Offline: alerts and points are queued and sent when the network returns.
- Logic test: `npx jest __tests__/viharSafetyEngine.test.js`
