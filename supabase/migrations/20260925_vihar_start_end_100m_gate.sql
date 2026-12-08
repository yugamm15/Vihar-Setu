-- ==============================================================================
-- JINAARYA VIHAR SETU — 100 m presence rule for starting and ending a Vihar
-- Migration: 20260925_vihar_start_end_100m_gate.sql
-- Run AFTER 20260924_start_vihar_rpc_fix.sql. Safe to run repeatedly.
--
--   * start_scheduled_vihar(): a scheduled (PLANNED) Vihar can start only within 100 m
--     of its starting point (same rule as start_vihar).
--   * end_vihar(): ending within 100 m of the destination is a normal completion.
--     Ending farther away (or without a usable GPS fix) needs a written reason, which is
--     stored on the Vihar and sent to the area Vihar Admin and the Super Admins.
--   * trg_vihars_presence_guard: a sevak cannot skip these checks by updating the
--     vihars table directly from the app.
-- ==============================================================================

-- 1. Columns recording how the Vihar ended ---------------------------------------
ALTER TABLE public.vihars
    ADD COLUMN IF NOT EXISTS end_lat DOUBLE PRECISION,
    ADD COLUMN IF NOT EXISTS end_lng DOUBLE PRECISION,
    ADD COLUMN IF NOT EXISTS end_distance_m NUMERIC(10,2),
    ADD COLUMN IF NOT EXISTS end_accuracy_m NUMERIC(8,2),
    ADD COLUMN IF NOT EXISTS end_reason TEXT,
    ADD COLUMN IF NOT EXISTS ended_outside_destination BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS ended_by UUID;

