-- ==============================================================================
-- JINAARYA VIHAR SETU — Fix "Could not find the function public.start_vihar(...)"
-- Migration: 20260924_start_vihar_rpc_fix.sql
--
-- The live database never received 20260920_start_vihar_gate_and_telemetry.sql, so
-- start_vihar, calculate_haversine_distance_m, the vihars.client_uuid / gate_* columns
-- and the vihar_routes table do not exist. DO NOT run 20260920 now: it would replace the
-- newer ingest_locations_batch / record_route_event from 20260922 / 20260923 with old,
-- broken versions. This file adds only what start_vihar needs. Safe to run repeatedly.
-- ==============================================================================

-- 1. Distance helper -----------------------------------------------------------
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

-- 2. Columns used for idempotency + start-gate audit ---------------------------
ALTER TABLE public.vihars
    ADD COLUMN IF NOT EXISTS client_uuid UUID,
    ADD COLUMN IF NOT EXISTS gate_distance_m NUMERIC(10,2),
    ADD COLUMN IF NOT EXISTS gate_accuracy_m NUMERIC(8,2),
    ADD COLUMN IF NOT EXISTS gate_passed_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS idx_vihars_client_uuid
    ON public.vihars(client_uuid)
    WHERE client_uuid IS NOT NULL;

-- 3. Planned route versions per vihar -----------------------------------------
CREATE TABLE IF NOT EXISTS public.vihar_routes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    vihar_id UUID NOT NULL REFERENCES public.vihars(id) ON DELETE CASCADE,
    sub_vihar_id UUID REFERENCES public.vihar_subsessions(id) ON DELETE SET NULL,
    route_name TEXT,
    origin_name TEXT,
    origin_lat DOUBLE PRECISION,
    origin_lng DOUBLE PRECISION,
    dest_name TEXT,
    dest_lat DOUBLE PRECISION,
    dest_lng DOUBLE PRECISION,
    polyline_points TEXT,
    total_distance_km NUMERIC(10,2) DEFAULT 0,
    estimated_duration_mins INT DEFAULT 0,
    is_active_route BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_vihar_routes_vihar ON public.vihar_routes(vihar_id);

ALTER TABLE public.vihar_routes ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Vihar owner reads routes" ON public.vihar_routes;
CREATE POLICY "Vihar owner reads routes" ON public.vihar_routes
FOR SELECT TO authenticated
USING (
    EXISTS (SELECT 1 FROM public.vihars v WHERE v.id = vihar_routes.vihar_id AND v.user_id = auth.uid())
    OR EXISTS (SELECT 1 FROM public.vihar_participants p WHERE p.vihar_id = vihar_routes.vihar_id AND p.user_id = auth.uid())
);

-- 4. start_vihar ---------------------------------------------------------------
DROP FUNCTION IF EXISTS public.start_vihar(
    UUID, TEXT, DOUBLE PRECISION, DOUBLE PRECISION, TEXT, DOUBLE PRECISION, DOUBLE PRECISION,
    TIMESTAMPTZ, TEXT, TEXT, NUMERIC, INT, UUID[], DOUBLE PRECISION, DOUBLE PRECISION,
    NUMERIC, TIMESTAMPTZ, BOOLEAN
);

