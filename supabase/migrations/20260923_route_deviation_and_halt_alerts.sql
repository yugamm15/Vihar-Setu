-- Migration: 20260923_route_deviation_and_halt_alerts.sql
-- Route deviation (50 m / 100 m / 500 m) and 5-minute halt alerts with
-- escalation to the area Vihar Admin(s) and every Super Admin.
--
-- Run AFTER 20260922_sync_device_status_and_battery.sql. Safe to run more than once.
--
-- What it fixes / adds
--   1. Enum values the app was already sending but the DB rejected
--      (DEVIATION_START / DEVIATION_END, HEARTBEAT_MISSED, ROUTE_DEVIATION_1KM).
--   2. notify_vihar_admins()  - fan-out of an in-app notification to area admins (+ super admins).
--   3. report_vihar_alert()   - single RPC the sevak app calls for every deviation / halt change.
--   4. record_route_event()   - now checks the caller belongs to the vihar.
--   5. admin_live_snapshot()  - also returns deviation_level and stationary_since.
--   6. notifications added to the realtime publication (admins were never pushed anything).
--   7. notifications SELECT policy no longer raises for non super admins.

-- ---------------------------------------------------------------------------
-- 1. Enum values
-- ---------------------------------------------------------------------------
ALTER TYPE public.route_event_type ADD VALUE IF NOT EXISTS 'DEVIATION_START';
ALTER TYPE public.route_event_type ADD VALUE IF NOT EXISTS 'DEVIATION_END';
ALTER TYPE public.route_event_type ADD VALUE IF NOT EXISTS 'STATIONARY_UNRESPONSIVE';
ALTER TYPE public.route_event_type ADD VALUE IF NOT EXISTS 'SAFETY_CHECK_CONFIRMED';
ALTER TYPE public.emergency_trigger_type ADD VALUE IF NOT EXISTS 'HEARTBEAT_MISSED';
ALTER TYPE public.emergency_trigger_type ADD VALUE IF NOT EXISTS 'ROUTE_DEVIATION_1KM';

-- Live-state columns (also created in 20260922; repeated so this file stands alone)
ALTER TABLE public.vihar_live_state ADD COLUMN IF NOT EXISTS deviation_level SMALLINT DEFAULT 0;
ALTER TABLE public.vihar_live_state ADD COLUMN IF NOT EXISTS stationary_since TIMESTAMPTZ;
ALTER TABLE public.vihar_live_state ADD COLUMN IF NOT EXISTS last_alert_type TEXT;
ALTER TABLE public.vihar_live_state ADD COLUMN IF NOT EXISTS last_alert_at TIMESTAMPTZ;

