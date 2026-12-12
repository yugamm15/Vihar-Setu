-- ==============================================================================
-- JINAARYA VIHAR SETU — Start and destination cannot be the same place
-- Migration: 20261002_vihar_same_place_guard.sql
-- Run AFTER 20261001_vihar_invite_links.sql. Safe to run repeatedly.
--
-- A Vihar whose starting point and destination are the same (or closer than 200 m) is
-- refused, whether it is started now, scheduled, or edited. 200 m because the start and
-- end check-in zones are 100 m each: closer points overlap. Existing Vihars are not touched;
-- the rule applies when a Vihar is created or its places are changed.
-- The app checks the same thing first (src/features/vihar/services/routeRules.js).
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.vihar_min_route_distance_m()
RETURNS NUMERIC
LANGUAGE sql
IMMUTABLE
AS $$ SELECT 200::NUMERIC $$;

CREATE OR REPLACE FUNCTION public.vihars_same_place_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_distance NUMERIC;
BEGIN
    IF NEW.source_lat IS NULL OR NEW.source_lng IS NULL OR NEW.dest_lat IS NULL OR NEW.dest_lng IS NULL THEN
        RETURN NEW;
    END IF;
    IF NEW.status::TEXT NOT IN ('PLANNED', 'ACTIVE') THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE'
       AND NEW.source_lat IS NOT DISTINCT FROM OLD.source_lat
       AND NEW.source_lng IS NOT DISTINCT FROM OLD.source_lng
       AND NEW.dest_lat IS NOT DISTINCT FROM OLD.dest_lat
       AND NEW.dest_lng IS NOT DISTINCT FROM OLD.dest_lng THEN
        RETURN NEW; -- places unchanged (status changes, SOS, etc. are never blocked)
    END IF;

    v_distance := public.calculate_haversine_distance_m(NEW.source_lat, NEW.source_lng, NEW.dest_lat, NEW.dest_lng);
    IF v_distance < public.vihar_min_route_distance_m() THEN
        IF v_distance < 1 THEN
            RAISE EXCEPTION 'SAME_PLACE: The Starting Point and Destination are the same place. Please choose a different destination.';
        END IF;
        RAISE EXCEPTION 'SAME_PLACE: The Starting Point and Destination are only % m apart. They must be at least % m apart.',
            ROUND(v_distance, 0), public.vihar_min_route_distance_m();
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_vihars_same_place_guard ON public.vihars;
CREATE TRIGGER trg_vihars_same_place_guard
    BEFORE INSERT OR UPDATE OF source_lat, source_lng, dest_lat, dest_lng ON public.vihars
    FOR EACH ROW EXECUTE FUNCTION public.vihars_same_place_guard();

NOTIFY pgrst, 'reload schema';
