-- ==============================================================================
-- JINAARYA VIHAR SETU — SOS must never fail, and never carry a fake location
-- Migration: 20260929_sos_without_fake_location.sql
-- Run AFTER 20260928_hide_incomplete_signups.sql. Safe to run repeatedly.
--
-- The app used to put Surat's centre (21.1959, 72.7933) into an SOS when the phone
-- had no GPS fix yet, because emergencies.latitude/longitude were NOT NULL. That
-- sent admins to the wrong place. Now the app sends NULL when there is no fix
-- (admins then use the Vihar's last live ping), so the columns must allow NULL.
-- ==============================================================================

ALTER TABLE public.emergencies ALTER COLUMN latitude DROP NOT NULL;
ALTER TABLE public.emergencies ALTER COLUMN longitude DROP NOT NULL;

-- Central Vihar helpdesk number used by "Call Central Helpdesk" (admin) buttons.
-- Left empty on purpose: the Super Admin sets the real number (Configuration screen
-- or: UPDATE public.system_settings SET value = '"+91XXXXXXXXXX"' WHERE key = 'central_helpdesk_phone';)
INSERT INTO public.system_settings (key, value, description)
VALUES ('central_helpdesk_phone', '""'::jsonb, 'Central Vihar helpdesk phone number shown to admins (no dummy numbers)')
ON CONFLICT (key) DO NOTHING;

NOTIFY pgrst, 'reload schema';
