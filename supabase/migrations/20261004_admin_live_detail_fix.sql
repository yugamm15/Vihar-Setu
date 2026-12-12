-- ==============================================================================
-- JINAARYA VIHAR SETU — Admin live screen shows the real Vihar data
-- Migration: 20261004_admin_live_detail_fix.sql
-- Run AFTER 20261003_vihar_history_and_announcements_fix.sql. Safe to run repeatedly.
-- Brings its own copy of resolve_vihar_area_id (from 20260922) in case that file never ran.
--
-- admin_get_vihar_detail, admin_get_helping_details and admin_get_track found the Vihar's
-- area only through its live-status row (vihar_live_state). When that row was missing, an area
-- admin got "Access Denied" and a Super Admin got empty data, so the screen fell back to
-- placeholders ("Vihar Sevak", "No phone recorded", "4G LTE", "Unknown").
-- The old access check also let ANY signed-in user through (a NULL comparison never raised).
-- Now:
--  * access: Super Admin, the admin of the Vihar's area (found from the Vihar itself), or
--    anyone allowed to monitor it (can_monitor_vihar);
--  * the sevika shown is the one currently responsible (else the Vihar's creator);
--  * when the live-status row is missing, the latest GPS point and the phone's last status
--    (device_status) are used instead, and the row is recreated for a running Vihar.
-- ==============================================================================

-- ==============================================================================
-- 0. PREREQUISITES (from 20260922 / 20260924, in case those never ran on this database)
--    resolve_vihar_area_id is needed by GPS saving, Help alerts and these admin screens.
-- ==============================================================================
ALTER TABLE public.vihar_live_state ADD COLUMN IF NOT EXISTS deviation_level SMALLINT DEFAULT 0;
ALTER TABLE public.vihar_live_state ADD COLUMN IF NOT EXISTS stationary_since TIMESTAMPTZ;
ALTER TABLE public.vihar_live_state ADD COLUMN IF NOT EXISTS is_charging BOOLEAN DEFAULT FALSE;
ALTER TABLE public.vihar_live_state ADD COLUMN IF NOT EXISTS last_alert_type TEXT;
ALTER TABLE public.vihar_live_state ADD COLUMN IF NOT EXISTS last_alert_at TIMESTAMPTZ;

CREATE OR REPLACE FUNCTION public.resolve_vihar_area_id(p_vihar_id UUID)
RETURNS UUID
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_area_id UUID;
    v_vihar RECORD;
BEGIN
    SELECT area_id INTO v_area_id FROM public.vihar_live_state WHERE vihar_id = p_vihar_id;
    IF v_area_id IS NOT NULL THEN
        RETURN v_area_id;
    END IF;

    SELECT v.id, v.user_id, COALESCE(v.area, '') AS area, COALESCE(v.source_name, '') AS source_name
    INTO v_vihar
    FROM public.vihars v
    WHERE v.id = p_vihar_id;

    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    -- a) vihar.area text matches an area name
    IF v_vihar.area <> '' THEN
        SELECT a.id INTO v_area_id
        FROM public.areas a
        WHERE a.is_active = TRUE
          AND (a.name ILIKE '%' || v_vihar.area || '%' OR v_vihar.area ILIKE '%' || a.name || '%')
        LIMIT 1;
    END IF;

    -- b) source name mentions an area
    IF v_area_id IS NULL AND v_vihar.source_name <> '' THEN
        SELECT a.id INTO v_area_id
        FROM public.areas a
        WHERE a.is_active = TRUE
          AND (a.name ILIKE '%' || v_vihar.source_name || '%' OR v_vihar.source_name ILIKE '%' || a.name || '%')
        LIMIT 1;
    END IF;

    -- c) sevak profile area
    IF v_area_id IS NULL THEN
        SELECT a.id INTO v_area_id
        FROM public.profiles p
        JOIN public.areas a ON a.is_active = TRUE
             AND COALESCE(p.area, '') <> ''
             AND (a.name ILIKE '%' || p.area || '%' OR p.area ILIKE '%' || a.name || '%')
        WHERE p.id = v_vihar.user_id
        LIMIT 1;
    END IF;

    -- d) first active area
    IF v_area_id IS NULL THEN
        SELECT id INTO v_area_id FROM public.areas WHERE is_active = TRUE ORDER BY created_at ASC LIMIT 1;
    END IF;

    RETURN v_area_id;
