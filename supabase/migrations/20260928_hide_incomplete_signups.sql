-- ==============================================================================
-- JINAARYA VIHAR SETU — Hide unfinished sign-ups from admins / super admins
-- Migration: 20260928_hide_incomplete_signups.sql
-- Run AFTER 20260927_vihar_locations_client_uuid.sql. Safe to run repeatedly.
--
-- handle_new_user() creates a PENDING profile the moment a sevika verifies her
-- email OTP — before she has entered her name, mobile and area. Admin screens
-- list every PENDING profile, so a half-finished sign-up looked like a request.
--
-- profile_complete is computed by Postgres from the same three fields the app's
-- ProfileSetup screen requires (AppNavigator.isProfileComplete). A RESTRICTIVE
-- policy then hides PENDING + incomplete profiles from everyone except the owner,
-- so every list, count, report and request screen skips them with no app change.
-- The moment she submits her details the row becomes visible as a request.
-- ==============================================================================

ALTER TABLE public.profiles
    ADD COLUMN IF NOT EXISTS profile_complete BOOLEAN
    GENERATED ALWAYS AS (
        COALESCE(btrim(full_name), '') <> ''
        AND COALESCE(btrim(phone), '') <> ''
        AND COALESCE(btrim(area), '') <> ''
    ) STORED;

DROP POLICY IF EXISTS "Hide unfinished sign-ups from others" ON public.profiles;
CREATE POLICY "Hide unfinished sign-ups from others"
    ON public.profiles
    AS RESTRICTIVE
    FOR SELECT
    TO authenticated
    USING (
        id = auth.uid()
        OR status <> 'PENDING'
        OR profile_complete
    );

NOTIFY pgrst, 'reload schema';
