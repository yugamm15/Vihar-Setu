-- Migration: 20260922_sync_device_status_and_battery.sql
-- Synchronizes live device GPS, battery and telemetry into vihar_live_state and device_status.
--
-- Fixes vs. the previous draft of this file:
--   * The device_status INSERT was truncated (syntax error), so the migration could not apply.
--   * vihar_live_state was only UPDATEd. Vihars started from the schedule list never had a
--     live_state row, so admins never saw them. It is now UPSERTed (area derived server-side).
--   * Points are authorised for the vihar owner as well as vihar_participants.
--   * ON CONFLICT (client_uuid) now names the partial-index predicate; without it Postgres
--     rejects every batch ("no unique constraint matching ON CONFLICT").
--   * Safe to run more than once.

-- ---------------------------------------------------------------------------
-- 0. Extra live-state columns used by the deviation / halt engine
-- ---------------------------------------------------------------------------
ALTER TABLE public.vihar_live_state ADD COLUMN IF NOT EXISTS deviation_level SMALLINT DEFAULT 0;
ALTER TABLE public.vihar_live_state ADD COLUMN IF NOT EXISTS stationary_since TIMESTAMPTZ;
ALTER TABLE public.vihar_live_state ADD COLUMN IF NOT EXISTS is_charging BOOLEAN DEFAULT FALSE;
ALTER TABLE public.vihar_live_state ADD COLUMN IF NOT EXISTS last_alert_type TEXT;
ALTER TABLE public.vihar_live_state ADD COLUMN IF NOT EXISTS last_alert_at TIMESTAMPTZ;

-- ---------------------------------------------------------------------------
-- 1. Resolve the operational area of a vihar (used for admin routing)
-- ---------------------------------------------------------------------------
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