END;
$$;
GRANT EXECUTE ON FUNCTION public.resolve_vihar_area_id(UUID) TO authenticated;

CREATE OR REPLACE FUNCTION public.calculate_haversine_distance_m(
    lat1 DOUBLE PRECISION,
    lon1 DOUBLE PRECISION,
    lat2 DOUBLE PRECISION,
    lon2 DOUBLE PRECISION
)
RETURNS NUMERIC
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
    dlat DOUBLE PRECISION := radians(lat2 - lat1);
    dlon DOUBLE PRECISION := radians(lon2 - lon1);
    a DOUBLE PRECISION;
BEGIN
    a := sin(dlat / 2) ^ 2 + cos(radians(lat1)) * cos(radians(lat2)) * sin(dlon / 2) ^ 2;
    RETURN ROUND((6371000.0 * 2 * atan2(sqrt(GREATEST(0, a)), sqrt(GREATEST(0, 1 - a))))::numeric, 2);
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_can_view_vihar(p_vihar_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_area UUID;
BEGIN
    IF auth.uid() IS NULL THEN
        RETURN FALSE;
    END IF;
    IF public.is_super_admin() OR public.can_monitor_vihar(p_vihar_id) THEN
        RETURN TRUE;
    END IF;
    v_area := public.resolve_vihar_area_id(p_vihar_id);
    -- COALESCE: a non-admin has no area (NULL); NULL must mean "no", never "unknown".
    RETURN COALESCE(v_area IS NOT NULL AND v_area = public.current_admin_area_id(), FALSE);
END;
$$;
REVOKE ALL ON FUNCTION public.admin_can_view_vihar(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_can_view_vihar(UUID) TO authenticated;

-- The sevika currently responsible for the Vihar.
CREATE OR REPLACE FUNCTION public.vihar_responsible_user(p_vihar_id UUID)
RETURNS UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT COALESCE(
        (SELECT vp.user_id FROM public.vihar_participants vp
         WHERE vp.vihar_id = p_vihar_id AND vp.left_at IS NULL
         ORDER BY vp.is_current_responsible DESC, (vp.role::TEXT = 'LEAD_SEVAK') DESC, vp.joined_at ASC NULLS LAST
         LIMIT 1),
        (SELECT v.user_id FROM public.vihars v WHERE v.id = p_vihar_id)
    );
$$;
REVOKE ALL ON FUNCTION public.vihar_responsible_user(UUID) FROM PUBLIC, anon;

-- Live status of a Vihar: the live row, or one built from the latest GPS point + phone status.
CREATE OR REPLACE FUNCTION public.vihar_live_snapshot(p_vihar_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_live JSONB;
    v_loc RECORD;
    v_dev RECORD;
    v_vihar RECORD;
    v_remaining NUMERIC;
BEGIN
    SELECT to_jsonb(ls) INTO v_live FROM public.vihar_live_state ls WHERE ls.vihar_id = p_vihar_id;
    SELECT id, user_id, status::TEXT AS status, dest_lat, dest_lng, safety_status::TEXT AS safety_status
    INTO v_vihar FROM public.vihars WHERE id = p_vihar_id;

    SELECT l.latitude, l.longitude, l.speed_kmh, l.heading, l.accuracy_meters, l.battery_percentage,
           l.network_status, l.recorded_at, l.user_id
    INTO v_loc
    FROM public.vihar_locations l
    WHERE l.vihar_id = p_vihar_id
    ORDER BY l.recorded_at DESC
    LIMIT 1;

    SELECT d.battery_percentage, d.is_charging, d.network_status, d.gps_accuracy_meters, d.last_heartbeat
    INTO v_dev
    FROM public.device_status d
    WHERE d.user_id = COALESCE(v_loc.user_id, public.vihar_responsible_user(p_vihar_id))
    ORDER BY d.last_heartbeat DESC NULLS LAST
    LIMIT 1;

    IF v_live IS NULL THEN
        IF v_loc.latitude IS NULL THEN
            RETURN NULL; -- no live row and no GPS point yet
        END IF;
        IF v_vihar.dest_lat IS NOT NULL THEN
            v_remaining := public.calculate_haversine_distance_m(v_loc.latitude, v_loc.longitude, v_vihar.dest_lat, v_vihar.dest_lng);
        END IF;
        v_live := jsonb_build_object(
            'vihar_id', p_vihar_id,
            'user_id', v_loc.user_id,
            'status', CASE WHEN v_vihar.safety_status = 'EMERGENCY' THEN 'EMERGENCY'
                           WHEN v_vihar.status = 'COMPLETED' THEN 'COMPLETED' ELSE 'SAFE' END,
            'lat', v_loc.latitude,
            'lng', v_loc.longitude,
            'speed', COALESCE(v_loc.speed_kmh, 0),
            'heading', COALESCE(v_loc.heading, 0),
            'accuracy', v_loc.accuracy_meters,
            'battery', COALESCE(v_loc.battery_percentage, v_dev.battery_percentage),
            'is_charging', v_dev.is_charging,
            'network', COALESCE(v_loc.network_status, v_dev.network_status),
            'distance_remaining_m', v_remaining,
            'last_heartbeat_at', GREATEST(v_loc.recorded_at, v_dev.last_heartbeat),
            'updated_at', v_loc.recorded_at,
            'rebuilt_from_gps', TRUE
        );
    ELSE
        -- Fill gaps in the live row from the phone's last status.
        IF (v_live->>'battery') IS NULL AND v_dev.battery_percentage IS NOT NULL THEN
            v_live := v_live || jsonb_build_object('battery', v_dev.battery_percentage);
        END IF;
        IF COALESCE(v_live->>'network', '') = '' AND v_dev.network_status IS NOT NULL THEN
            v_live := v_live || jsonb_build_object('network', v_dev.network_status);
        END IF;
        IF COALESCE((v_live->>'distance_remaining_m')::NUMERIC, 0) <= 0 AND v_vihar.dest_lat IS NOT NULL
           AND (v_live->>'lat') IS NOT NULL THEN
            v_live := v_live || jsonb_build_object('distance_remaining_m',
                public.calculate_haversine_distance_m((v_live->>'lat')::DOUBLE PRECISION, (v_live->>'lng')::DOUBLE PRECISION,
                                                      v_vihar.dest_lat, v_vihar.dest_lng));
        END IF;
    END IF;
    RETURN v_live;
END;
$$;
REVOKE ALL ON FUNCTION public.vihar_live_snapshot(UUID) FROM PUBLIC, anon;

-- 1. DETAIL ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_get_vihar_detail(p_vihar_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NOT public.admin_can_view_vihar(p_vihar_id) THEN
        RAISE EXCEPTION 'Access Denied: Vihar is not in your operational jurisdiction.';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.vihars WHERE id = p_vihar_id) THEN
        RETURN NULL;
    END IF;

    RETURN jsonb_build_object(
        'vihar', (SELECT to_jsonb(v) FROM public.vihars v WHERE v.id = p_vihar_id),
        'live_state', public.vihar_live_snapshot(p_vihar_id),
        'sub_vihars', (SELECT COALESCE(jsonb_agg(to_jsonb(s) ORDER BY s.sub_vihar_number), '[]'::jsonb)
                       FROM public.vihar_subsessions s WHERE s.vihar_id = p_vihar_id),
        'participants', (
            SELECT COALESCE(jsonb_agg(jsonb_build_object(
                'id', vp.id,
                'role', vp.role,
                'is_current_responsible', vp.is_current_responsible,
                'user_id', vp.user_id,
                'full_name', p.full_name,
                'phone', p.phone,
                'avatar_url', p.avatar_url
            ) ORDER BY vp.is_current_responsible DESC, vp.joined_at), '[]'::jsonb)
            FROM public.vihar_participants vp
            JOIN public.profiles p ON p.id = vp.user_id
            WHERE vp.vihar_id = p_vihar_id AND vp.left_at IS NULL
        ),
        'current_hold', (SELECT to_jsonb(h) FROM public.vihar_holds h
                         WHERE h.vihar_id = p_vihar_id AND h.status = 'ACTIVE' ORDER BY h.created_at DESC LIMIT 1),
        'hold_history', (SELECT COALESCE(jsonb_agg(to_jsonb(h) ORDER BY h.created_at DESC), '[]'::jsonb)
                         FROM public.vihar_holds h WHERE h.vihar_id = p_vihar_id),
        'handover_history', (SELECT COALESCE(jsonb_agg(to_jsonb(ho) ORDER BY ho.created_at DESC), '[]'::jsonb)
                             FROM public.vihar_handover ho WHERE ho.vihar_id = p_vihar_id),
        'route_geometry', COALESCE(
            (SELECT vr.polyline_points FROM public.vihar_routes vr
             WHERE vr.vihar_id = p_vihar_id AND vr.is_active_route = TRUE
             ORDER BY vr.created_at DESC LIMIT 1),
            (SELECT v.planned_route_polyline FROM public.vihars v WHERE v.id = p_vihar_id)
        ),
        'emergency_history', (SELECT COALESCE(jsonb_agg(to_jsonb(e) ORDER BY e.triggered_at DESC), '[]'::jsonb)
                              FROM public.emergencies e WHERE e.vihar_id = p_vihar_id)
    );
END;
$$;
REVOKE ALL ON FUNCTION public.admin_get_vihar_detail(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_get_vihar_detail(UUID) TO authenticated;

-- 2. HELPING DETAILS (the responsible sevika's contact and medical details) ----------------
CREATE OR REPLACE FUNCTION public.admin_get_helping_details(p_vihar_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_user_id UUID;
    v_live JSONB;
    v_result JSONB;
BEGIN
    IF NOT public.admin_can_view_vihar(p_vihar_id) THEN
        RAISE EXCEPTION 'Access Denied: Vihar is not in your operational jurisdiction.';
    END IF;

    v_user_id := public.vihar_responsible_user(p_vihar_id);
    IF v_user_id IS NULL THEN
        RETURN NULL;
    END IF;
    v_live := public.vihar_live_snapshot(p_vihar_id);

    -- Viewing someone's medical/contact details is recorded (at most once a minute per viewer).
    IF NOT EXISTS (
        SELECT 1 FROM public.audit_logs
        WHERE actor_id = auth.uid() AND action = 'HELPING_DETAILS_VIEWED'
          AND entity_id = p_vihar_id::TEXT AND created_at > NOW() - INTERVAL '60 seconds'
    ) THEN
        INSERT INTO public.audit_logs (actor_id, action, entity, entity_id, details)
        VALUES (auth.uid(), 'HELPING_DETAILS_VIEWED', 'vihars', p_vihar_id::TEXT,
                jsonb_build_object('vihar_id', p_vihar_id, 'sevika_id', v_user_id));
    END IF;

    SELECT jsonb_build_object(
        'vihar_id', p_vihar_id,
        'user_id', p.id,
        'full_name', p.full_name,
        'avatar_url', p.avatar_url,
        'phone', p.phone,
        'emergency_contact_name', p.emergency_contact_name,
        'emergency_contact_phone', p.emergency_contact_phone,
        'emergency_contact_relation', to_jsonb(p)->>'emergency_contact_relation',
        'blood_group', p.blood_group,
        'medical_notes', to_jsonb(p)->>'medical_notes',
        'responsibility', COALESCE((SELECT CASE WHEN vp.role::TEXT = 'LEAD_SEVAK' THEN 'Lead Sevika' ELSE 'Sevika' END
                                    FROM public.vihar_participants vp
                                    WHERE vp.vihar_id = p_vihar_id AND vp.user_id = p.id AND vp.left_at IS NULL LIMIT 1), 'Lead Sevika'),
        'battery', v_live->'battery',
        'network', v_live->>'network',
        'accuracy', v_live->'accuracy',
        'speed', v_live->'speed',
        'last_heartbeat_at', v_live->>'last_heartbeat_at',
        'lat', v_live->'lat',
        'lng', v_live->'lng'
    ) INTO v_result
    FROM public.profiles p
    WHERE p.id = v_user_id;

    RETURN v_result;
END;
$$;
REVOKE ALL ON FUNCTION public.admin_get_helping_details(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_get_helping_details(UUID) TO authenticated;

-- 3. GPS TRACK -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_get_track(
    p_vihar_id UUID,
    p_since_time TIMESTAMPTZ DEFAULT NULL,
    p_max_points INT DEFAULT 500
)
RETURNS TABLE (
    id UUID,
    latitude DOUBLE PRECISION,
    longitude DOUBLE PRECISION,
    speed_kmh DOUBLE PRECISION,
    heading DOUBLE PRECISION,
    accuracy_meters DOUBLE PRECISION,
    recorded_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_total INT;
    v_step INT := 1;
BEGIN
    IF NOT public.admin_can_view_vihar(p_vihar_id) THEN
        RAISE EXCEPTION 'Access Denied: Vihar is not in your operational jurisdiction.';
    END IF;

    SELECT COUNT(*) INTO v_total
    FROM public.vihar_locations vl
    WHERE vl.vihar_id = p_vihar_id AND (p_since_time IS NULL OR vl.recorded_at > p_since_time);
    IF p_max_points > 0 AND v_total > p_max_points THEN
        v_step := CEIL(v_total::FLOAT / p_max_points)::INT;
    END IF;

    RETURN QUERY
    WITH pts AS (
        SELECT vl.id, vl.latitude, vl.longitude, vl.speed_kmh::DOUBLE PRECISION AS speed_kmh,
               vl.heading::DOUBLE PRECISION AS heading, vl.accuracy_meters::DOUBLE PRECISION AS accuracy_meters,
               vl.recorded_at,
               ROW_NUMBER() OVER (ORDER BY vl.recorded_at ASC) AS rn,
               COUNT(*) OVER () AS total
        FROM public.vihar_locations vl
        WHERE vl.vihar_id = p_vihar_id AND (p_since_time IS NULL OR vl.recorded_at > p_since_time)
    )
    SELECT pts.id, pts.latitude, pts.longitude, pts.speed_kmh, pts.heading, pts.accuracy_meters, pts.recorded_at
    FROM pts
    WHERE (pts.rn % v_step) = 0 OR pts.rn = 1 OR pts.rn = pts.total -- always keep the first and latest point
    ORDER BY pts.recorded_at ASC;
END;
$$;
REVOKE ALL ON FUNCTION public.admin_get_track(UUID, TIMESTAMPTZ, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_get_track(UUID, TIMESTAMPTZ, INT) TO authenticated;

-- 4. Recreate the missing live-status row for running Vihars that already sent GPS points ---
INSERT INTO public.vihar_live_state (vihar_id, area_id, user_id, status, lat, lng, speed, heading, accuracy,
                                     battery, network, last_heartbeat_at, updated_at)
SELECT v.id, public.resolve_vihar_area_id(v.id), l.user_id, 'SAFE', l.latitude, l.longitude,
       COALESCE(l.speed_kmh, 0), COALESCE(l.heading, 0), COALESCE(l.accuracy_meters, 5),
       COALESCE(l.battery_percentage, 100), COALESCE(l.network_status, 'ONLINE'), l.recorded_at, NOW()
FROM public.vihars v
JOIN LATERAL (
    SELECT * FROM public.vihar_locations x WHERE x.vihar_id = v.id ORDER BY x.recorded_at DESC LIMIT 1
) l ON TRUE
WHERE v.status::TEXT = 'ACTIVE'
  AND NOT EXISTS (SELECT 1 FROM public.vihar_live_state s WHERE s.vihar_id = v.id)
  AND public.resolve_vihar_area_id(v.id) IS NOT NULL;


-- ==============================================================================
-- 5. HELP / SOS ALERTS REACH THE ADMINS AND SUPER ADMINS
-- The SOS alert found admins only when the sevika's profile area text exactly equalled an area
-- name, needed the admin's profile to be ACTIVE, and wrote all alerts in one INSERT: one bad row
-- (or a missing unique index for ON CONFLICT) silently dropped every alert.
-- Now both SOS and "I need help" use one recipient list and write each alert on its own.
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.vihar_alert_recipients(p_vihar_id UUID, p_sevika_id UUID, p_include_team BOOLEAN DEFAULT FALSE)
RETURNS TABLE (user_id UUID, reason TEXT)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    WITH me AS (
        SELECT NULLIF(TRIM(p.area), '') AS area, NULLIF(TRIM(p.city), '') AS city
        FROM public.profiles p WHERE p.id = p_sevika_id
    ),
    v_area AS (
        SELECT CASE WHEN p_vihar_id IS NULL THEN NULL ELSE public.resolve_vihar_area_id(p_vihar_id) END AS id
    ),
    all_rows AS (
        -- Admins of the Vihar's area, or of the sevika's area / city
        SELECT ad.user_id, 'AREA_ADMIN'::TEXT AS reason
        FROM public.administrators ad
        LEFT JOIN public.areas a ON a.id = ad.area_id
        LEFT JOIN public.profiles ap ON ap.id = ad.user_id
        CROSS JOIN v_area
        LEFT JOIN me ON TRUE
        WHERE ad.is_active = TRUE
          AND COALESCE(ap.status::TEXT, 'ACTIVE') <> 'DISABLED'
          AND (
              (v_area.id IS NOT NULL AND ad.area_id = v_area.id)
              OR (me.area IS NOT NULL AND a.name IS NOT NULL
                  AND (a.name ILIKE me.area OR me.area ILIKE '%' || a.name || '%'))
              OR (v_area.id IS NULL AND me.city IS NOT NULL AND a.city ILIKE me.city)
          )
        UNION
        -- Every Super Admin
        SELECT ur.user_id, 'SUPER_ADMIN'
        FROM public.user_roles ur
        JOIN public.roles ro ON ro.id = ur.role_id AND ro.name::TEXT = 'SUPER_ADMIN'
        LEFT JOIN public.profiles sp ON sp.id = ur.user_id
        WHERE COALESCE(sp.status::TEXT, 'ACTIVE') <> 'DISABLED'
        UNION
        -- Other sevikas walking in the same Vihar (SOS only)
        SELECT vp.user_id, 'TEAM'
        FROM public.vihar_participants vp
        WHERE p_include_team AND p_vihar_id IS NOT NULL AND vp.vihar_id = p_vihar_id AND vp.left_at IS NULL
    )
    SELECT DISTINCT ON (r.user_id) r.user_id, r.reason
    FROM all_rows r
    WHERE r.user_id IS NOT NULL AND r.user_id IS DISTINCT FROM p_sevika_id
    ORDER BY r.user_id, r.reason;
$$;
REVOKE ALL ON FUNCTION public.vihar_alert_recipients(UUID, UUID, BOOLEAN) FROM PUBLIC, anon, authenticated;

-- Writes one alert per person; a failure for one person never stops the others.
CREATE OR REPLACE FUNCTION public.write_alert_notification(
    p_user_id UUID, p_vihar_id UUID, p_title TEXT, p_body TEXT, p_type TEXT, p_severity TEXT,
    p_metadata JSONB, p_key TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF p_key IS NOT NULL AND EXISTS (SELECT 1 FROM public.notifications WHERE notification_key = p_key) THEN
        RETURN FALSE;
    END IF;
    INSERT INTO public.notifications (user_id, vihar_id, title, body, type, severity, metadata, notification_key)
    VALUES (p_user_id, p_vihar_id, p_title, p_body, p_type, p_severity, COALESCE(p_metadata, '{}'::jsonb), p_key);
    RETURN TRUE;
EXCEPTION
    WHEN unique_violation THEN RETURN FALSE;
    WHEN OTHERS THEN
        RAISE WARNING 'alert for % not written: %', p_user_id, SQLERRM;
        RETURN FALSE;
END;
$$;
REVOKE ALL ON FUNCTION public.write_alert_notification(UUID, UUID, TEXT, TEXT, TEXT, TEXT, JSONB, TEXT) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.notify_on_emergency()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_name TEXT;
    v_area TEXT;
    v_phone TEXT;
    v_title TEXT;
    v_body TEXT;
    r RECORD;
BEGIN
    SELECT full_name, area, phone INTO v_name, v_area, v_phone
    FROM public.profiles WHERE id = NEW.user_id;

    v_title := CASE NEW.trigger_type::TEXT
        WHEN 'MANUAL_SOS' THEN '🚨 SOS: ' || COALESCE(NULLIF(v_name, ''), 'A sevika') || ' needs help'
        ELSE '🚨 Safety alert: ' || COALESCE(NULLIF(v_name, ''), 'A sevika')
    END;
    v_body := COALESCE(NULLIF(v_area, ''), 'Unknown area')
        || CASE WHEN COALESCE(v_phone, '') <> '' THEN ' · ' || v_phone ELSE '' END
        || CASE WHEN NEW.battery_percentage IS NOT NULL THEN ' · Battery ' || NEW.battery_percentage || '%' ELSE '' END
        || '.'
        || CASE WHEN NEW.latitude IS NOT NULL AND NEW.longitude IS NOT NULL
                THEN ' Location: https://maps.google.com/?q=' || NEW.latitude || ',' || NEW.longitude
                ELSE ' Location: see live map.' END;

    FOR r IN SELECT * FROM public.vihar_alert_recipients(NEW.vihar_id, NEW.user_id, TRUE) LOOP
        PERFORM public.write_alert_notification(
            r.user_id, NEW.vihar_id, v_title, v_body, 'EMERGENCY', 'CRITICAL',
            jsonb_build_object('event', 'SOS', 'emergency_id', NEW.id, 'sevika_id', NEW.user_id,
                               'trigger_type', NEW.trigger_type::TEXT, 'latitude', NEW.latitude,
                               'longitude', NEW.longitude, 'recipient', r.reason),
            'sos:' || NEW.id::TEXT || ':' || r.user_id::TEXT);
    END LOOP;
    RETURN NEW;
EXCEPTION WHEN OTHERS THEN
    -- Never block the SOS itself because an alert could not be written.
    RAISE WARNING 'notify_on_emergency failed: %', SQLERRM;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_notify_on_emergency ON public.emergencies;
CREATE TRIGGER trg_notify_on_emergency
    AFTER INSERT ON public.emergencies
    FOR EACH ROW EXECUTE FUNCTION public.notify_on_emergency();

-- Route-deviation / halt / "I need help" alerts (called by report_vihar_alert).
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
    v_sevika UUID;
    v_count INT := 0;
    r RECORD;
BEGIN
    v_area_id := public.resolve_vihar_area_id(p_vihar_id);
    v_sevika := public.vihar_responsible_user(p_vihar_id);

    FOR r IN
        SELECT rc.user_id
        FROM public.vihar_alert_recipients(p_vihar_id, v_sevika, FALSE) rc
        WHERE (rc.reason = 'AREA_ADMIN' OR p_include_super_admins)
          -- the walking team gets its own in-app alarm
          AND rc.user_id NOT IN (SELECT vp.user_id FROM public.vihar_participants vp
                                 WHERE vp.vihar_id = p_vihar_id AND vp.left_at IS NULL)
          AND NOT EXISTS (
              SELECT 1 FROM public.notifications n
              WHERE n.user_id = rc.user_id AND n.vihar_id = p_vihar_id
                AND n.title = p_title AND n.created_at > NOW() - INTERVAL '3 minutes'
          )
    LOOP
        IF public.write_alert_notification(
               r.user_id, p_vihar_id, p_title, p_body, p_type, p_severity,
               COALESCE(p_metadata, '{}'::jsonb) || jsonb_build_object('area_id', v_area_id),
               CASE WHEN p_dedupe_key IS NULL THEN NULL ELSE p_dedupe_key || ':' || r.user_id::TEXT END) THEN
            v_count := v_count + 1;
        END IF;
    END LOOP;
    RETURN v_count;
END;
$$;
REVOKE ALL ON FUNCTION public.notify_vihar_admins(UUID, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, JSONB) FROM PUBLIC, anon, authenticated;

NOTIFY pgrst, 'reload schema';

-- ==============================================================================
-- 6. CHECK — after running, this shows who receives Help/SOS alerts.
--    Every Super Admin should be listed; area admins appear for their area's sevikas.
--    If the list is empty, no account has the SUPER_ADMIN role / no active administrator row.
-- ==============================================================================
SELECT 'alert receivers' AS check_name, p.full_name, rc.reason
FROM public.vihar_alert_recipients(NULL, NULL, FALSE) rc
LEFT JOIN public.profiles p ON p.id = rc.user_id
UNION ALL
SELECT 'last SOS alerts written', COALESCE(e.id::TEXT, '-'),
       (SELECT COUNT(*)::TEXT FROM public.notifications n WHERE n.metadata->>'emergency_id' = e.id::TEXT) || ' alerts'
FROM (SELECT id FROM public.emergencies ORDER BY triggered_at DESC NULLS LAST LIMIT 3) e
UNION ALL
-- Earlier migration files that never ran on this database (empty = all good).
SELECT 'MISSING migration', m.file, 'function ' || m.fn || ' not found'
FROM (VALUES
    ('20260920_start_vihar_gate_and_telemetry.sql', 'record_route_event'),
    ('20260922_sync_device_status_and_battery.sql', 'ingest_locations_batch'),
    ('20260923_route_deviation_and_halt_alerts.sql', 'report_vihar_alert'),
    ('20260923_route_deviation_and_halt_alerts.sql', 'sync_live_state_on_vihar_end'),
    ('20260925_vihar_start_end_100m_gate.sql', 'start_scheduled_vihar'),
    ('20260925_vihar_start_end_100m_gate.sql', 'end_vihar'),
    ('20260926_group_vihar_invitations.sql', 'invite_vihar_sevaks'),
    ('20260926_group_vihar_invitations.sql', 'leave_vihar'),
    ('20260930_push_notifications.sql', 'register_push_token'),
    ('20260931_central_helpdesk_contact.sql', 'super_admin_set_helpdesk_contact'),
    ('20261001_vihar_invite_links.sql', 'request_join_vihar_by_code'),
    ('20261002_vihar_same_place_guard.sql', 'vihars_same_place_guard'),
    ('20261003_vihar_history_and_announcements_fix.sql', 'super_admin_publish_announcement')
) AS m(file, fn)
WHERE NOT EXISTS (
    SELECT 1 FROM pg_proc pr JOIN pg_namespace ns ON ns.oid = pr.pronamespace
    WHERE ns.nspname = 'public' AND pr.proname = m.fn
);
