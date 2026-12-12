-- ==============================================================================
-- JINAARYA VIHAR SETU — Accurate live location of every sevika for admins
-- Migration: 20261005_accurate_sevika_locations.sql
-- Run AFTER 20261004_admin_live_detail_fix.sql. Safe to run repeatedly.
--
-- Problems fixed:
--  * In a group Vihar every sevika's phone overwrote the one live position of the Vihar,
--    so the admin's marker jumped between sevikas.
--  * A batch sent late (after the phone was offline) could move the marker back to an
--    older place.
--  * A rough fix (cell tower / Wi-Fi, hundreds of metres off) replaced a good GPS fix.
--  * Missing values were stored as invented ones (accuracy 5 m, battery 100 %).
-- Now:
--  * vihar_member_positions keeps the latest good position of EACH sevika.
--  * The Vihar's live marker follows the responsible sevika (another sevika's phone is used
--    only while hers is silent for 2 minutes), never goes back in time, and a rough fix
--    never replaces a recent good one.
--  * admin_get_vihar_members gives admins every sevika's own position.
--  * admin_get_track leaves out rough fixes and says which sevika each point belongs to.
-- ==============================================================================

-- 1. Settings -----------------------------------------------------------------------
-- A fix is "good" at or below this accuracy (metres).
CREATE OR REPLACE FUNCTION public.vihar_good_fix_m()
RETURNS NUMERIC LANGUAGE sql IMMUTABLE AS $$ SELECT 75::NUMERIC $$;

ALTER TABLE public.vihar_live_state ADD COLUMN IF NOT EXISTS last_point_at TIMESTAMPTZ;