-- ---------------------------------------------------------------------------
-- 2. Caller belongs to vihar?
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_vihar_member(p_vihar_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT EXISTS (
        SELECT 1 FROM public.vihars v
        WHERE v.id = p_vihar_id
          AND (
              v.user_id = auth.uid()
              OR EXISTS (
                  SELECT 1 FROM public.vihar_participants vp
                  WHERE vp.vihar_id = v.id AND vp.user_id = auth.uid()
              )
          )
    );
$$;

-- ---------------------------------------------------------------------------
-- 3. Notification fan-out to area admins (+ optional super admins)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.notify_vihar_admins(
    p_vihar_id UUID,
    p_title TEXT,
    p_body TEXT,
    p_type TEXT,
    p_severity TEXT,
    p_include_super_admins BOOLEAN DEFAULT FALSE,
    p_dedupe_key TEXT DEFAULT NULL,
    p_metadata JSONB DEFAULT '{}'::jsonb
)
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_area_id UUID;
    v_sevak UUID;
    v_count INT := 0;
BEGIN
    v_area_id := public.resolve_vihar_area_id(p_vihar_id);
    SELECT user_id INTO v_sevak FROM public.vihars WHERE id = p_vihar_id;

    WITH recipients AS (
        -- Vihar admins of the vihar's area
        SELECT ad.user_id
        FROM public.administrators ad
        WHERE ad.is_active = TRUE
          AND v_area_id IS NOT NULL
          AND ad.area_id = v_area_id
        UNION
        -- All super admins
        SELECT ur.user_id
        FROM public.user_roles ur
        JOIN public.roles r ON r.id = ur.role_id
        WHERE p_include_super_admins
          AND r.name = 'SUPER_ADMIN'
    ),
    ins AS (
        INSERT INTO public.notifications (
            user_id, vihar_id, title, body, type, severity, metadata, notification_key
        )
        SELECT
            rc.user_id,
            p_vihar_id,
            p_title,
            p_body,
            p_type,
            p_severity,
            COALESCE(p_metadata, '{}'::jsonb) || jsonb_build_object('area_id', v_area_id),
            CASE WHEN p_dedupe_key IS NULL THEN NULL ELSE p_dedupe_key || ':' || rc.user_id::TEXT END
        FROM recipients rc
        WHERE rc.user_id IS NOT NULL
          AND rc.user_id IS DISTINCT FROM v_sevak
        ON CONFLICT (notification_key) WHERE notification_key IS NOT NULL DO NOTHING
        RETURNING 1
    )
    SELECT COUNT(*) INTO v_count FROM ins;

    RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.notify_vihar_admins(UUID, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, JSONB) FROM PUBLIC;
-- Not granted to clients: only called from SECURITY DEFINER RPCs below.

-- ---------------------------------------------------------------------------
-- 4. report_vihar_alert: one entry point for deviation / halt alerts
-- ---------------------------------------------------------------------------
-- p_alert_type:
--   'DEVIATION'                level 1 = >50 m, 2 = >100 m, 3 = >500 m  (3 notifies admins + super admins)
--   'DEVIATION_RESOLVED'       back within the route corridor
--   'STATIONARY'               no movement for 5 minutes (notifies area admins)
--   'STATIONARY_UNRESPONSIVE'  sevak did not answer the safety check (notifies admins + super admins)
--   'STATIONARY_RESOLVED'      sevak moved again or confirmed safe
-- p_episode_id: client generated id of one deviation / halt episode; used to de-duplicate retries.
CREATE OR REPLACE FUNCTION public.report_vihar_alert(
    p_vihar_id UUID,
    p_alert_type TEXT,
    p_level INT DEFAULT 0,
    p_distance_m NUMERIC DEFAULT 0,
    p_latitude DOUBLE PRECISION DEFAULT NULL,
    p_longitude DOUBLE PRECISION DEFAULT NULL,
    p_duration_seconds INT DEFAULT 0,
    p_episode_id TEXT DEFAULT NULL,
    p_message TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_user_id UUID := auth.uid();
    v_vihar RECORD;
    v_sevak_name TEXT;
    v_event_type TEXT;
    v_severity TEXT;
    v_message TEXT;
    v_event_id UUID;
    v_notified INT := 0;
    v_episode TEXT := COALESCE(NULLIF(p_episode_id, ''), to_char(NOW(), 'YYYYMMDDHH24MI'));
    v_key TEXT;
    v_where TEXT;
    v_meta JSONB;
BEGIN
    IF v_user_id IS NULL THEN
        RAISE EXCEPTION 'UNAUTHORIZED: Authentication required.';
    END IF;

    IF NOT public.is_vihar_member(p_vihar_id) THEN
        RAISE EXCEPTION 'FORBIDDEN: You are not part of this vihar.';
    END IF;

    SELECT v.id, v.title, v.source_name, v.dest_name, v.status
    INTO v_vihar
    FROM public.vihars v WHERE v.id = p_vihar_id;

    IF v_vihar.status <> 'ACTIVE' THEN
        RETURN jsonb_build_object('success', false, 'reason', 'VIHAR_NOT_ACTIVE');
    END IF;

    SELECT COALESCE(full_name, 'Vihar Sevak') INTO v_sevak_name FROM public.profiles WHERE id = v_user_id;

    v_where := CASE
        WHEN p_latitude IS NULL OR p_longitude IS NULL THEN 'unknown location'
        ELSE ROUND(p_latitude::numeric, 5)::TEXT || ', ' || ROUND(p_longitude::numeric, 5)::TEXT
    END;

    v_meta := jsonb_build_object(
        'alert_type', p_alert_type,
        'level', p_level,
        'distance_m', ROUND(COALESCE(p_distance_m, 0)),
        'duration_seconds', p_duration_seconds,
        'episode_id', v_episode,
        'latitude', p_latitude,
        'longitude', p_longitude,
        'sevak_id', v_user_id,
        'sevak_name', v_sevak_name
    );

    -- ---- map alert -> route_event + live state ---------------------------------
    IF p_alert_type = 'DEVIATION' THEN
        v_event_type := CASE WHEN p_level >= 3 THEN 'DEVIATION_LEVEL_2' ELSE 'DEVIATION_LEVEL_1' END;
        v_severity := CASE WHEN p_level >= 3 THEN 'CRITICAL' WHEN p_level = 2 THEN 'WARNING' ELSE 'INFO' END;
        v_message := COALESCE(p_message,
            'Route deviation level ' || p_level || ': ' || ROUND(COALESCE(p_distance_m, 0)) || ' m away from the planned route.');

        UPDATE public.vihar_live_state
        SET deviation_level = GREATEST(p_level, 0),
            deviation_distance_m = COALESCE(p_distance_m, deviation_distance_m),
            status = CASE WHEN status = 'EMERGENCY' THEN status
                          WHEN p_level >= 2 THEN 'WARNING' ELSE status END,
            last_alert_type = 'DEVIATION_L' || p_level,
            last_alert_at = NOW(),
            updated_at = NOW()
        WHERE vihar_id = p_vihar_id;

    ELSIF p_alert_type = 'DEVIATION_RESOLVED' THEN
        v_event_type := 'ROUTE_RECOVERED';
        v_severity := 'INFO';
        v_message := COALESCE(p_message,
            'Back on the planned route (max ' || ROUND(COALESCE(p_distance_m, 0)) || ' m, '
            || COALESCE(p_duration_seconds, 0) || ' s off route).');

        UPDATE public.vihar_live_state
        SET deviation_level = 0,
            deviation_distance_m = 0,
            status = CASE WHEN status = 'WARNING' AND stationary_since IS NULL THEN 'SAFE' ELSE status END,
            last_alert_type = 'DEVIATION_RESOLVED',
            last_alert_at = NOW(),
            updated_at = NOW()
        WHERE vihar_id = p_vihar_id;

    ELSIF p_alert_type = 'STATIONARY' THEN
        v_event_type := 'STATIONARY_ALERT';
        v_severity := 'WARNING';
        v_message := COALESCE(p_message,
            'No movement for ' || GREATEST(1, COALESCE(p_duration_seconds, 300) / 60) || ' minutes without a planned hold.');

        UPDATE public.vihar_live_state
        SET stationary_since = COALESCE(stationary_since, NOW() - make_interval(secs => COALESCE(p_duration_seconds, 300))),
            status = CASE WHEN status IN ('EMERGENCY', 'ON_HOLD') THEN status ELSE 'WARNING' END,
            last_alert_type = 'STATIONARY',
            last_alert_at = NOW(),
            updated_at = NOW()
        WHERE vihar_id = p_vihar_id;

    ELSIF p_alert_type = 'STATIONARY_UNRESPONSIVE' THEN
        v_event_type := 'STATIONARY_UNRESPONSIVE';
        v_severity := 'CRITICAL';
        v_message := COALESCE(p_message,
            'Sevak has not moved for ' || GREATEST(1, COALESCE(p_duration_seconds, 300) / 60)
            || ' minutes and did not answer the safety check.');

        UPDATE public.vihar_live_state
        SET status = CASE WHEN status = 'EMERGENCY' THEN status ELSE 'WARNING' END,
            last_alert_type = 'STATIONARY_UNRESPONSIVE',
            last_alert_at = NOW(),
            updated_at = NOW()
        WHERE vihar_id = p_vihar_id;

        UPDATE public.vihars
        SET safety_status = CASE WHEN safety_status::TEXT = 'EMERGENCY' THEN safety_status ELSE 'WARNING' END,
            updated_at = NOW()
        WHERE id = p_vihar_id;

    ELSIF p_alert_type = 'STATIONARY_RESOLVED' THEN
        v_event_type := 'SAFETY_CHECK_CONFIRMED';
        v_severity := 'INFO';
        v_message := COALESCE(p_message, 'Sevak confirmed safe / movement resumed.');

        UPDATE public.vihar_live_state
        SET stationary_since = NULL,
            status = CASE WHEN status = 'WARNING' AND COALESCE(deviation_level, 0) < 2 THEN 'SAFE' ELSE status END,
            last_alert_type = 'STATIONARY_RESOLVED',
            last_alert_at = NOW(),
            updated_at = NOW()
        WHERE vihar_id = p_vihar_id;
    ELSE
        RAISE EXCEPTION 'INVALID_ARGUMENT: Unknown alert type %', p_alert_type;
    END IF;

    INSERT INTO public.route_events (
        vihar_id, event_type, severity, message, latitude, longitude, metadata, created_at
    ) VALUES (
        p_vihar_id,
        v_event_type::public.route_event_type,
        v_severity::public.severity_level_type,
        v_message,
        p_latitude,
        p_longitude,
        v_meta,
        NOW()
    ) RETURNING id INTO v_event_id;

    -- ---- admin notifications -------------------------------------------------
    v_key := 'va:' || p_vihar_id::TEXT || ':' || p_alert_type || ':' || COALESCE(p_level, 0) || ':' || v_episode;

    IF p_alert_type = 'DEVIATION' AND p_level >= 3 THEN
        v_notified := public.notify_vihar_admins(
            p_vihar_id,
            'Route deviation > 500 m',
            v_sevak_name || ' is ' || ROUND(COALESCE(p_distance_m, 0)) || ' m off the planned route ('
                || COALESCE(v_vihar.source_name, 'origin') || ' → ' || COALESCE(v_vihar.dest_name, 'destination')
                || '). Last location: ' || v_where || '.',
            'DEVIATION', 'CRITICAL', TRUE, v_key, v_meta || jsonb_build_object('event_id', v_event_id)
        );
    ELSIF p_alert_type = 'DEVIATION_RESOLVED' AND COALESCE(p_level, 0) >= 3 THEN
        -- Only tell admins it's resolved if they were told about it in the first place.
        v_notified := public.notify_vihar_admins(
            p_vihar_id,
            'Back on route',
            v_sevak_name || ' has returned to the planned route.',
            'DEVIATION', 'INFO', TRUE, v_key, v_meta || jsonb_build_object('event_id', v_event_id)
        );
    ELSIF p_alert_type = 'STATIONARY' THEN
        v_notified := public.notify_vihar_admins(
            p_vihar_id,
            'Vihar halted for 5+ minutes',
            v_sevak_name || ' has not moved for ' || GREATEST(1, COALESCE(p_duration_seconds, 300) / 60)
                || ' minutes (no hold registered). Location: ' || v_where || '. Safety check sent to the sevak.',
            'SAFETY_CHECK', 'WARNING', FALSE, v_key, v_meta || jsonb_build_object('event_id', v_event_id)
        );
    ELSIF p_alert_type = 'STATIONARY_UNRESPONSIVE' THEN
        v_notified := public.notify_vihar_admins(
            p_vihar_id,
            'No response to safety check',
            v_sevak_name || ' has been stationary for ' || GREATEST(1, COALESCE(p_duration_seconds, 300) / 60)
                || ' minutes and did not answer "Are you safe?". Location: ' || v_where || '. Please call now.',
            'SAFETY_CHECK', 'CRITICAL', TRUE, v_key, v_meta || jsonb_build_object('event_id', v_event_id)
        );
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'event_id', v_event_id,
        'notified', v_notified
    );
END;
$$;

REVOKE ALL ON FUNCTION public.report_vihar_alert(UUID, TEXT, INT, NUMERIC, DOUBLE PRECISION, DOUBLE PRECISION, INT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.report_vihar_alert(UUID, TEXT, INT, NUMERIC, DOUBLE PRECISION, DOUBLE PRECISION, INT, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_vihar_member(UUID) TO authenticated;

-- ---------------------------------------------------------------------------
-- 5. record_route_event: keep the old signature, add membership check
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_route_event(
    p_vihar_id UUID,
    p_event_type TEXT,
    p_severity TEXT,
    p_message TEXT,
    p_latitude DOUBLE PRECISION DEFAULT NULL,
    p_longitude DOUBLE PRECISION DEFAULT NULL,
    p_metadata JSONB DEFAULT '{}'::jsonb
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_event_id UUID;
BEGIN
    IF auth.uid() IS NULL OR NOT public.is_vihar_member(p_vihar_id) THEN
        RAISE EXCEPTION 'FORBIDDEN: You are not part of this vihar.';
    END IF;

    INSERT INTO public.route_events (
        vihar_id, event_type, severity, message, latitude, longitude, metadata, created_at
    ) VALUES (
        p_vihar_id,
        p_event_type::public.route_event_type,
        p_severity::public.severity_level_type,
        p_message,
        p_latitude,
        p_longitude,
        COALESCE(p_metadata, '{}'::jsonb),
        NOW()
    ) RETURNING id INTO v_event_id;

    IF p_event_type = 'DEVIATION_START' THEN
        UPDATE public.vihar_live_state
        SET status = 'WARNING', updated_at = NOW()
        WHERE vihar_id = p_vihar_id AND status = 'SAFE';
    ELSIF p_event_type = 'DEVIATION_END' THEN
        UPDATE public.vihar_live_state
        SET status = 'SAFE', updated_at = NOW()
        WHERE vihar_id = p_vihar_id AND status = 'WARNING';
    END IF;

    RETURN v_event_id;
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. admin_live_snapshot with deviation_level / stationary_since
--    (return type changes, so the function must be dropped first)
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.admin_live_snapshot(UUID);

CREATE FUNCTION public.admin_live_snapshot(p_area_id UUID DEFAULT NULL)
RETURNS TABLE (
    vihar_id UUID,
    area_id UUID,
    area_name TEXT,
    user_id UUID,
    sevak_name TEXT,
    sevak_phone TEXT,
    sevak_photo TEXT,
    blood_group TEXT,
    emergency_contact_phone TEXT,
    subvihar_id UUID,
    subvihar_number INT,
    subvihar_label TEXT,
    source_name TEXT,
    dest_name TEXT,
    title TEXT,
    status TEXT,
    lat DOUBLE PRECISION,
    lng DOUBLE PRECISION,
    speed NUMERIC,
    heading NUMERIC,
    accuracy NUMERIC,
    battery INT,
    network TEXT,
    route_progress_m NUMERIC,
    distance_remaining_m NUMERIC,
    eta_at TIMESTAMPTZ,
    deviation_distance_m NUMERIC,
    hold_active BOOLEAN,
    last_heartbeat_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ,
    is_simulated BOOLEAN,
    deviation_level SMALLINT,
    stationary_since TIMESTAMPTZ,
    last_alert_type TEXT,
    last_alert_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_target_area UUID;
BEGIN
    IF public.is_super_admin() THEN
        v_target_area := p_area_id; -- optional filter for super admin
    ELSE
        v_target_area := public.current_admin_area_id();
        IF v_target_area IS NULL THEN
            RETURN;
        END IF;
    END IF;

    RETURN QUERY
    SELECT
        ls.vihar_id,
        ls.area_id,
        a.name::TEXT AS area_name,
        ls.user_id,
        COALESCE(p.full_name, 'Vihar Sevak')::TEXT,
        COALESCE(p.phone, '')::TEXT,
        p.avatar_url::TEXT,
        COALESCE(p.blood_group, '')::TEXT,
        COALESCE(p.emergency_contact_phone, '')::TEXT,
        ls.subvihar_id,
        COALESCE(sub.sub_vihar_number, 1)::INT,
        COALESCE('Sub-Vihar #' || sub.sub_vihar_number::TEXT, 'Sub-Vihar #1')::TEXT,
        COALESCE(v.source_name, 'Origin')::TEXT,
        COALESCE(v.dest_name, 'Destination')::TEXT,
        COALESCE(v.title, 'Pujya Sadhviji Bhagwant Vihar')::TEXT,
        ls.status::TEXT,
        ls.lat,
        ls.lng,
        ls.speed::NUMERIC,
        ls.heading::NUMERIC,
        ls.accuracy::NUMERIC,
        ls.battery,
        ls.network::TEXT,
        ls.route_progress_m::NUMERIC,
        ls.distance_remaining_m::NUMERIC,
        ls.eta_at,
        ls.deviation_distance_m::NUMERIC,
        ls.hold_active,
        ls.last_heartbeat_at,
        ls.updated_at,
        ls.is_simulated,
        COALESCE(ls.deviation_level, 0)::SMALLINT,
        ls.stationary_since,
        ls.last_alert_type,
        ls.last_alert_at
    FROM public.vihar_live_state ls
    JOIN public.vihars v ON ls.vihar_id = v.id
    JOIN public.areas a ON ls.area_id = a.id
    LEFT JOIN public.profiles p ON ls.user_id = p.id
    LEFT JOIN public.vihar_subsessions sub ON ls.subvihar_id = sub.id
    WHERE (v_target_area IS NULL OR ls.area_id = v_target_area)
      AND v.status = 'ACTIVE'
    ORDER BY
        CASE ls.status
            WHEN 'EMERGENCY' THEN 1
            WHEN 'WARNING' THEN 2
            WHEN 'OFFLINE' THEN 3
            WHEN 'ON_HOLD' THEN 4
            WHEN 'SAFE' THEN 5
            ELSE 6
        END,
        ls.updated_at DESC;
END;
$$;

GRANT EXECUTE ON FUNCTION public.admin_live_snapshot(UUID) TO authenticated;

-- ---------------------------------------------------------------------------
-- 7. Notifications: readable without raising, and pushed over realtime
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS "Recipients and active Super Admins read notifications" ON public.notifications;
CREATE POLICY "Recipients and active Super Admins read notifications" ON public.notifications
FOR SELECT TO authenticated
USING (user_id = auth.uid() OR public.is_super_admin());

DO $$
BEGIN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.notifications;
EXCEPTION WHEN duplicate_object THEN NULL;
          WHEN OTHERS THEN NULL;
END $$;

DO $$
BEGIN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.vihar_live_state;
EXCEPTION WHEN duplicate_object THEN NULL;
          WHEN OTHERS THEN NULL;
END $$;

-- Helpful index for the admin alert feed
CREATE INDEX IF NOT EXISTS idx_route_events_vihar_created ON public.route_events(vihar_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 8. Close the live radar row when a vihar is completed / cancelled
--    (the app only updates public.vihars; admins' radar watches vihar_live_state)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.sync_live_state_on_vihar_end()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    IF NEW.status IN ('COMPLETED', 'CANCELLED') AND OLD.status IS DISTINCT FROM NEW.status THEN
        UPDATE public.vihar_live_state
        SET status = 'COMPLETED',
            deviation_level = 0,
            stationary_since = NULL,
            hold_active = FALSE,
            updated_at = NOW()
        WHERE vihar_id = NEW.id;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_live_state_on_vihar_end ON public.vihars;
CREATE TRIGGER trg_sync_live_state_on_vihar_end
AFTER UPDATE OF status ON public.vihars
FOR EACH ROW
EXECUTE FUNCTION public.sync_live_state_on_vihar_end();