-- ---------------------------------------------------------------------------
-- 2. Batch GPS ingestion
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.ingest_locations_batch(
    p_batch JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_user_id UUID;
    v_item JSONB;
    v_vihar_id UUID;
    v_client_uuid UUID;
    v_inserted_count INT := 0;
    v_latest_point JSONB := NULL;
    v_latest_vihar UUID := NULL;
    v_area_id UUID;
    v_live_status TEXT;
BEGIN
    v_user_id := auth.uid();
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
        EXCEPTION WHEN OTHERS THEN
            CONTINUE; -- malformed vihar id: drop the point instead of failing the batch
        END;

        IF v_vihar_id IS NULL
           OR (v_item->>'lat') IS NULL
           OR (v_item->>'lng') IS NULL THEN
            CONTINUE;
        END IF;

        -- Only the vihar owner or a participant may write points
        IF NOT EXISTS (
            SELECT 1 FROM public.vihars v
            WHERE v.id = v_vihar_id
              AND v.status = 'ACTIVE'
              AND (
                  v.user_id = v_user_id
                  OR EXISTS (
                      SELECT 1 FROM public.vihar_participants vp
                      WHERE vp.vihar_id = v.id AND vp.user_id = v_user_id
                  )
              )
        ) THEN
            CONTINUE;
        END IF;

        BEGIN
            v_client_uuid := (v_item->>'client_uuid')::uuid;
        EXCEPTION WHEN OTHERS THEN
            v_client_uuid := gen_random_uuid();
        END;

        INSERT INTO public.vihar_locations (
            client_uuid, vihar_id, user_id, latitude, longitude, speed_kmh, heading,
            accuracy_meters, altitude, battery_percentage, network_status, recorded_at, synced_at
        ) VALUES (
            COALESCE(v_client_uuid, gen_random_uuid()),
            v_vihar_id,
            v_user_id,
            (v_item->>'lat')::double precision,
            (v_item->>'lng')::double precision,
            COALESCE((v_item->>'speed')::numeric, 0.0),
            COALESCE((v_item->>'heading')::numeric, 0.0),
            COALESCE((v_item->>'accuracy')::numeric, 5.0),
            (v_item->>'altitude')::numeric,
            COALESCE((v_item->>'battery')::int, 100),
            COALESCE(v_item->>'network', 'ONLINE'),
            COALESCE((v_item->>'recorded_at')::timestamptz, NOW()),
            NOW()
        )
        -- idx_vihar_locations_client_uuid is a PARTIAL unique index, so the predicate is required
        ON CONFLICT (client_uuid) WHERE client_uuid IS NOT NULL DO NOTHING;

        v_inserted_count := v_inserted_count + 1;

        -- keep the most recent point (by recorded_at) for live state
        IF v_latest_point IS NULL
           OR COALESCE((v_item->>'recorded_at')::timestamptz, NOW())
              >= COALESCE((v_latest_point->>'recorded_at')::timestamptz, NOW() - INTERVAL '100 years') THEN
            v_latest_point := v_item;
            v_latest_vihar := v_vihar_id;
        END IF;
    END LOOP;

    IF v_latest_point IS NOT NULL THEN
        v_area_id := public.resolve_vihar_area_id(v_latest_vihar);

        -- Status derived from what the device reports (never downgrade an EMERGENCY)
        v_live_status := CASE
            WHEN COALESCE((v_latest_point->>'hold_active')::boolean, FALSE) THEN 'ON_HOLD'
            WHEN COALESCE((v_latest_point->>'deviation_level')::int, 0) >= 2 THEN 'WARNING'
            WHEN (v_latest_point->>'stationary_since') IS NOT NULL THEN 'WARNING'
            ELSE 'SAFE'
        END;

        IF v_area_id IS NOT NULL THEN
            INSERT INTO public.vihar_live_state (
                vihar_id, area_id, user_id, subvihar_id, status, lat, lng, speed, heading,
                accuracy, battery, is_charging, network, route_progress_m, distance_remaining_m,
                eta_at, deviation_distance_m, deviation_level, stationary_since, hold_active,
                last_heartbeat_at, updated_at
            ) VALUES (
                v_latest_vihar,
                v_area_id,
                v_user_id,
                NULLIF(v_latest_point->>'subvihar_id', '')::uuid,
                v_live_status,
                (v_latest_point->>'lat')::double precision,
                (v_latest_point->>'lng')::double precision,
                COALESCE((v_latest_point->>'speed')::numeric, 0),
                COALESCE((v_latest_point->>'heading')::numeric, 0),
                COALESCE((v_latest_point->>'accuracy')::numeric, 5),
                COALESCE((v_latest_point->>'battery')::int, 100),
                COALESCE((v_latest_point->>'is_charging')::boolean, FALSE),
                COALESCE(v_latest_point->>'network', 'ONLINE'),
                COALESCE((v_latest_point->>'route_progress_m')::numeric, 0),
                COALESCE((v_latest_point->>'distance_remaining_m')::numeric, 0),
                (v_latest_point->>'eta_at')::timestamptz,
                COALESCE((v_latest_point->>'deviation_distance_m')::numeric, 0),
                COALESCE((v_latest_point->>'deviation_level')::smallint, 0),
                (v_latest_point->>'stationary_since')::timestamptz,
                COALESCE((v_latest_point->>'hold_active')::boolean, FALSE),
                NOW(),
                NOW()
            )
            ON CONFLICT (vihar_id) DO UPDATE SET
                user_id = EXCLUDED.user_id,
                subvihar_id = COALESCE(EXCLUDED.subvihar_id, public.vihar_live_state.subvihar_id),
                lat = EXCLUDED.lat,
                lng = EXCLUDED.lng,
                speed = EXCLUDED.speed,
                heading = EXCLUDED.heading,
                accuracy = EXCLUDED.accuracy,
                battery = EXCLUDED.battery,
                is_charging = EXCLUDED.is_charging,
                network = EXCLUDED.network,
                route_progress_m = CASE WHEN (v_latest_point ? 'route_progress_m')
                                        THEN EXCLUDED.route_progress_m
                                        ELSE public.vihar_live_state.route_progress_m END,
                distance_remaining_m = CASE WHEN (v_latest_point ? 'distance_remaining_m')
                                            THEN EXCLUDED.distance_remaining_m
                                            ELSE public.vihar_live_state.distance_remaining_m END,
                eta_at = COALESCE(EXCLUDED.eta_at, public.vihar_live_state.eta_at),
                deviation_distance_m = EXCLUDED.deviation_distance_m,
                deviation_level = EXCLUDED.deviation_level,
                stationary_since = EXCLUDED.stationary_since,
                hold_active = EXCLUDED.hold_active,
                status = CASE
                    WHEN public.vihar_live_state.status = 'EMERGENCY' THEN 'EMERGENCY'
                    ELSE EXCLUDED.status
                END,
                last_heartbeat_at = NOW(),
                updated_at = NOW();
        END IF;

        -- Device health for Super Admin device monitoring
        INSERT INTO public.device_status (
            user_id, vihar_id, battery_percentage, is_charging, network_status,
            gps_enabled, gps_accuracy_meters, app_state, last_heartbeat, updated_at
        ) VALUES (
            v_user_id,
            v_latest_vihar,
            COALESCE((v_latest_point->>'battery')::int, 100),
            COALESCE((v_latest_point->>'is_charging')::boolean, FALSE),
            CASE WHEN v_latest_point->>'network' IN ('ONLINE', 'OFFLINE', 'POOR_CONNECTIVITY')
                 THEN v_latest_point->>'network' ELSE 'ONLINE' END,
            TRUE,
            LEAST(COALESCE((v_latest_point->>'accuracy')::numeric, 5.0), 9999.99),
            CASE WHEN v_latest_point->>'app_state' IN ('FOREGROUND', 'BACKGROUND', 'TERMINATED')
                 THEN v_latest_point->>'app_state' ELSE 'FOREGROUND' END,
            NOW(),
            NOW()
        )
        ON CONFLICT (user_id) DO UPDATE SET
            vihar_id = EXCLUDED.vihar_id,
            battery_percentage = EXCLUDED.battery_percentage,
            is_charging = EXCLUDED.is_charging,
            network_status = EXCLUDED.network_status,
            gps_enabled = TRUE,
            gps_accuracy_meters = EXCLUDED.gps_accuracy_meters,
            app_state = EXCLUDED.app_state,
            last_heartbeat = NOW(),
            updated_at = NOW();
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'inserted_points', v_inserted_count
    );
END;
$$;

REVOKE ALL ON FUNCTION public.ingest_locations_batch(JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ingest_locations_batch(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_vihar_area_id(UUID) TO authenticated;