-- 2. Latest position of each sevika in a Vihar ---------------------------------------
CREATE TABLE IF NOT EXISTS public.vihar_member_positions (
    vihar_id UUID NOT NULL REFERENCES public.vihars(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    lat DOUBLE PRECISION NOT NULL,
    lng DOUBLE PRECISION NOT NULL,
    accuracy NUMERIC(8,2),
    speed NUMERIC(6,2),
    heading NUMERIC(6,2),
    battery INT,
    is_charging BOOLEAN,
    network TEXT,
    recorded_at TIMESTAMPTZ NOT NULL,      -- when the phone took this fix
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), -- last time this phone sent anything
    PRIMARY KEY (vihar_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_vihar_member_positions_vihar ON public.vihar_member_positions(vihar_id);

ALTER TABLE public.vihar_member_positions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Admins and team read member positions" ON public.vihar_member_positions;
CREATE POLICY "Admins and team read member positions" ON public.vihar_member_positions
FOR SELECT TO authenticated
USING (public.admin_can_view_vihar(vihar_id));
-- No insert/update/delete policies: only ingest_locations_batch (SECURITY DEFINER) writes.
REVOKE INSERT, UPDATE, DELETE ON public.vihar_member_positions FROM anon, authenticated;
GRANT SELECT ON public.vihar_member_positions TO authenticated;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime')
       AND NOT EXISTS (SELECT 1 FROM pg_publication_tables
                       WHERE pubname = 'supabase_realtime' AND schemaname = 'public'
                         AND tablename = 'vihar_member_positions') THEN
        ALTER PUBLICATION supabase_realtime ADD TABLE public.vihar_member_positions;
    END IF;
EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'realtime publication not changed: %', SQLERRM;
END;
$$;

-- 3. GPS ingestion ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.ingest_locations_batch(p_batch JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_user_id UUID := auth.uid();
    v_item JSONB;
    v_vihar_id UUID;
    v_client_uuid UUID;
    v_lat DOUBLE PRECISION;
    v_lng DOUBLE PRECISION;
    v_acc NUMERIC;
    v_point_time TIMESTAMPTZ;
    v_is_active BOOLEAN;
    v_rows INT;
    v_inserted_count INT := 0;
    v_good_m NUMERIC := public.vihar_good_fix_m();
    -- best point of this batch (one phone sends one Vihar at a time)
    v_best JSONB := NULL;
    v_best_vihar UUID := NULL;
    v_best_time TIMESTAMPTZ;
    v_best_good BOOLEAN := FALSE;
    v_last JSONB := NULL; -- newest point of the batch, for battery / network
    v_last_time TIMESTAMPTZ;
    v_is_good BOOLEAN;
    -- decisions
    mp RECORD;
    v_accept BOOLEAN;
    v_responsible UUID;
    v_resp_pos RECORD;
    v_drive_live BOOLEAN;
    v_area_id UUID;
    v_live_status TEXT;
    v_battery INT;
    v_network TEXT;
BEGIN
    IF v_user_id IS NULL THEN
        RAISE EXCEPTION 'UNAUTHORIZED: Authentication required.';
    END IF;
    IF jsonb_typeof(p_batch) <> 'array' THEN
        RAISE EXCEPTION 'INVALID_ARGUMENT: p_batch must be a JSON array.';
    END IF;

    FOR v_item IN SELECT * FROM jsonb_array_elements(p_batch)
    LOOP
        BEGIN
            v_vihar_id := (v_item->>'vihar_id')::uuid;
            v_lat := (v_item->>'lat')::double precision;
            v_lng := (v_item->>'lng')::double precision;
            v_acc := NULLIF(v_item->>'accuracy', '')::numeric;
        EXCEPTION WHEN OTHERS THEN
            CONTINUE; -- malformed point: drop it instead of failing the batch
        END;

        -- Impossible coordinates (incl. the 0,0 "no fix" value) are never stored.
        IF v_vihar_id IS NULL OR v_lat IS NULL OR v_lng IS NULL
           OR v_lat NOT BETWEEN -90 AND 90 OR v_lng NOT BETWEEN -180 AND 180
           OR (abs(v_lat) < 0.0001 AND abs(v_lng) < 0.0001) THEN
            CONTINUE;
        END IF;
        IF v_acc IS NOT NULL AND v_acc < 0 THEN
            v_acc := NULL;
        END IF;

        BEGIN
            v_point_time := COALESCE((v_item->>'recorded_at')::timestamptz, NOW());
        EXCEPTION WHEN OTHERS THEN
            v_point_time := NOW();
        END;

        -- Only the vihar owner or a participant may write points: while the Vihar runs, or
        -- (points recorded before the end still waiting on the phone) up to 24 h after it ended.
        v_is_active := NULL;
        SELECT (v.status::TEXT = 'ACTIVE') INTO v_is_active
        FROM public.vihars v
        WHERE v.id = v_vihar_id
          AND (
              v.status::TEXT = 'ACTIVE'
              OR (v.status::TEXT = 'COMPLETED'
                  AND v.completed_at > NOW() - INTERVAL '24 hours'
                  AND v_point_time <= v.completed_at + INTERVAL '5 minutes')
          )
          AND (
              v.user_id = v_user_id
              OR EXISTS (SELECT 1 FROM public.vihar_participants vp
                         WHERE vp.vihar_id = v.id AND vp.user_id = v_user_id)
          );
        IF v_is_active IS NULL THEN
            CONTINUE;
        END IF;

        -- A phone clock running ahead must not create points "in the future"
        -- (checked after the end-of-Vihar rule, so it cannot sneak points past the end).
        IF v_point_time > NOW() + INTERVAL '2 minutes' THEN
            v_point_time := NOW();
        END IF;

        BEGIN
            v_client_uuid := (v_item->>'client_uuid')::uuid;
        EXCEPTION WHEN OTHERS THEN
            v_client_uuid := NULL;
        END;

        INSERT INTO public.vihar_locations (
            client_uuid, vihar_id, user_id, latitude, longitude, speed_kmh, heading,
            accuracy_meters, altitude, battery_percentage, network_status, recorded_at, synced_at
        ) VALUES (
            COALESCE(v_client_uuid, gen_random_uuid()),
            v_vihar_id, v_user_id, v_lat, v_lng,
            LEAST(GREATEST(COALESCE(NULLIF(v_item->>'speed', '')::numeric, 0), 0), 999),
            COALESCE(NULLIF(v_item->>'heading', '')::numeric, 0),
            LEAST(v_acc, 9999),
            NULLIF(v_item->>'altitude', '')::numeric,
            NULLIF(v_item->>'battery', '')::int,
            COALESCE(NULLIF(v_item->>'network', ''), 'ONLINE'),
            v_point_time,
            NOW()
        )
        ON CONFLICT (client_uuid) WHERE client_uuid IS NOT NULL DO NOTHING;
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        IF v_rows = 0 THEN
            CONTINUE; -- same point sent twice (retry): already handled
        END IF;
        v_inserted_count := v_inserted_count + 1;

        IF NOT v_is_active THEN
            CONTINUE; -- late points of a finished Vihar only complete its history
        END IF;

        IF v_last IS NULL OR v_point_time >= v_last_time THEN
            v_last := v_item;
            v_last_time := v_point_time;
        END IF;

        -- Best position of the batch: the newest good fix, else the newest fix.
        v_is_good := v_acc IS NOT NULL AND v_acc <= v_good_m;
        IF v_best IS NULL
           OR (v_is_good AND NOT v_best_good)
           OR (v_is_good = v_best_good AND v_point_time >= v_best_time) THEN
            v_best := v_item || jsonb_build_object(
                'lat', v_lat, 'lng', v_lng,
                'accuracy', LEAST(v_acc, 9999),  -- fits the numeric columns
                'speed', LEAST(GREATEST(COALESCE(NULLIF(v_item->>'speed', '')::numeric, 0), 0), 999));
            v_best_vihar := v_vihar_id;
            v_best_time := v_point_time;
            v_best_good := v_is_good;
        END IF;
    END LOOP;

    IF v_best IS NULL THEN
        RETURN jsonb_build_object('success', true, 'inserted_points', v_inserted_count);
    END IF;

    v_battery := NULLIF(v_last->>'battery', '')::int;
    v_network := NULLIF(v_last->>'network', '');

    -- 3a. This sevika's own position ----------------------------------------------------
    SELECT * INTO mp FROM public.vihar_member_positions
    WHERE vihar_id = v_best_vihar AND user_id = v_user_id;

    v_accept := mp.vihar_id IS NULL
        OR (v_best_time > mp.recorded_at
            AND (v_best_good
                 OR mp.accuracy IS NULL OR mp.accuracy > v_good_m          -- old one was rough too
                 OR mp.recorded_at < v_best_time - INTERVAL '2 minutes'));  -- no good fix lately

    IF mp.vihar_id IS NULL THEN
        INSERT INTO public.vihar_member_positions
            (vihar_id, user_id, lat, lng, accuracy, speed, heading, battery, is_charging, network, recorded_at, last_seen_at)
        VALUES (v_best_vihar, v_user_id, (v_best->>'lat')::double precision, (v_best->>'lng')::double precision,
                (v_best->>'accuracy')::numeric, NULLIF(v_best->>'speed', '')::numeric, NULLIF(v_best->>'heading', '')::numeric,
                v_battery, NULLIF(v_last->>'is_charging', '')::boolean, v_network, v_best_time, NOW())
        ON CONFLICT (vihar_id, user_id) DO NOTHING;
    ELSIF v_accept THEN
        UPDATE public.vihar_member_positions SET
            lat = (v_best->>'lat')::double precision,
            lng = (v_best->>'lng')::double precision,
            accuracy = (v_best->>'accuracy')::numeric,
            speed = NULLIF(v_best->>'speed', '')::numeric,
            heading = NULLIF(v_best->>'heading', '')::numeric,
            battery = COALESCE(v_battery, battery),
            is_charging = COALESCE(NULLIF(v_last->>'is_charging', '')::boolean, is_charging),
            network = COALESCE(v_network, network),
            recorded_at = v_best_time,
            last_seen_at = NOW()
        WHERE vihar_id = v_best_vihar AND user_id = v_user_id;
    ELSE
        -- Fix not good enough to move her marker, but the phone is alive.
        UPDATE public.vihar_member_positions SET
            battery = COALESCE(v_battery, battery),
            network = COALESCE(v_network, network),
            last_seen_at = NOW()
        WHERE vihar_id = v_best_vihar AND user_id = v_user_id;
    END IF;

    -- 3b. The Vihar's live marker follows the responsible sevika -------------------------
    v_responsible := public.vihar_responsible_user(v_best_vihar);
    IF v_responsible IS NULL OR v_responsible = v_user_id THEN
        v_drive_live := TRUE;
    ELSE
        SELECT recorded_at, last_seen_at INTO v_resp_pos
        FROM public.vihar_member_positions
        WHERE vihar_id = v_best_vihar AND user_id = v_responsible;
        -- her phone silent for 2 minutes (or never sent): another sevika keeps the Vihar visible
        v_drive_live := v_resp_pos.last_seen_at IS NULL OR v_resp_pos.last_seen_at < NOW() - INTERVAL '2 minutes';
    END IF;

    IF v_drive_live THEN
        v_area_id := public.resolve_vihar_area_id(v_best_vihar);
        v_live_status := CASE
            WHEN COALESCE((v_last->>'hold_active')::boolean, FALSE) THEN 'ON_HOLD'
            WHEN COALESCE((v_last->>'deviation_level')::int, 0) >= 2 THEN 'WARNING'
            WHEN NULLIF(v_last->>'stationary_since', '') IS NOT NULL THEN 'WARNING'
            ELSE 'SAFE'
        END;

        IF v_area_id IS NOT NULL THEN
            INSERT INTO public.vihar_live_state (
                vihar_id, area_id, user_id, subvihar_id, status, lat, lng, speed, heading,
                accuracy, battery, is_charging, network, deviation_distance_m, deviation_level,
                stationary_since, hold_active, last_point_at, last_heartbeat_at, updated_at
            ) VALUES (
                v_best_vihar, v_area_id, v_user_id,
                NULLIF(v_best->>'subvihar_id', '')::uuid,
                v_live_status,
                (v_best->>'lat')::double precision,
                (v_best->>'lng')::double precision,
                COALESCE(NULLIF(v_best->>'speed', '')::numeric, 0),
                COALESCE(NULLIF(v_best->>'heading', '')::numeric, 0),
                (v_best->>'accuracy')::numeric,
                v_battery,
                COALESCE(NULLIF(v_last->>'is_charging', '')::boolean, FALSE),
                v_network,
                COALESCE(NULLIF(v_last->>'deviation_distance_m', '')::numeric, 0),
                COALESCE(NULLIF(v_last->>'deviation_level', '')::smallint, 0),
                NULLIF(v_last->>'stationary_since', '')::timestamptz,
                COALESCE((v_last->>'hold_active')::boolean, FALSE),
                v_best_time, NOW(), NOW()
            )
            ON CONFLICT (vihar_id) DO UPDATE SET
                -- position only moves forward in time, and a rough fix never replaces a recent good one
                user_id = CASE WHEN v_accept AND v_best_time >= COALESCE(public.vihar_live_state.last_point_at, '-infinity')
                               THEN EXCLUDED.user_id ELSE public.vihar_live_state.user_id END,
                lat = CASE WHEN v_accept AND v_best_time >= COALESCE(public.vihar_live_state.last_point_at, '-infinity')
                           THEN EXCLUDED.lat ELSE public.vihar_live_state.lat END,
                lng = CASE WHEN v_accept AND v_best_time >= COALESCE(public.vihar_live_state.last_point_at, '-infinity')
                           THEN EXCLUDED.lng ELSE public.vihar_live_state.lng END,
                accuracy = CASE WHEN v_accept AND v_best_time >= COALESCE(public.vihar_live_state.last_point_at, '-infinity')
                                THEN EXCLUDED.accuracy ELSE public.vihar_live_state.accuracy END,
                speed = CASE WHEN v_accept AND v_best_time >= COALESCE(public.vihar_live_state.last_point_at, '-infinity')
                             THEN EXCLUDED.speed ELSE public.vihar_live_state.speed END,
                heading = CASE WHEN v_accept AND v_best_time >= COALESCE(public.vihar_live_state.last_point_at, '-infinity')
                               THEN EXCLUDED.heading ELSE public.vihar_live_state.heading END,
                last_point_at = CASE WHEN v_accept AND v_best_time >= COALESCE(public.vihar_live_state.last_point_at, '-infinity')
                                     THEN EXCLUDED.last_point_at ELSE public.vihar_live_state.last_point_at END,
                subvihar_id = COALESCE(EXCLUDED.subvihar_id, public.vihar_live_state.subvihar_id),
                battery = COALESCE(EXCLUDED.battery, public.vihar_live_state.battery),
                is_charging = EXCLUDED.is_charging,
                network = COALESCE(EXCLUDED.network, public.vihar_live_state.network),
                deviation_distance_m = EXCLUDED.deviation_distance_m,
                deviation_level = EXCLUDED.deviation_level,
                stationary_since = EXCLUDED.stationary_since,
                hold_active = EXCLUDED.hold_active,
                status = CASE WHEN public.vihar_live_state.status = 'EMERGENCY' THEN 'EMERGENCY'
                              ELSE EXCLUDED.status END,
                last_heartbeat_at = NOW(),
                updated_at = NOW();
        END IF;
    END IF;

    -- 3c. Phone health for the Super Admin device screen ----------------------------------
    BEGIN
        INSERT INTO public.device_status (
            user_id, vihar_id, battery_percentage, is_charging, network_status,
            gps_enabled, gps_accuracy_meters, app_state, last_heartbeat, updated_at
        ) VALUES (
            v_user_id, v_best_vihar, v_battery,
            COALESCE(NULLIF(v_last->>'is_charging', '')::boolean, FALSE),
            CASE WHEN v_network IN ('ONLINE', 'OFFLINE', 'POOR_CONNECTIVITY') THEN v_network ELSE 'ONLINE' END,
            TRUE,
            LEAST((v_best->>'accuracy')::numeric, 9999.99),
            CASE WHEN v_last->>'app_state' IN ('FOREGROUND', 'BACKGROUND', 'TERMINATED') THEN v_last->>'app_state'
                 WHEN lower(COALESCE(v_last->>'app_state', '')) = 'background' THEN 'BACKGROUND'
                 ELSE 'FOREGROUND' END,
            NOW(), NOW()
        )
        ON CONFLICT (user_id) DO UPDATE SET
            vihar_id = EXCLUDED.vihar_id,
            battery_percentage = COALESCE(EXCLUDED.battery_percentage, public.device_status.battery_percentage),
            is_charging = EXCLUDED.is_charging,
            network_status = EXCLUDED.network_status,
            gps_enabled = TRUE,
            gps_accuracy_meters = COALESCE(EXCLUDED.gps_accuracy_meters, public.device_status.gps_accuracy_meters),
            app_state = EXCLUDED.app_state,
            last_heartbeat = NOW(),
            updated_at = NOW();
    EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'device_status not updated: %', SQLERRM; -- never lose GPS because of this
    END;

    RETURN jsonb_build_object('success', true, 'inserted_points', v_inserted_count,
                              'position_updated', v_accept, 'drives_vihar_marker', v_drive_live);
END;
$$;
REVOKE ALL ON FUNCTION public.ingest_locations_batch(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ingest_locations_batch(JSONB) TO authenticated;

-- 4. Every sevika of a Vihar with her own latest position --------------------------------
CREATE OR REPLACE FUNCTION public.admin_get_vihar_members(p_vihar_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_responsible UUID;
BEGIN
    IF NOT public.admin_can_view_vihar(p_vihar_id) THEN
        RAISE EXCEPTION 'Access Denied: Vihar is not in your operational jurisdiction.';
    END IF;
    v_responsible := public.vihar_responsible_user(p_vihar_id);

    RETURN (
        SELECT COALESCE(jsonb_agg(jsonb_build_object(
            'user_id', m.user_id,
            'full_name', p.full_name,
            'phone', p.phone,
            'avatar_url', p.avatar_url,
            'role', m.role,
            'is_responsible', m.user_id = v_responsible,
            'lat', mp.lat,
            'lng', mp.lng,
            'accuracy', mp.accuracy,
            'speed', mp.speed,
            'heading', mp.heading,
            'battery', mp.battery,
            'network', mp.network,
            'recorded_at', mp.recorded_at,
            'last_seen_at', mp.last_seen_at
        ) ORDER BY (m.user_id = v_responsible) DESC, p.full_name), '[]'::jsonb)
        FROM (
            SELECT vp.user_id, vp.role::TEXT AS role
            FROM public.vihar_participants vp
            WHERE vp.vihar_id = p_vihar_id AND vp.left_at IS NULL
            UNION
            SELECT v.user_id, 'LEAD_SEVAK'
            FROM public.vihars v
            WHERE v.id = p_vihar_id
              AND NOT EXISTS (SELECT 1 FROM public.vihar_participants vp2
                              WHERE vp2.vihar_id = v.id AND vp2.user_id = v.user_id)
        ) m
        JOIN public.profiles p ON p.id = m.user_id
        LEFT JOIN public.vihar_member_positions mp ON mp.vihar_id = p_vihar_id AND mp.user_id = m.user_id
    );
END;
$$;
REVOKE ALL ON FUNCTION public.admin_get_vihar_members(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_get_vihar_members(UUID) TO authenticated;

-- 5. GPS track without rough fixes, with the sevika of each point -----------------------------
DROP FUNCTION IF EXISTS public.admin_get_track(UUID, TIMESTAMPTZ, INT);
CREATE FUNCTION public.admin_get_track(
    p_vihar_id UUID,
    p_since_time TIMESTAMPTZ DEFAULT NULL,
    p_max_points INT DEFAULT 500
)
RETURNS TABLE (
    id UUID,
    user_id UUID,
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
    v_good_m NUMERIC := public.vihar_good_fix_m();
BEGIN
    IF NOT public.admin_can_view_vihar(p_vihar_id) THEN
        RAISE EXCEPTION 'Access Denied: Vihar is not in your operational jurisdiction.';
    END IF;

    SELECT COUNT(*) INTO v_total
    FROM public.vihar_locations vl
    WHERE vl.vihar_id = p_vihar_id
      AND (p_since_time IS NULL OR vl.recorded_at > p_since_time)
      AND (vl.accuracy_meters IS NULL OR vl.accuracy_meters <= v_good_m);
    IF p_max_points > 0 AND v_total > p_max_points THEN
        v_step := CEIL(v_total::FLOAT / p_max_points)::INT;
    END IF;

    RETURN QUERY
    WITH pts AS (
        SELECT vl.id, vl.user_id, vl.latitude, vl.longitude,
               vl.speed_kmh::DOUBLE PRECISION AS speed_kmh,
               vl.heading::DOUBLE PRECISION AS heading,
               vl.accuracy_meters::DOUBLE PRECISION AS accuracy_meters,
               vl.recorded_at,
               ROW_NUMBER() OVER (ORDER BY vl.recorded_at ASC) AS rn,
               COUNT(*) OVER () AS total
        FROM public.vihar_locations vl
        WHERE vl.vihar_id = p_vihar_id
          AND (p_since_time IS NULL OR vl.recorded_at > p_since_time)
          AND (vl.accuracy_meters IS NULL OR vl.accuracy_meters <= v_good_m)
    )
    SELECT pts.id, pts.user_id, pts.latitude, pts.longitude, pts.speed_kmh, pts.heading,
           pts.accuracy_meters, pts.recorded_at
    FROM pts
    WHERE (pts.rn % v_step) = 0 OR pts.rn = 1 OR pts.rn = pts.total
    ORDER BY pts.recorded_at ASC;
END;
$$;
REVOKE ALL ON FUNCTION public.admin_get_track(UUID, TIMESTAMPTZ, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_get_track(UUID, TIMESTAMPTZ, INT) TO authenticated;

-- 6. Fill positions for Vihars running right now (from their latest stored fix) --------------
INSERT INTO public.vihar_member_positions
    (vihar_id, user_id, lat, lng, accuracy, speed, heading, battery, network, recorded_at, last_seen_at)
SELECT DISTINCT ON (l.vihar_id, l.user_id)
       l.vihar_id, l.user_id, l.latitude, l.longitude, l.accuracy_meters, l.speed_kmh, l.heading,
       l.battery_percentage, l.network_status, l.recorded_at, l.synced_at
FROM public.vihar_locations l
JOIN public.vihars v ON v.id = l.vihar_id AND v.status::TEXT = 'ACTIVE'
ORDER BY l.vihar_id, l.user_id,
         (l.accuracy_meters IS NULL OR l.accuracy_meters <= public.vihar_good_fix_m()) DESC,
         l.recorded_at DESC
ON CONFLICT (vihar_id, user_id) DO NOTHING;

UPDATE public.vihar_live_state ls SET last_point_at = COALESCE(ls.last_point_at, ls.updated_at)
WHERE ls.last_point_at IS NULL;

NOTIFY pgrst, 'reload schema';

-- 7. CHECK — running Vihars and the latest position of each sevika -------------------------
SELECT COALESCE(v.title, v.id::TEXT) AS vihar,
       COALESCE(p.full_name, '?') AS sevika,
       CASE WHEN mp.user_id IS NULL THEN 'no GPS yet'
            ELSE '±' || COALESCE(round(mp.accuracy)::TEXT, '?') || ' m, '
                 || round(EXTRACT(EPOCH FROM (NOW() - mp.recorded_at)) / 60)::TEXT || ' min ago' END AS last_position
FROM public.vihars v
LEFT JOIN public.vihar_member_positions mp ON mp.vihar_id = v.id
LEFT JOIN public.profiles p ON p.id = mp.user_id
WHERE v.status::TEXT = 'ACTIVE'
UNION ALL
SELECT 'migration 20261005', 'installed', 'ok';
