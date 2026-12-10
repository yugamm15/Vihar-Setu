-- ==============================================================================
-- JINAARYA VIHAR SETU — Push notifications (alerts reach phones with the app closed)
-- Migration: 20260930_push_notifications.sql
-- Run AFTER 20260929_sos_without_fake_location.sql. Safe to run repeatedly.
--
-- 1. push_tokens: each phone's Firebase token, owned by the signed-in user.
-- 2. SOS → notifications rows for the area admins, super admins and the Vihar
--    team (before this, SOS reached admins only through the live connection).
-- 3. Every new notifications row calls the send-push Edge Function (pg_net),
--    which sends it to that user's phones through Firebase Cloud Messaging.
--
-- AFTER RUNNING THIS, store two secrets once (SQL Editor), replacing the values:
--   select vault.create_secret('https://<project-ref>.supabase.co/functions/v1/send-push', 'push_function_url');
--   select vault.create_secret('<long random text, same as PUSH_WEBHOOK_SECRET>', 'push_webhook_secret');
-- Until both exist, step 3 silently does nothing (alerts still work in-app).
-- ==============================================================================

CREATE EXTENSION IF NOT EXISTS pg_net;

-- 1. PUSH TOKENS -----------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.push_tokens (
    token TEXT PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    platform TEXT NOT NULL DEFAULT 'android',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_push_tokens_user ON public.push_tokens(user_id);

ALTER TABLE public.push_tokens ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users read own push tokens" ON public.push_tokens;
CREATE POLICY "Users read own push tokens" ON public.push_tokens
    FOR SELECT TO authenticated USING (user_id = auth.uid());
-- Writes go only through the two functions below.

-- A phone has one token; whoever is signed in on it now owns it (shared phones).
CREATE OR REPLACE FUNCTION public.register_push_token(p_token TEXT, p_platform TEXT DEFAULT 'android')
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'NOT_AUTHENTICATED';
    END IF;
    IF p_token IS NULL OR length(btrim(p_token)) < 20 THEN
        RAISE EXCEPTION 'INVALID_ARGUMENT: token';
    END IF;
    INSERT INTO public.push_tokens (token, user_id, platform, updated_at)
    VALUES (btrim(p_token), auth.uid(), COALESCE(NULLIF(btrim(p_platform), ''), 'android'), NOW())
    ON CONFLICT (token) DO UPDATE
        SET user_id = auth.uid(), platform = EXCLUDED.platform, updated_at = NOW();
END;
$$;

CREATE OR REPLACE FUNCTION public.unregister_push_token(p_token TEXT)
RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
    DELETE FROM public.push_tokens WHERE token = p_token AND user_id = auth.uid();
$$;

REVOKE ALL ON FUNCTION public.register_push_token(TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.unregister_push_token(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.register_push_token(TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.unregister_push_token(TEXT) TO authenticated;

-- 2. SOS → NOTIFICATIONS ---------------------------------------------------------
CREATE OR REPLACE FUNCTION public.notify_on_emergency()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_name TEXT;
    v_area TEXT;
    v_city TEXT;
    v_phone TEXT;
    v_title TEXT;
    v_body TEXT;
    v_where TEXT;
BEGIN
    SELECT full_name, area, city, phone INTO v_name, v_area, v_city, v_phone
    FROM public.profiles WHERE id = NEW.user_id;

    v_title := CASE NEW.trigger_type::TEXT
        WHEN 'MANUAL_SOS' THEN '🚨 SOS: ' || COALESCE(NULLIF(v_name, ''), 'A sevika') || ' needs help'
        ELSE '🚨 Safety alert: ' || COALESCE(NULLIF(v_name, ''), 'A sevika')
    END;
    v_where := CASE
        WHEN NEW.latitude IS NOT NULL AND NEW.longitude IS NOT NULL
            THEN ' Location: https://maps.google.com/?q=' || NEW.latitude || ',' || NEW.longitude
        ELSE ' Location: see live map.'
    END;
    v_body := COALESCE(NULLIF(v_area, ''), 'Unknown area')
        || CASE WHEN v_phone IS NOT NULL AND v_phone <> '' THEN ' · ' || v_phone ELSE '' END
        || CASE WHEN NEW.battery_percentage IS NOT NULL THEN ' · Battery ' || NEW.battery_percentage || '%' ELSE '' END
        || '.' || v_where;

    INSERT INTO public.notifications (user_id, vihar_id, title, body, type, severity, metadata, notification_key)
    SELECT r.user_id, NEW.vihar_id, v_title, v_body, 'EMERGENCY', 'CRITICAL',
           jsonb_build_object(
               'event', 'SOS',
               'emergency_id', NEW.id,
               'sevika_id', NEW.user_id,
               'trigger_type', NEW.trigger_type::TEXT,
               'latitude', NEW.latitude,
               'longitude', NEW.longitude
           ),
           'sos:' || NEW.id::TEXT || ':' || r.user_id::TEXT
    FROM (
        -- Admins of the sevika's area (or city)
        SELECT ad.user_id
        FROM public.administrators ad
        JOIN public.profiles ap ON ap.id = ad.user_id AND ap.status = 'ACTIVE'
        LEFT JOIN public.areas a ON a.id = ad.area_id
        WHERE ad.is_active = TRUE
          AND (a.name = v_area OR (a.city IS NOT NULL AND a.city = v_city))
        UNION
        -- Every super admin
        SELECT ur.user_id
        FROM public.user_roles ur
        JOIN public.roles ro ON ro.id = ur.role_id AND ro.name::TEXT = 'SUPER_ADMIN'
        JOIN public.profiles sp ON sp.id = ur.user_id AND sp.status = 'ACTIVE'
        UNION
        -- Other sevikas walking in the same Vihar
        SELECT vp.user_id
        FROM public.vihar_participants vp
        WHERE NEW.vihar_id IS NOT NULL
          AND vp.vihar_id = NEW.vihar_id
          AND vp.left_at IS NULL
    ) r
    WHERE r.user_id <> NEW.user_id
    ON CONFLICT DO NOTHING;

    RETURN NEW;
EXCEPTION WHEN OTHERS THEN
    -- Never block the SOS itself because a notification could not be written.
    RAISE WARNING 'notify_on_emergency failed: %', SQLERRM;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_notify_on_emergency ON public.emergencies;
CREATE TRIGGER trg_notify_on_emergency
    AFTER INSERT ON public.emergencies
    FOR EACH ROW EXECUTE FUNCTION public.notify_on_emergency();

-- 3. NOTIFICATIONS → PUSH --------------------------------------------------------
CREATE OR REPLACE FUNCTION public.push_on_notification()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_url TEXT;
    v_secret TEXT;
BEGIN
    -- Skip quickly when this user has no phone registered for push.
    IF NOT EXISTS (SELECT 1 FROM public.push_tokens WHERE user_id = NEW.user_id) THEN
        RETURN NEW;
    END IF;

    SELECT decrypted_secret INTO v_url FROM vault.decrypted_secrets WHERE name = 'push_function_url' LIMIT 1;
    SELECT decrypted_secret INTO v_secret FROM vault.decrypted_secrets WHERE name = 'push_webhook_secret' LIMIT 1;
    IF v_url IS NULL OR v_secret IS NULL THEN
        RETURN NEW; -- push not configured yet
    END IF;

    PERFORM net.http_post(
        url := v_url,
        body := jsonb_build_object('notification_id', NEW.id),
        headers := jsonb_build_object(
            'Content-Type', 'application/json',
            'x-push-secret', v_secret
        ),
        timeout_milliseconds := 10000
    );
    RETURN NEW;
EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'push_on_notification failed: %', SQLERRM;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_push_on_notification ON public.notifications;
CREATE TRIGGER trg_push_on_notification
    AFTER INSERT ON public.notifications
    FOR EACH ROW EXECUTE FUNCTION public.push_on_notification();

NOTIFY pgrst, 'reload schema';
