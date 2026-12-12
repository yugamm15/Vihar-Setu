-- ==============================================================================
-- JINAARYA VIHAR SETU — Vihar history and Super Admin announcements
-- Migration: 20261003_vihar_history_and_announcements_fix.sql
-- Run AFTER 20261002_vihar_same_place_guard.sql. Safe to run repeatedly.
--
-- 0. The Super Admin communication setup (20260918) could not install because of a wrong
--    read rule; a corrected copy is installed here.
-- 1. Missing unique indexes. Several functions use INSERT ... ON CONFLICT (column); if the
--    matching unique index is missing in the database, Postgres refuses with "there is no
--    unique or exclusion constraint matching the ON CONFLICT specification". Each one is
--    checked and created when missing (exact duplicates are removed first).
-- 2. Announcements: publishing created no notifications (the step that writes them could
--    not see the recipients written in the same statement). Rewritten step by step,
--    without ON CONFLICT.
-- 3. Vihar history: starting, finishing or cancelling a Vihar and sevikas joining or
--    leaving are now written to the history (audit_logs); the Sub-Vihar follows the Vihar
--    (it stayed PLANNED). Past Vihars are filled in from their saved times.
-- 4. GPS points recorded before the end that were still waiting on the phone are accepted
--    up to 24 h after the Vihar is completed, so the location history is complete.
-- The last statement prints a short check; send its result if anything still looks wrong.
-- ==============================================================================

-- 0. COMMUNICATION SETUP (corrected copy of 20260918_phase_n_communication.sql) --------
-- The original could not install: two of its read rules used a function that returns an id
-- where a yes/no is required. Everything here is CREATE ... IF NOT EXISTS / OR REPLACE.
-- Prerequisites: ensure notifications table and required columns exist
CREATE TABLE IF NOT EXISTS public.notifications (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    vihar_id UUID REFERENCES public.vihars(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('EMERGENCY', 'DEVIATION', 'BATTERY', 'SAFETY_CHECK', 'HANDOVER', 'HOLD', 'SYSTEM', 'APPROVAL', 'POLICE_CALL')),
    severity TEXT NOT NULL DEFAULT 'INFO' CHECK (severity IN ('INFO', 'WARNING', 'CRITICAL')),
    metadata JSONB DEFAULT '{}'::jsonb,
    is_read BOOLEAN DEFAULT FALSE,
    read_at TIMESTAMPTZ,
    notification_key TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE public.notifications ADD COLUMN IF NOT EXISTS read_at TIMESTAMPTZ;
ALTER TABLE public.notifications ADD COLUMN IF NOT EXISTS notification_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_key ON public.notifications(notification_key) WHERE notification_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_notifications_user ON public.notifications(user_id);
CREATE INDEX IF NOT EXISTS idx_notifications_unread ON public.notifications(user_id, is_read);

CREATE TABLE IF NOT EXISTS public.announcements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 200),
    description TEXT NOT NULL CHECK (char_length(btrim(description)) BETWEEN 1 AND 5000),
    translations JSONB NOT NULL DEFAULT '{}'::jsonb,
    category TEXT NOT NULL CHECK (category IN ('GENERAL', 'SAFETY', 'WEATHER', 'VIHAR_INSTRUCTIONS', 'EMERGENCY', 'MAINTENANCE', 'IMPORTANT')),
    priority TEXT NOT NULL DEFAULT 'NORMAL' CHECK (priority IN ('NORMAL', 'IMPORTANT', 'URGENT')),
    target_audience TEXT NOT NULL CHECK (target_audience IN ('ALL_USERS', 'ALL_SEVIKAS', 'ALL_ADMINISTRATORS', 'SELECTED_AREA', 'SELECTED_VIHAR')),
    target_area_id UUID REFERENCES public.areas(id) ON DELETE RESTRICT,
    target_vihar_id UUID REFERENCES public.vihars(id) ON DELETE RESTRICT,
    status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'PUBLISHED', 'ARCHIVED')),
    created_by UUID NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    published_at TIMESTAMPTZ,
    expires_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK ((target_audience = 'SELECTED_AREA' AND target_area_id IS NOT NULL AND target_vihar_id IS NULL)
        OR (target_audience = 'SELECTED_VIHAR' AND target_vihar_id IS NOT NULL AND target_area_id IS NULL)
        OR (target_audience IN ('ALL_USERS', 'ALL_SEVIKAS', 'ALL_ADMINISTRATORS') AND target_area_id IS NULL AND target_vihar_id IS NULL)),
    CHECK (expires_at IS NULL OR published_at IS NULL OR expires_at > published_at)
);