-- 2. Shared helper: read a numeric system setting with a default -----------------
CREATE OR REPLACE FUNCTION public.vihar_setting_numeric(p_key TEXT, p_default NUMERIC)
RETURNS NUMERIC
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v NUMERIC;
BEGIN
    BEGIN
        SELECT (value #>> '{}')::numeric INTO v FROM system_settings WHERE key = p_key;
    EXCEPTION WHEN OTHERS THEN v := NULL;
    END;
    RETURN COALESCE(v, p_default);
END;
$$;

-- 3. Start a scheduled Vihar ------------------------------------------------------
CREATE OR REPLACE FUNCTION public.start_scheduled_vihar(
    p_vihar_id UUID,
    p_device_lat DOUBLE PRECISION,
    p_device_lng DOUBLE PRECISION,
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
    v_vihar vihars%ROWTYPE;
    v_radius NUMERIC := public.vihar_setting_numeric('start_radius_m', 100);
    v_max_accuracy NUMERIC := public.vihar_setting_numeric('start_max_accuracy_m', 50);
    v_distance NUMERIC;
    v_sub_id UUID;
    v_now TIMESTAMPTZ := NOW();
BEGIN
    IF v_user_id IS NULL THEN
        RAISE EXCEPTION 'UNAUTHORIZED: Please log in again to start a Vihar.';
    END IF;

    SELECT * INTO v_vihar FROM vihars WHERE id = p_vihar_id FOR UPDATE;
    IF NOT FOUND OR v_vihar.user_id <> v_user_id THEN
        RAISE EXCEPTION 'NOT_FOUND: This Vihar was not found in your schedule.';
    END IF;
    IF v_vihar.status = 'ACTIVE' THEN
        RETURN jsonb_build_object('success', TRUE, 'vihar_id', v_vihar.id, 'status', 'ACTIVE', 'is_idempotent', TRUE);
    END IF;
    IF v_vihar.status <> 'PLANNED' THEN
        RAISE EXCEPTION 'INVALID_STATE: Only a scheduled Vihar can be started (this one is %).', v_vihar.status;
    END IF;
    IF EXISTS (SELECT 1 FROM vihars WHERE user_id = v_user_id AND status = 'ACTIVE' AND id <> p_vihar_id) THEN
        RAISE EXCEPTION 'ALREADY_ACTIVE_VIHAR: You already have a Vihar in progress. Complete it from the Vihar tab before starting a new one.';
    END IF;

    IF p_is_mock IS TRUE THEN
        RAISE EXCEPTION 'MOCK_LOCATION_BLOCKED: Fake GPS apps are not allowed. Turn them off and try again.';
    END IF;
    IF p_device_lat IS NULL OR p_device_lng IS NULL THEN
        RAISE EXCEPTION 'GPS_REQUIRED: Your current location is needed to start the Vihar.';
    END IF;
    IF p_fix_time IS NOT NULL AND p_fix_time < v_now - INTERVAL '2 minutes' THEN
        RAISE EXCEPTION 'STALE_GPS_FIX: Your location is too old. Wait for a fresh GPS signal and try again.';
    END IF;
    IF p_accuracy IS NOT NULL AND p_accuracy > v_max_accuracy THEN
        RAISE EXCEPTION 'POOR_GPS_ACCURACY: GPS accuracy is ±% m (needs ±% m or better). Move to an open area and try again.',
            ROUND(p_accuracy, 0), v_max_accuracy;
    END IF;
    IF v_vihar.source_lat IS NULL OR v_vihar.source_lng IS NULL THEN
        RAISE EXCEPTION 'INVALID_ROUTE: This Vihar has no starting point location.';
    END IF;

    v_distance := calculate_haversine_distance_m(p_device_lat, p_device_lng, v_vihar.source_lat, v_vihar.source_lng);
    IF v_distance > v_radius THEN
        RAISE EXCEPTION 'NOT_AT_START: You are % m from the starting point. You can start the Vihar only within % m of it.',
            ROUND(v_distance, 0), v_radius;
    END IF;

    PERFORM set_config('vihar.gate_ok', '1', TRUE);

    UPDATE vihars SET
        status = 'ACTIVE',
        started_at = v_now,
        gate_distance_m = v_distance,
        gate_accuracy_m = p_accuracy,
        gate_passed_at = v_now,
        updated_at = v_now
    WHERE id = p_vihar_id;

    UPDATE vihar_subsessions SET status = 'ACTIVE', started_at = v_now, updated_at = v_now
    WHERE vihar_id = p_vihar_id AND status = 'PLANNED' AND sub_vihar_number = 1
    RETURNING id INTO v_sub_id;

    BEGIN
        INSERT INTO vihar_live_state (
            vihar_id, area_id, user_id, subvihar_id, status, lat, lng, accuracy,
            network, distance_remaining_m, last_heartbeat_at, updated_at
        ) VALUES (
            p_vihar_id, public.resolve_vihar_area_id(p_vihar_id), v_user_id, v_sub_id, 'SAFE',
            p_device_lat, p_device_lng, COALESCE(p_accuracy, 5), 'ONLINE',
            COALESCE(v_vihar.total_distance_km, 0) * 1000, v_now, v_now
        )
        ON CONFLICT (vihar_id) DO UPDATE SET
            status = 'SAFE', subvihar_id = EXCLUDED.subvihar_id, lat = EXCLUDED.lat, lng = EXCLUDED.lng,
            last_heartbeat_at = v_now, updated_at = v_now;
    EXCEPTION WHEN OTHERS THEN
        NULL; -- live radar row is best-effort; telemetry creates it on the first location batch
    END;

    RETURN jsonb_build_object(
        'success', TRUE, 'vihar_id', p_vihar_id, 'subvihar_id', v_sub_id,
        'status', 'ACTIVE', 'started_at', v_now, 'gate_distance_m', ROUND(v_distance, 1)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.start_scheduled_vihar(UUID, DOUBLE PRECISION, DOUBLE PRECISION, NUMERIC, TIMESTAMPTZ, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.start_scheduled_vihar(UUID, DOUBLE PRECISION, DOUBLE PRECISION, NUMERIC, TIMESTAMPTZ, BOOLEAN) TO authenticated;

-- 4. End a Vihar ----------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.end_vihar(
    p_vihar_id UUID,
    p_device_lat DOUBLE PRECISION DEFAULT NULL,
    p_device_lng DOUBLE PRECISION DEFAULT NULL,
    p_accuracy NUMERIC DEFAULT NULL,
    p_fix_time TIMESTAMPTZ DEFAULT NULL,
    p_is_mock BOOLEAN DEFAULT FALSE,
    p_reason TEXT DEFAULT NULL,
    p_total_distance_km NUMERIC DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_user_id UUID := auth.uid();
    v_vihar vihars%ROWTYPE;
    v_radius NUMERIC := public.vihar_setting_numeric('end_radius_m', 100);
    v_max_accuracy NUMERIC := public.vihar_setting_numeric('start_max_accuracy_m', 50);
    v_distance NUMERIC := NULL;
    v_fix_usable BOOLEAN;
    v_outside BOOLEAN;
    v_reason TEXT := NULLIF(BTRIM(COALESCE(p_reason, '')), '');
    v_sevak_name TEXT;
    v_now TIMESTAMPTZ := NOW();
BEGIN
    IF v_user_id IS NULL THEN
        RAISE EXCEPTION 'UNAUTHORIZED: Please log in again to end the Vihar.';
    END IF;

    SELECT * INTO v_vihar FROM vihars WHERE id = p_vihar_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'NOT_FOUND: Vihar not found.';
    END IF;
    IF v_vihar.user_id <> v_user_id AND NOT public.is_vihar_member(p_vihar_id) THEN
        RAISE EXCEPTION 'FORBIDDEN: Only the sevaks of this Vihar can end it.';
    END IF;
    IF v_vihar.status = 'COMPLETED' THEN
        RETURN jsonb_build_object('success', TRUE, 'vihar_id', p_vihar_id, 'status', 'COMPLETED', 'is_idempotent', TRUE);
    END IF;
    IF v_vihar.status <> 'ACTIVE' THEN
        RAISE EXCEPTION 'INVALID_STATE: This Vihar is % and cannot be ended.', v_vihar.status;
    END IF;

    -- Is the reading good enough to prove the sevak is at the destination?
    v_fix_usable := p_device_lat IS NOT NULL AND p_device_lng IS NOT NULL
        AND COALESCE(p_is_mock, FALSE) = FALSE
        AND (p_accuracy IS NULL OR p_accuracy <= v_max_accuracy)
        AND (p_fix_time IS NULL OR p_fix_time >= v_now - INTERVAL '2 minutes');

    IF p_device_lat IS NOT NULL AND p_device_lng IS NOT NULL AND v_vihar.dest_lat IS NOT NULL THEN
        v_distance := calculate_haversine_distance_m(p_device_lat, p_device_lng, v_vihar.dest_lat, v_vihar.dest_lng);
    END IF;

    v_outside := NOT v_fix_usable OR v_distance IS NULL OR v_distance > v_radius;

    IF v_outside AND (v_reason IS NULL OR char_length(v_reason) < 5) THEN
        RAISE EXCEPTION 'REASON_REQUIRED: You are % from the destination. Write the reason for ending the Vihar here (at least 5 letters).',
            CASE WHEN v_distance IS NULL THEN 'not confirmed to be within ' || v_radius || ' m'
                 ELSE ROUND(v_distance, 0) || ' m away' END;
    END IF;

    PERFORM set_config('vihar.gate_ok', '1', TRUE);

    UPDATE vihar_holds SET status = 'COMPLETED', hold_end = v_now
    WHERE vihar_id = p_vihar_id AND status = 'ACTIVE';

    UPDATE vihar_subsessions SET status = 'COMPLETED', completed_at = v_now, updated_at = v_now
    WHERE vihar_id = p_vihar_id AND status = 'ACTIVE';

    UPDATE vihars SET
        status = 'COMPLETED',
        completed_at = v_now,
        safety_status = 'SAFE',
        total_distance_km = COALESCE(p_total_distance_km, total_distance_km),
        end_lat = p_device_lat,
        end_lng = p_device_lng,
        end_distance_m = v_distance,
        end_accuracy_m = p_accuracy,
        end_reason = CASE WHEN v_outside THEN v_reason ELSE NULL END,
        ended_outside_destination = v_outside,
        ended_by = v_user_id,
        updated_at = v_now
    WHERE id = p_vihar_id;

    -- Tell the area Vihar Admin + Super Admins when a Vihar ends away from the destination.
    IF v_outside THEN
        SELECT COALESCE(NULLIF(full_name, ''), 'Sevak') INTO v_sevak_name FROM profiles WHERE id = v_user_id;
        BEGIN
            PERFORM public.notify_vihar_admins(
                p_vihar_id,
                'Vihar ended away from destination',
                COALESCE(v_sevak_name, 'Sevak') || ' ended the Vihar '
                    || COALESCE(v_vihar.source_name, 'origin') || ' → ' || COALESCE(v_vihar.dest_name, 'destination')
                    || CASE WHEN v_distance IS NULL THEN ' without a confirmed location'
                            ELSE ' ' || ROUND(v_distance, 0) || ' m from the destination' END
                    || '. Reason: ' || v_reason,
                'SYSTEM', 'WARNING', TRUE,
                've:' || p_vihar_id::TEXT,
                jsonb_build_object(
                    'event', 'VIHAR_ENDED_OUTSIDE_DESTINATION',
                    'distance_m', v_distance, 'reason', v_reason,
                    'latitude', p_device_lat, 'longitude', p_device_lng
                )
            );
        EXCEPTION WHEN OTHERS THEN
            NULL; -- never block ending the Vihar because a notification failed
        END;
    END IF;

    RETURN jsonb_build_object(
        'success', TRUE,
        'vihar_id', p_vihar_id,
        'status', 'COMPLETED',
        'completed_at', v_now,
        'end_distance_m', ROUND(v_distance, 1),
        'ended_outside_destination', v_outside
    );
END;
$$;

REVOKE ALL ON FUNCTION public.end_vihar(UUID, DOUBLE PRECISION, DOUBLE PRECISION, NUMERIC, TIMESTAMPTZ, BOOLEAN, TEXT, NUMERIC) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.end_vihar(UUID, DOUBLE PRECISION, DOUBLE PRECISION, NUMERIC, TIMESTAMPTZ, BOOLEAN, TEXT, NUMERIC) TO authenticated;

-- 5. Guard: the sevak's own app must go through the functions above -------------
-- Admin screens and the database's own jobs (auth.uid() is not the sevak) are not affected.
CREATE OR REPLACE FUNCTION public.vihars_presence_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_ok BOOLEAN := COALESCE(current_setting('vihar.gate_ok', TRUE), '') = '1';
BEGIN
    IF v_ok OR v_uid IS NULL OR v_uid <> NEW.user_id THEN
        RETURN NEW;
    END IF;

    IF TG_OP = 'INSERT' AND NEW.status = 'ACTIVE' THEN
        RAISE EXCEPTION 'START_CHECK_REQUIRED: Start the Vihar from the app so your location can be checked (within 100 m of the starting point).';
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.status = 'PLANNED' AND NEW.status = 'ACTIVE' THEN
        RAISE EXCEPTION 'START_CHECK_REQUIRED: Start the Vihar from the app so your location can be checked (within 100 m of the starting point).';
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.status = 'ACTIVE' AND NEW.status = 'COMPLETED' THEN
        RAISE EXCEPTION 'END_CHECK_REQUIRED: End the Vihar from the app so your location can be checked (within 100 m of the destination, or give a reason).';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_vihars_presence_guard ON public.vihars;
CREATE TRIGGER trg_vihars_presence_guard
    BEFORE INSERT OR UPDATE OF status ON public.vihars
    FOR EACH ROW EXECUTE FUNCTION public.vihars_presence_guard();

NOTIFY pgrst, 'reload schema';