CREATE OR REPLACE FUNCTION public.start_vihar(
    p_client_uuid UUID,
    p_source_name TEXT,
    p_source_lat DOUBLE PRECISION,
    p_source_lng DOUBLE PRECISION,
    p_dest_name TEXT,
    p_dest_lat DOUBLE PRECISION,
    p_dest_lng DOUBLE PRECISION,
    p_expected_arrival TIMESTAMPTZ DEFAULT NULL,
    p_notes TEXT DEFAULT '',
    p_route_geometry TEXT DEFAULT NULL,
    p_total_distance_km NUMERIC DEFAULT 0,
    p_estimated_duration_mins INT DEFAULT 60,
    p_participant_ids UUID[] DEFAULT ARRAY[]::UUID[],
    p_device_lat DOUBLE PRECISION DEFAULT NULL,
    p_device_lng DOUBLE PRECISION DEFAULT NULL,
    p_accuracy NUMERIC DEFAULT NULL,
    p_fix_time TIMESTAMPTZ DEFAULT NULL,
    p_is_mock BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_user_id UUID := auth.uid();
    v_existing_id UUID;
    v_existing_sub UUID;
    v_active_id UUID;
    v_radius NUMERIC := 100;
    v_max_accuracy NUMERIC := 50;
    v_raw_distance NUMERIC := 0;
    v_effective_distance NUMERIC := 0;
    v_area_id UUID;
    v_vihar_id UUID;
    v_sub_id UUID;
    v_route_id UUID;
    v_now TIMESTAMPTZ := NOW();
BEGIN
    IF v_user_id IS NULL THEN
        RAISE EXCEPTION 'UNAUTHORIZED: Please log in again to start a Vihar.';
    END IF;

    IF p_source_lat IS NULL OR p_source_lng IS NULL OR p_dest_lat IS NULL OR p_dest_lng IS NULL THEN
        RAISE EXCEPTION 'INVALID_ROUTE: Starting point and destination are required.';
    END IF;

    -- Idempotent retry (same tap sent twice / network retry)
    IF p_client_uuid IS NOT NULL THEN
        SELECT id INTO v_existing_id FROM vihars WHERE client_uuid = p_client_uuid LIMIT 1;
        IF v_existing_id IS NOT NULL THEN
            SELECT id INTO v_existing_sub
            FROM vihar_subsessions WHERE vihar_id = v_existing_id
            ORDER BY sub_vihar_number DESC LIMIT 1;
            RETURN jsonb_build_object(
                'success', TRUE, 'vihar_id', v_existing_id, 'subvihar_id', v_existing_sub,
                'status', 'ACTIVE', 'is_idempotent', TRUE
            );
        END IF;
    END IF;

    SELECT id INTO v_active_id
    FROM vihars WHERE user_id = v_user_id AND status = 'ACTIVE'
    ORDER BY created_at DESC LIMIT 1;
    IF v_active_id IS NOT NULL THEN
        RAISE EXCEPTION 'ALREADY_ACTIVE_VIHAR: You already have a Vihar in progress. Complete it from the Vihar tab before starting a new one.';
    END IF;

    -- Thresholds from system_settings (optional)
    BEGIN
        SELECT (value #>> '{}')::numeric INTO v_radius FROM system_settings WHERE key = 'start_radius_m';
    EXCEPTION WHEN OTHERS THEN v_radius := NULL;
    END;
    v_radius := COALESCE(v_radius, 100);
    BEGIN
        SELECT (value #>> '{}')::numeric INTO v_max_accuracy FROM system_settings WHERE key = 'start_max_accuracy_m';
    EXCEPTION WHEN OTHERS THEN v_max_accuracy := NULL;
    END;
    v_max_accuracy := COALESCE(v_max_accuracy, 50);

    -- Start gate
    IF p_is_mock IS TRUE THEN
        RAISE EXCEPTION 'MOCK_LOCATION_BLOCKED: Mock GPS locations are not allowed. Turn off fake GPS apps.';
    END IF;
    -- 2 minutes tolerance: phone clocks are often a little off from the server clock.
    IF p_fix_time IS NOT NULL AND p_fix_time < v_now - INTERVAL '2 minutes' THEN
        RAISE EXCEPTION 'STALE_GPS_FIX: Location is too old. Please wait for a fresh GPS signal and try again.';
    END IF;
    IF p_accuracy IS NOT NULL AND p_accuracy > v_max_accuracy THEN
        RAISE EXCEPTION 'POOR_GPS_ACCURACY: GPS accuracy is % m (needs % m or better). Move to an open area and retry.',
            ROUND(p_accuracy, 0), v_max_accuracy;
    END IF;
    IF p_device_lat IS NULL OR p_device_lng IS NULL THEN
        RAISE EXCEPTION 'GPS_REQUIRED: Current location is required to start the Vihar.';
    END IF;

    v_raw_distance := calculate_haversine_distance_m(p_device_lat, p_device_lng, p_source_lat, p_source_lng);
    -- Strict: the phone itself must be within the radius (GPS accuracy is checked separately above).
    v_effective_distance := v_raw_distance;
    IF v_effective_distance > v_radius THEN
        RAISE EXCEPTION 'NOT_AT_START: You are % m from the starting point (must be within % m).',
            ROUND(v_raw_distance, 0), v_radius;
    END IF;

    -- Area (for routing alerts to the right Vihar Admin)
    SELECT id INTO v_area_id FROM areas
    WHERE is_active = TRUE AND COALESCE(p_source_name, '') <> ''
      AND (name ILIKE '%' || p_source_name || '%' OR p_source_name ILIKE '%' || name || '%')
    LIMIT 1;
    IF v_area_id IS NULL THEN
        BEGIN
            SELECT a.id INTO v_area_id
            FROM profiles p JOIN areas a ON a.is_active = TRUE AND a.name ILIKE '%' || p.area::text || '%'
            WHERE p.id = v_user_id AND COALESCE(p.area::text, '') <> ''
            LIMIT 1;
        EXCEPTION WHEN OTHERS THEN v_area_id := NULL;
        END;
    END IF;
    IF v_area_id IS NULL THEN
        SELECT id INTO v_area_id FROM areas WHERE is_active = TRUE ORDER BY created_at ASC LIMIT 1;
    END IF;

    -- Tells trg_vihars_presence_guard (20260925) that the 100 m start check passed.
    PERFORM set_config('vihar.gate_ok', '1', TRUE);

    -- Vihar
    INSERT INTO vihars (
        client_uuid, user_id, title, source_name, source_lat, source_lng,
        dest_name, dest_lat, dest_lng, planned_route_polyline, total_distance_km,
        estimated_duration_mins, status, safety_status, started_at, notes,
        gate_distance_m, gate_accuracy_m, gate_passed_at, created_at, updated_at
    ) VALUES (
        p_client_uuid, v_user_id, 'Vihar to ' || COALESCE(p_dest_name, 'Destination'),
        p_source_name, p_source_lat, p_source_lng,
        p_dest_name, p_dest_lat, p_dest_lng, NULLIF(p_route_geometry, ''), COALESCE(p_total_distance_km, 0),
        COALESCE(p_estimated_duration_mins, 60), 'ACTIVE', 'SAFE', v_now, p_notes,
        v_raw_distance, p_accuracy, v_now, v_now, v_now
    ) RETURNING id INTO v_vihar_id;

    -- Sub-vihar #1
    INSERT INTO vihar_subsessions (
        vihar_id, sub_vihar_number, title, source_name, source_lat, source_lng,
        dest_name, dest_lat, dest_lng, total_distance_km, status, started_at, notes,
        created_at, updated_at
    ) VALUES (
        v_vihar_id, 1, 'Sub-Vihar 1: ' || COALESCE(p_source_name, '') || ' → ' || COALESCE(p_dest_name, ''),
        p_source_name, p_source_lat, p_source_lng, p_dest_name, p_dest_lat, p_dest_lng,
        COALESCE(p_total_distance_km, 0), 'ACTIVE', v_now, p_notes, v_now, v_now
    ) RETURNING id INTO v_sub_id;

    -- Route v1 (history only; never blocks the start)
    BEGIN
        INSERT INTO vihar_routes (
            vihar_id, sub_vihar_id, route_name, origin_name, origin_lat, origin_lng,
            dest_name, dest_lat, dest_lng, polyline_points, total_distance_km,
            estimated_duration_mins, is_active_route
        ) VALUES (
            v_vihar_id, v_sub_id, 'Route v1', p_source_name, p_source_lat, p_source_lng,
            p_dest_name, p_dest_lat, p_dest_lng, NULLIF(p_route_geometry, ''), COALESCE(p_total_distance_km, 0),
            COALESCE(p_estimated_duration_mins, 60), TRUE
        ) RETURNING id INTO v_route_id;
    EXCEPTION WHEN OTHERS THEN
        v_route_id := NULL;
    END;

    -- Participants
    INSERT INTO vihar_participants (vihar_id, sub_vihar_id, user_id, role, is_current_responsible, joined_at, created_at)
    VALUES (v_vihar_id, v_sub_id, v_user_id, 'LEAD_SEVAK', TRUE, v_now, v_now);

    IF p_participant_ids IS NOT NULL AND array_length(p_participant_ids, 1) > 0 THEN
        INSERT INTO vihar_participants (vihar_id, sub_vihar_id, user_id, role, is_current_responsible, joined_at, created_at)
        SELECT DISTINCT v_vihar_id, v_sub_id, pid, 'ACCOMPANYING', FALSE, v_now, v_now
        FROM unnest(p_participant_ids) AS pid
        WHERE pid IS NOT NULL AND pid <> v_user_id;
    END IF;

    -- Live radar row (admins see the vihar immediately)
    INSERT INTO vihar_live_state (
        vihar_id, area_id, user_id, subvihar_id, status, lat, lng, speed, heading,
        accuracy, battery, network, route_progress_m, distance_remaining_m, eta_at,
        deviation_distance_m, hold_active, last_heartbeat_at, updated_at
    ) VALUES (
        v_vihar_id, v_area_id, v_user_id, v_sub_id, 'SAFE', p_device_lat, p_device_lng, 0, 0,
        COALESCE(p_accuracy, 5), 100, 'ONLINE', 0, COALESCE(p_total_distance_km, 0) * 1000,
        p_expected_arrival, 0, FALSE, v_now, v_now
    )
    ON CONFLICT (vihar_id) DO UPDATE SET
        area_id = EXCLUDED.area_id,
        user_id = EXCLUDED.user_id,
        subvihar_id = EXCLUDED.subvihar_id,
        status = 'SAFE',
        lat = EXCLUDED.lat,
        lng = EXCLUDED.lng,
        last_heartbeat_at = v_now,
        updated_at = v_now;

    RETURN jsonb_build_object(
        'success', TRUE,
        'vihar_id', v_vihar_id,
        'subvihar_id', v_sub_id,
        'route_id', v_route_id,
        'area_id', v_area_id,
        'status', 'ACTIVE',
        'started_at', v_now,
        'gate_distance_m', v_raw_distance,
        'effective_distance_m', v_effective_distance
    );
END;
$$;

REVOKE ALL ON FUNCTION public.start_vihar(
    UUID, TEXT, DOUBLE PRECISION, DOUBLE PRECISION, TEXT, DOUBLE PRECISION, DOUBLE PRECISION,
    TIMESTAMPTZ, TEXT, TEXT, NUMERIC, INT, UUID[], DOUBLE PRECISION, DOUBLE PRECISION,
    NUMERIC, TIMESTAMPTZ, BOOLEAN
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.start_vihar(
    UUID, TEXT, DOUBLE PRECISION, DOUBLE PRECISION, TEXT, DOUBLE PRECISION, DOUBLE PRECISION,
    TIMESTAMPTZ, TEXT, TEXT, NUMERIC, INT, UUID[], DOUBLE PRECISION, DOUBLE PRECISION,
    NUMERIC, TIMESTAMPTZ, BOOLEAN
) TO authenticated;
GRANT EXECUTE ON FUNCTION public.calculate_haversine_distance_m(DOUBLE PRECISION, DOUBLE PRECISION, DOUBLE PRECISION, DOUBLE PRECISION) TO authenticated;

-- Make the API see the new function immediately (fixes "not found in the schema cache").
NOTIFY pgrst, 'reload schema';