CREATE TABLE IF NOT EXISTS public.announcement_recipients (
    announcement_id UUID NOT NULL REFERENCES public.announcements(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    notification_id UUID REFERENCES public.notifications(id) ON DELETE SET NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('INTENDED', 'GENERATED', 'SKIPPED', 'FAILED')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (announcement_id, user_id)
);

ALTER TABLE public.notifications
    ADD COLUMN IF NOT EXISTS read_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_announcements_status_created
    ON public.announcements(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_announcement_recipients_user
    ON public.announcement_recipients(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_type_created
    ON public.notifications(type, created_at DESC);

ALTER TABLE public.announcements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.announcement_recipients ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Super admins read announcements" ON public.announcements;
CREATE POLICY "Super admins read announcements" ON public.announcements
FOR SELECT TO authenticated
USING (public.is_super_admin());

DROP POLICY IF EXISTS "Recipients read announcement outcomes" ON public.announcement_recipients;
CREATE POLICY "Recipients read announcement outcomes" ON public.announcement_recipients
FOR SELECT TO authenticated
USING (user_id = auth.uid() OR public.is_super_admin());

DROP POLICY IF EXISTS "Users update own notification read state" ON public.notifications;
CREATE POLICY "Users update own notification read state" ON public.notifications
FOR UPDATE TO authenticated
USING (user_id = auth.uid())
WITH CHECK (user_id = auth.uid());

DROP POLICY IF EXISTS "Users can read own notifications" ON public.notifications;
DROP POLICY IF EXISTS "Recipients and active Super Admins read notifications" ON public.notifications;
CREATE POLICY "Recipients and active Super Admins read notifications" ON public.notifications
FOR SELECT TO authenticated
USING (user_id = auth.uid() OR public.is_super_admin());

CREATE OR REPLACE FUNCTION public.mark_notification_read(p_notification_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    affected INTEGER;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication is required.';
    END IF;

    UPDATE public.notifications
    SET is_read = TRUE,
        read_at = COALESCE(read_at, NOW())
    WHERE id = p_notification_id
      AND user_id = auth.uid()
      AND NOT is_read;

    GET DIAGNOSTICS affected = ROW_COUNT;
    RETURN affected > 0;
END;
$$;

REVOKE ALL ON FUNCTION public.mark_notification_read(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mark_notification_read(UUID) TO authenticated;

CREATE OR REPLACE FUNCTION public.super_admin_create_announcement(
    p_title TEXT,
    p_description TEXT,
    p_category TEXT,
    p_priority TEXT,
    p_target_audience TEXT,
    p_target_area_id UUID DEFAULT NULL,
    p_target_vihar_id UUID DEFAULT NULL,
    p_expires_at TIMESTAMPTZ DEFAULT NULL,
    p_translations JSONB DEFAULT '{}'::jsonb
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    actor UUID := auth.uid();
    announcement_id UUID;
BEGIN
    PERFORM public.require_active_super_admin();
    IF p_expires_at IS NOT NULL AND p_expires_at <= NOW() THEN
        RAISE EXCEPTION 'Expiry must be in the future.';
    END IF;
    IF p_target_audience = 'SELECTED_AREA' AND NOT EXISTS (SELECT 1 FROM public.areas WHERE id = p_target_area_id AND is_active) THEN
        RAISE EXCEPTION 'The selected area is not active.';
    END IF;
    IF p_target_audience = 'SELECTED_VIHAR' AND NOT EXISTS (SELECT 1 FROM public.vihars WHERE id = p_target_vihar_id) THEN
        RAISE EXCEPTION 'The selected Vihar does not exist.';
    END IF;

    INSERT INTO public.announcements (title, description, category, priority, target_audience, target_area_id, target_vihar_id, expires_at, translations, created_by)
    VALUES (btrim(p_title), btrim(p_description), p_category, p_priority, p_target_audience, p_target_area_id, p_target_vihar_id, p_expires_at, COALESCE(p_translations, '{}'::jsonb), actor)
    RETURNING id INTO announcement_id;

    INSERT INTO public.audit_logs (actor_id, action, entity, entity_id, details)
    VALUES (actor, 'ANNOUNCEMENT_CREATED', 'announcements', announcement_id::TEXT,
            jsonb_build_object('category', p_category, 'priority', p_priority, 'target_audience', p_target_audience));
    RETURN announcement_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.super_admin_update_announcement(
    p_announcement_id UUID,
    p_title TEXT,
    p_description TEXT,
    p_category TEXT,
    p_priority TEXT,
    p_target_audience TEXT,
    p_target_area_id UUID DEFAULT NULL,
    p_target_vihar_id UUID DEFAULT NULL,
    p_expires_at TIMESTAMPTZ DEFAULT NULL,
    p_translations JSONB DEFAULT '{}'::jsonb
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE actor UUID := auth.uid(); changed BOOLEAN;
    affected INTEGER;
BEGIN
    PERFORM public.require_active_super_admin();
    IF p_expires_at IS NOT NULL AND p_expires_at <= NOW() THEN RAISE EXCEPTION 'Expiry must be in the future.'; END IF;
    UPDATE public.announcements
    SET title = btrim(p_title), description = btrim(p_description), category = p_category, priority = p_priority,
        target_audience = p_target_audience, target_area_id = p_target_area_id, target_vihar_id = p_target_vihar_id,
        expires_at = p_expires_at, translations = COALESCE(p_translations, '{}'::jsonb), updated_at = NOW()
    WHERE id = p_announcement_id AND status = 'DRAFT';
    GET DIAGNOSTICS affected = ROW_COUNT;
    changed := affected > 0;
    IF changed THEN
        INSERT INTO public.audit_logs (actor_id, action, entity, entity_id, details)
        VALUES (actor, 'ANNOUNCEMENT_UPDATED', 'announcements', p_announcement_id::TEXT, '{}'::jsonb);
    ELSE
        RAISE EXCEPTION 'Only an existing draft can be updated.';
    END IF;
    RETURN changed;
END;
$$;

CREATE OR REPLACE FUNCTION public.super_admin_archive_announcement(p_announcement_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE actor UUID := auth.uid(); changed BOOLEAN;
    affected INTEGER;
BEGIN
    PERFORM public.require_active_super_admin();
    UPDATE public.announcements SET status = 'ARCHIVED', updated_at = NOW() WHERE id = p_announcement_id AND status <> 'ARCHIVED';
    GET DIAGNOSTICS affected = ROW_COUNT;
    changed := affected > 0;
    IF changed THEN
        INSERT INTO public.audit_logs (actor_id, action, entity, entity_id, details)
        VALUES (actor, 'ANNOUNCEMENT_ARCHIVED', 'announcements', p_announcement_id::TEXT, '{}'::jsonb);
    END IF;
    RETURN changed;
END;
$$;

REVOKE ALL ON FUNCTION public.super_admin_create_announcement(TEXT, TEXT, TEXT, TEXT, TEXT, UUID, UUID, TIMESTAMPTZ, JSONB) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.super_admin_update_announcement(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, UUID, UUID, TIMESTAMPTZ, JSONB) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.super_admin_archive_announcement(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.super_admin_create_announcement(TEXT, TEXT, TEXT, TEXT, TEXT, UUID, UUID, TIMESTAMPTZ, JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.super_admin_update_announcement(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, UUID, UUID, TIMESTAMPTZ, JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.super_admin_archive_announcement(UUID) TO authenticated;

-- 1. UNIQUE INDEXES NEEDED BY ON CONFLICT -------------------------------------------
CREATE OR REPLACE FUNCTION pg_temp.vs_ensure_unique(p_table TEXT, p_cols TEXT[], p_partial BOOLEAN)
RETURNS TEXT
LANGUAGE plpgsql
AS $$
DECLARE
    v_rel REGCLASS := to_regclass('public.' || p_table);
    v_wanted TEXT[];
    v_match TEXT[];
    v_where TEXT := '';
    v_cols TEXT;
    v_name TEXT;
    v_removed INT := 0;
BEGIN
    IF v_rel IS NULL THEN
        RETURN p_table || ': table not found (skipped)';
    END IF;
    SELECT array_agg(c ORDER BY c) INTO v_wanted FROM unnest(p_cols) c;

    -- A unique index on exactly these columns. ON CONFLICT (cols) without WHERE needs a full
    -- (non-partial) index; ON CONFLICT (cols) WHERE ... accepts either kind.
    IF EXISTS (
        SELECT 1
        FROM pg_index i
        WHERE i.indrelid = v_rel AND i.indisunique AND i.indisvalid
          AND (p_partial OR i.indpred IS NULL)
          AND (
              SELECT array_agg(a.attname::TEXT ORDER BY a.attname::TEXT)
              FROM unnest(i.indkey::INT2[]) k(attnum)
              JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
          ) = v_wanted
    ) THEN
        RETURN p_table || ' (' || array_to_string(p_cols, ', ') || '): ok';
    END IF;

    v_cols := (SELECT string_agg(quote_ident(c), ', ') FROM unnest(p_cols) c);
    IF p_partial THEN
        v_where := ' WHERE ' || (SELECT string_agg(quote_ident(c) || ' IS NOT NULL', ' AND ') FROM unnest(p_cols) c);
    END IF;

    -- Keep one row of each duplicate group (the most recently stored one).
    EXECUTE format(
        'DELETE FROM public.%I t USING public.%I d WHERE (%s) = (%s) AND t.ctid < d.ctid%s',
        p_table, p_table,
        (SELECT string_agg('t.' || quote_ident(c), ', ') FROM unnest(p_cols) c),
        (SELECT string_agg('d.' || quote_ident(c), ', ') FROM unnest(p_cols) c),
        CASE WHEN p_partial THEN ' AND ' || (SELECT string_agg('t.' || quote_ident(c) || ' IS NOT NULL', ' AND ') FROM unnest(p_cols) c) ELSE '' END
    );
    GET DIAGNOSTICS v_removed = ROW_COUNT;

    v_name := left(p_table || '_' || array_to_string(p_cols, '_') || '_vs_uidx', 63);
    EXECUTE format('CREATE UNIQUE INDEX IF NOT EXISTS %I ON public.%I (%s)%s', v_name, p_table, v_cols, v_where);
    RETURN p_table || ' (' || array_to_string(p_cols, ', ') || '): index CREATED'
        || CASE WHEN v_removed > 0 THEN ', ' || v_removed || ' duplicate row(s) removed' ELSE '' END;
END;
$$;

CREATE TEMP TABLE IF NOT EXISTS vs_index_report (line TEXT);
TRUNCATE vs_index_report;
INSERT INTO vs_index_report
SELECT pg_temp.vs_ensure_unique(t, c, p) FROM (VALUES
    ('notifications',     ARRAY['notification_key'],             TRUE),
    ('vihar_locations',   ARRAY['client_uuid'],                  TRUE),
    ('vihar_live_state',  ARRAY['vihar_id'],                     FALSE),
    ('device_status',     ARRAY['user_id'],                      FALSE),
    ('vihar_invitations', ARRAY['vihar_id', 'invited_user_id'],  FALSE),
    ('push_tokens',       ARRAY['token'],                        FALSE),
    ('system_settings',   ARRAY['key'],                          FALSE),
    ('admin_permissions', ARRAY['admin_id', 'permission_key'],   FALSE),
    ('user_roles',        ARRAY['user_id', 'role_id'],           FALSE),
    ('vihars',            ARRAY['client_uuid'],                  TRUE)
) AS x(t, c, p);

-- 2. PUBLISH AN ANNOUNCEMENT -----------------------------------------------------------
CREATE OR REPLACE FUNCTION public.super_admin_publish_announcement(p_announcement_id UUID)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    actor UUID := auth.uid();
    announcement RECORD;
    v_area_name TEXT;
    v_severity TEXT;
    generated INTEGER := 0;
BEGIN
    PERFORM public.require_active_super_admin();
    SELECT * INTO announcement FROM public.announcements WHERE id = p_announcement_id FOR UPDATE;
    IF NOT FOUND OR announcement.status <> 'DRAFT' THEN RAISE EXCEPTION 'Only an unpublished draft can be published.'; END IF;
    IF announcement.expires_at IS NOT NULL AND announcement.expires_at <= NOW() THEN RAISE EXCEPTION 'Expiry must be in the future.'; END IF;

    SELECT name INTO v_area_name FROM public.areas WHERE id = announcement.target_area_id;
    v_severity := CASE announcement.priority WHEN 'URGENT' THEN 'CRITICAL' WHEN 'IMPORTANT' THEN 'WARNING' ELSE 'INFO' END;

    UPDATE public.announcements SET status = 'PUBLISHED', published_at = NOW(), updated_at = NOW() WHERE id = p_announcement_id;

    -- Step 1: who receives it.
    INSERT INTO public.announcement_recipients (announcement_id, user_id, outcome)
    SELECT p_announcement_id, p.id, 'INTENDED'
    FROM public.profiles p
    WHERE p.status = 'ACTIVE'
      AND (
        announcement.target_audience = 'ALL_USERS'
        OR (announcement.target_audience = 'ALL_SEVIKAS' AND public.has_role(p.id, 'SEVAK'))
        OR (announcement.target_audience = 'ALL_ADMINISTRATORS' AND public.has_role(p.id, 'ADMIN'))
        OR (announcement.target_audience = 'SELECTED_AREA' AND (
              (v_area_name IS NOT NULL AND p.area::TEXT = v_area_name)
              OR EXISTS (SELECT 1 FROM public.administrators ad
                         WHERE ad.user_id = p.id AND ad.is_active AND ad.area_id = announcement.target_area_id)))
        OR (announcement.target_audience = 'SELECTED_VIHAR' AND (
              EXISTS (SELECT 1 FROM public.vihars v WHERE v.id = announcement.target_vihar_id AND v.user_id = p.id)
              OR EXISTS (SELECT 1 FROM public.vihar_participants vp
                         WHERE vp.vihar_id = announcement.target_vihar_id AND vp.user_id = p.id AND vp.left_at IS NULL)))
      )
      AND NOT EXISTS (SELECT 1 FROM public.announcement_recipients ar
                      WHERE ar.announcement_id = p_announcement_id AND ar.user_id = p.id);

    -- Step 2: one notification each (a phone alert follows from the notifications trigger).
    INSERT INTO public.notifications (user_id, title, body, type, severity, metadata, notification_key)
    SELECT ar.user_id, announcement.title, announcement.description, 'SYSTEM', v_severity,
           jsonb_build_object('event', 'ANNOUNCEMENT', 'announcement_id', p_announcement_id,
                              'category', announcement.category, 'priority', announcement.priority),
           'announcement:' || p_announcement_id::TEXT || ':' || ar.user_id::TEXT
    FROM public.announcement_recipients ar
    WHERE ar.announcement_id = p_announcement_id AND ar.outcome = 'INTENDED'
      AND NOT EXISTS (SELECT 1 FROM public.notifications n
                      WHERE n.notification_key = 'announcement:' || p_announcement_id::TEXT || ':' || ar.user_id::TEXT);

    -- Step 3: record the outcome per recipient.
    UPDATE public.announcement_recipients ar
    SET outcome = 'GENERATED', notification_id = n.id
    FROM public.notifications n
    WHERE ar.announcement_id = p_announcement_id
      AND ar.outcome = 'INTENDED'
      AND n.notification_key = 'announcement:' || p_announcement_id::TEXT || ':' || ar.user_id::TEXT;

    SELECT COUNT(*) INTO generated FROM public.announcement_recipients
    WHERE announcement_id = p_announcement_id AND outcome = 'GENERATED';
    INSERT INTO public.audit_logs (actor_id, action, entity, entity_id, details)
    VALUES (actor, 'ANNOUNCEMENT_PUBLISHED', 'announcements', p_announcement_id::TEXT,
            jsonb_build_object('generated_notifications', generated));
    RETURN generated;
END;
$$;
REVOKE ALL ON FUNCTION public.super_admin_publish_announcement(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.super_admin_publish_announcement(UUID) TO authenticated;

-- 3. VIHAR HISTORY ---------------------------------------------------------------------
-- 3a. The Sub-Vihar follows its Vihar, and every status change is written to the history.
CREATE OR REPLACE FUNCTION public.vihars_history_on_status()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_now TIMESTAMPTZ := NOW();
    v_action TEXT;
    v_first_sub INT;
BEGIN
    IF TG_OP = 'UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status THEN
        RETURN NEW;
    END IF;

    v_action := CASE
        WHEN TG_OP = 'INSERT' AND NEW.status::TEXT = 'PLANNED' THEN 'VIHAR_SCHEDULED'
        WHEN NEW.status::TEXT = 'ACTIVE' THEN 'VIHAR_STARTED'
        WHEN NEW.status::TEXT = 'COMPLETED' THEN 'VIHAR_COMPLETED'
        WHEN NEW.status::TEXT = 'CANCELLED' THEN 'VIHAR_CANCELLED'
        ELSE 'VIHAR_' || NEW.status::TEXT
    END;

    BEGIN
        INSERT INTO public.audit_logs (actor_id, action, entity, entity_id, details)
        VALUES (
            COALESCE(auth.uid(), NEW.ended_by, NEW.user_id), v_action, 'vihars', NEW.id::TEXT,
            jsonb_strip_nulls(jsonb_build_object(
                'from', CASE WHEN TG_OP = 'UPDATE' THEN OLD.status::TEXT END,
                'to', NEW.status::TEXT,
                'source', NEW.source_name,
                'destination', NEW.dest_name,
                'ended_outside_destination', CASE WHEN NEW.status::TEXT = 'COMPLETED' THEN NEW.ended_outside_destination END,
                'end_distance_m', CASE WHEN NEW.status::TEXT = 'COMPLETED' THEN ROUND(NEW.end_distance_m::NUMERIC, 0) END,
                'end_reason', CASE WHEN NEW.status::TEXT = 'COMPLETED' THEN NEW.end_reason END
            ))
        );
    EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'vihar history (audit) failed: %', SQLERRM;
    END;

    IF TG_OP = 'UPDATE' THEN
        BEGIN
            SELECT MIN(sub_vihar_number) INTO v_first_sub FROM public.vihar_subsessions WHERE vihar_id = NEW.id;
            IF NEW.status::TEXT IN ('ACTIVE', 'COMPLETED') THEN
                UPDATE public.vihar_subsessions
                SET status = 'ACTIVE', started_at = COALESCE(started_at, NEW.started_at, v_now), updated_at = v_now
                WHERE vihar_id = NEW.id AND status = 'PLANNED' AND sub_vihar_number = v_first_sub;
            END IF;
            IF NEW.status::TEXT = 'COMPLETED' THEN
                UPDATE public.vihar_subsessions
                SET status = 'COMPLETED', completed_at = COALESCE(completed_at, NEW.completed_at, v_now), updated_at = v_now
                WHERE vihar_id = NEW.id AND status = 'ACTIVE';
            ELSIF NEW.status::TEXT = 'CANCELLED' THEN
                UPDATE public.vihar_subsessions
                SET status = 'CANCELLED', updated_at = v_now
                WHERE vihar_id = NEW.id AND status IN ('PLANNED', 'ACTIVE');
            END IF;
        EXCEPTION WHEN OTHERS THEN
            RAISE WARNING 'vihar history (sub-vihar) failed: %', SQLERRM;
        END;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_vihars_history_on_status ON public.vihars;
CREATE TRIGGER trg_vihars_history_on_status
    AFTER INSERT OR UPDATE OF status ON public.vihars
    FOR EACH ROW EXECUTE FUNCTION public.vihars_history_on_status();

-- 3b. Sevikas joining and leaving a Vihar.
CREATE OR REPLACE FUNCTION public.vihar_participants_history()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_name TEXT;
BEGIN
    IF TG_OP = 'UPDATE' AND (NEW.left_at IS NULL OR OLD.left_at IS NOT NULL) THEN
        RETURN NEW; -- only "left" is recorded on update
    END IF;
    SELECT NULLIF(full_name, '') INTO v_name FROM public.profiles WHERE id = NEW.user_id;
    BEGIN
        INSERT INTO public.audit_logs (actor_id, action, entity, entity_id, details)
        VALUES (
            COALESCE(auth.uid(), NEW.user_id),
            CASE WHEN TG_OP = 'INSERT' THEN 'PARTICIPANT_JOINED' ELSE 'PARTICIPANT_LEFT' END,
            'vihar_participants', NEW.vihar_id::TEXT,
            jsonb_strip_nulls(jsonb_build_object('user_id', NEW.user_id, 'name', v_name, 'role', NEW.role::TEXT))
        );
    EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'vihar history (participant) failed: %', SQLERRM;
    END;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_vihar_participants_history ON public.vihar_participants;
CREATE TRIGGER trg_vihar_participants_history
    AFTER INSERT OR UPDATE OF left_at ON public.vihar_participants
    FOR EACH ROW EXECUTE FUNCTION public.vihar_participants_history();

-- 3c. Fill in past Vihars. Sub-Vihars of finished Vihars that never moved on ...
UPDATE public.vihar_subsessions s
SET status = 'ACTIVE', started_at = COALESCE(s.started_at, v.started_at, v.created_at), updated_at = NOW()
FROM public.vihars v
WHERE v.id = s.vihar_id AND v.status::TEXT = 'COMPLETED' AND s.status = 'PLANNED';

UPDATE public.vihar_subsessions s
SET status = 'COMPLETED', completed_at = COALESCE(s.completed_at, v.completed_at, v.updated_at), updated_at = NOW()
FROM public.vihars v
WHERE v.id = s.vihar_id AND v.status::TEXT = 'COMPLETED' AND s.status = 'ACTIVE';

UPDATE public.vihar_subsessions s
SET status = 'CANCELLED', updated_at = NOW()
FROM public.vihars v
WHERE v.id = s.vihar_id AND v.status::TEXT = 'CANCELLED' AND s.status IN ('PLANNED', 'ACTIVE');

-- ... and the history entries, at the times the Vihar recorded (each added only once).
INSERT INTO public.audit_logs (actor_id, action, entity, entity_id, details, created_at)
SELECT e.actor, e.action, 'vihars', e.vihar_id::TEXT,
       jsonb_build_object('backfilled', TRUE, 'source', e.source_name, 'destination', e.dest_name), e.at
FROM (
    SELECT v.id AS vihar_id, v.user_id AS actor, 'VIHAR_SCHEDULED' AS action, v.created_at AS at, v.source_name, v.dest_name
    FROM public.vihars v WHERE v.created_at IS NOT NULL AND (v.started_at IS NULL OR v.started_at - v.created_at > INTERVAL '1 minute')
    UNION ALL
    SELECT v.id, v.user_id, 'VIHAR_STARTED', v.started_at, v.source_name, v.dest_name
    FROM public.vihars v WHERE v.started_at IS NOT NULL
    UNION ALL
    SELECT v.id, COALESCE(v.ended_by, v.user_id), 'VIHAR_COMPLETED', v.completed_at, v.source_name, v.dest_name
    FROM public.vihars v WHERE v.status::TEXT = 'COMPLETED' AND v.completed_at IS NOT NULL
) e
WHERE NOT EXISTS (
    SELECT 1 FROM public.audit_logs a
    WHERE a.entity = 'vihars' AND a.entity_id = e.vihar_id::TEXT AND a.action = e.action
);

INSERT INTO public.audit_logs (actor_id, action, entity, entity_id, details, created_at)
SELECT vp.user_id, 'PARTICIPANT_JOINED', 'vihar_participants', vp.vihar_id::TEXT,
       jsonb_strip_nulls(jsonb_build_object('backfilled', TRUE, 'user_id', vp.user_id, 'name', NULLIF(p.full_name, ''), 'role', vp.role::TEXT)),
       COALESCE(vp.joined_at, vp.created_at, NOW())
FROM public.vihar_participants vp
LEFT JOIN public.profiles p ON p.id = vp.user_id
WHERE NOT EXISTS (
    SELECT 1 FROM public.audit_logs a
    WHERE a.entity = 'vihar_participants' AND a.entity_id = vp.vihar_id::TEXT
      AND a.action = 'PARTICIPANT_JOINED' AND a.details->>'user_id' = vp.user_id::TEXT
);

INSERT INTO public.audit_logs (actor_id, action, entity, entity_id, details, created_at)
SELECT vp.user_id, 'PARTICIPANT_LEFT', 'vihar_participants', vp.vihar_id::TEXT,
       jsonb_strip_nulls(jsonb_build_object('backfilled', TRUE, 'user_id', vp.user_id, 'name', NULLIF(p.full_name, ''), 'role', vp.role::TEXT)),
       vp.left_at
FROM public.vihar_participants vp
LEFT JOIN public.profiles p ON p.id = vp.user_id
WHERE vp.left_at IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.audit_logs a
    WHERE a.entity = 'vihar_participants' AND a.entity_id = vp.vihar_id::TEXT
      AND a.action = 'PARTICIPANT_LEFT' AND a.details->>'user_id' = vp.user_id::TEXT
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_entity_id ON public.audit_logs(entity_id, created_at DESC);

-- 4. GPS POINTS THAT ARRIVE AFTER THE END ------------------------------------------------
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
    v_point_time TIMESTAMPTZ;
    v_is_active BOOLEAN;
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

        BEGIN
            v_point_time := COALESCE((v_item->>'recorded_at')::timestamptz, NOW());
        EXCEPTION WHEN OTHERS THEN
            v_point_time := NOW();
        END;

        -- Only the vihar owner or a participant may write points: while the Vihar runs, or
        -- (points recorded before the end that were still waiting on the phone) up to 24 h
        -- after it was completed, so its location history is complete.
        SELECT (v.status = 'ACTIVE') INTO v_is_active
        FROM public.vihars v
        WHERE v.id = v_vihar_id
          AND (
              v.status = 'ACTIVE'
              OR (v.status = 'COMPLETED'
                  AND v.completed_at > NOW() - INTERVAL '24 hours'
                  AND v_point_time <= v.completed_at + INTERVAL '5 minutes')
          )
          AND (
              v.user_id = v_user_id
              OR EXISTS (
                  SELECT 1 FROM public.vihar_participants vp
                  WHERE vp.vihar_id = v.id AND vp.user_id = v_user_id
              )
          );
        IF v_is_active IS NULL THEN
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
            v_point_time,
            NOW()
        )
        -- idx_vihar_locations_client_uuid is a PARTIAL unique index, so the predicate is required
        ON CONFLICT (client_uuid) WHERE client_uuid IS NOT NULL DO NOTHING;

        v_inserted_count := v_inserted_count + 1;

        -- keep the most recent point (by recorded_at) for live state
        -- (live map and device health only follow a Vihar that is still running)
        IF v_is_active AND (v_latest_point IS NULL
           OR v_point_time
              >= COALESCE((v_latest_point->>'recorded_at')::timestamptz, NOW() - INTERVAL '100 years') ) THEN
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
-- 5. CHECK (read the result shown below this statement) -------------------------------
SELECT 'unique index: ' || line AS check_item FROM vs_index_report
UNION ALL
SELECT 'trigger on ' || c.relname || ': ' || t.tgname
FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND NOT t.tgisinternal
  AND c.relname IN ('notifications', 'announcements', 'announcement_recipients', 'audit_logs')
UNION ALL
SELECT 'last finished Vihar: ' || COALESCE(v.title, v.id::TEXT)
       || ' | sub-vihars: ' || COALESCE((SELECT string_agg(s.status, ',') FROM public.vihar_subsessions s WHERE s.vihar_id = v.id), 'none')
       || ' | GPS points: ' || (SELECT COUNT(*) FROM public.vihar_locations l WHERE l.vihar_id = v.id)
       || ' | history entries: ' || (SELECT COUNT(*) FROM public.audit_logs a WHERE a.entity_id = v.id::TEXT)
FROM (SELECT * FROM public.vihars WHERE status::TEXT = 'COMPLETED' ORDER BY completed_at DESC NULLS LAST LIMIT 1) v;

NOTIFY pgrst, 'reload schema';
