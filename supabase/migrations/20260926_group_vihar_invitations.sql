-- ==============================================================================
-- JINAARYA VIHAR SETU — Group Vihar: one Vihar, many sevikas (invitations)
-- Migration: 20260926_group_vihar_invitations.sql
-- Run AFTER 20260925_vihar_start_end_100m_gate.sql. Safe to run repeatedly.
--
-- Problem: when 2+ sevikas walked together, each created her own Vihar for the same
-- route, so one real Vihar was counted 2-3 times.
--
-- Now:
--   * The sevika who creates the Vihar adds the mobile numbers of the others.
--     Only registered, approved sevikas can be invited.
--   * Each invited sevika gets an in-app notification and Accepts or Rejects.
--   * Accepting makes her a participant of the SAME Vihar (one row in vihars, so it is
--     counted once). It shows in her Vihar tab and history.
--   * Any accepted sevika can start (first tap starts it for everyone, 100 m rule) and
--     end it (100 m rule / reason). All accepted phones track GPS and get alerts.
--   * Everyone in the group is told when the Vihar starts / ends / is cancelled.
-- ==============================================================================

-- 1. Invitations table ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.vihar_invitations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    vihar_id UUID NOT NULL REFERENCES public.vihars(id) ON DELETE CASCADE,
    invited_user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    invited_phone TEXT,
    invited_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
    status TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'ACCEPTED', 'REJECTED', 'CANCELLED', 'LEFT')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    responded_at TIMESTAMPTZ,
    UNIQUE (vihar_id, invited_user_id)
);
CREATE INDEX IF NOT EXISTS idx_vihar_invitations_user ON public.vihar_invitations(invited_user_id, status);
CREATE INDEX IF NOT EXISTS idx_vihar_invitations_vihar ON public.vihar_invitations(vihar_id);

ALTER TABLE public.vihar_invitations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Read own or team vihar invitations" ON public.vihar_invitations;
CREATE POLICY "Read own or team vihar invitations" ON public.vihar_invitations
    FOR SELECT TO authenticated
    USING (
        invited_user_id = auth.uid()
        OR invited_by = auth.uid()
        OR public.can_monitor_vihar(vihar_id)
    );
-- No INSERT/UPDATE/DELETE policies: changes only through the functions below.

-- 2. Helpers -----------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.phone_last10(p_phone TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
AS $$
    SELECT NULLIF(RIGHT(regexp_replace(COALESCE(p_phone, ''), '[^0-9]', '', 'g'), 10), '');
$$;

-- Owner or an active (not left) participant of the vihar.
CREATE OR REPLACE FUNCTION public.is_vihar_team_member(p_vihar_id UUID, p_user_id UUID DEFAULT auth.uid())
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT p_user_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.vihars v
        WHERE v.id = p_vihar_id
          AND (
              v.user_id = p_user_id
              OR EXISTS (
                  SELECT 1 FROM public.vihar_participants vp
                  WHERE vp.vihar_id = v.id AND vp.user_id = p_user_id AND vp.left_at IS NULL
              )
          )
    );
$$;
GRANT EXECUTE ON FUNCTION public.is_vihar_team_member(UUID, UUID) TO authenticated;

-- Short "A → B, Date, Time" text for messages (date/time live in vihars.notes).
CREATE OR REPLACE FUNCTION public.vihar_short_label(p_vihar_id UUID)
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT COALESCE(v.source_name, 'Start') || ' → ' || COALESCE(v.dest_name, 'Destination')
        || COALESCE(', ' || NULLIF(BTRIM(substring(v.notes FROM 'Date: ([^|]+)')), ''), '')
        || COALESCE(' ' || NULLIF(BTRIM(substring(v.notes FROM 'Time: ([^|]+)')), ''), '')
    FROM public.vihars v WHERE v.id = p_vihar_id;
$$;

CREATE OR REPLACE FUNCTION public.vihar_notify_user(
    p_user_id UUID,
    p_vihar_id UUID,
    p_title TEXT,
    p_body TEXT,
    p_type TEXT,
    p_event TEXT,
    p_key TEXT,
    p_metadata JSONB DEFAULT '{}'::jsonb
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF p_user_id IS NULL THEN RETURN; END IF;
    INSERT INTO public.notifications (user_id, vihar_id, title, body, type, severity, metadata, notification_key)
    VALUES (
        p_user_id, p_vihar_id, p_title, p_body, p_type, 'INFO',
        COALESCE(p_metadata, '{}'::jsonb) || jsonb_build_object('event', p_event, 'vihar_id', p_vihar_id),
        p_key
    )
    ON CONFLICT (notification_key) WHERE notification_key IS NOT NULL DO NOTHING;
EXCEPTION WHEN OTHERS THEN
    NULL; -- a notification must never break the main action
END;
$$;
REVOKE ALL ON FUNCTION public.vihar_notify_user(UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated;

-- 3. Look up sevikas by mobile number ---------------------------------------------
CREATE OR REPLACE FUNCTION public.lookup_sevaks_by_phone(p_phones TEXT[])
RETURNS TABLE (phone TEXT, user_id UUID, full_name TEXT, area TEXT, result TEXT)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_phone TEXT;
    v_last10 TEXT;
    v_profile RECORD;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'UNAUTHORIZED: Please log in again.';
    END IF;
    IF COALESCE(array_length(p_phones, 1), 0) > 15 THEN
        RAISE EXCEPTION 'TOO_MANY: You can add up to 15 sevikas.';
    END IF;

    FOREACH v_phone IN ARRAY COALESCE(p_phones, ARRAY[]::TEXT[]) LOOP
        v_last10 := public.phone_last10(v_phone);
        phone := v_phone;
        user_id := NULL; full_name := NULL; area := NULL;
        IF v_last10 IS NULL OR length(v_last10) < 10 THEN
            result := 'INVALID';
            RETURN NEXT;
            CONTINUE;
        END IF;

        SELECT p.id, p.full_name, p.area::TEXT AS area, p.status::TEXT AS status INTO v_profile
        FROM public.profiles p
        WHERE public.phone_last10(p.phone) = v_last10
        ORDER BY (p.status::TEXT = 'ACTIVE') DESC
        LIMIT 1;

        IF v_profile.id IS NULL THEN
            result := 'NOT_REGISTERED';
        ELSIF v_profile.id = auth.uid() THEN
            user_id := v_profile.id; full_name := v_profile.full_name; result := 'SELF';
        ELSIF v_profile.status <> 'ACTIVE' THEN
            full_name := v_profile.full_name; result := 'NOT_ACTIVE';
        ELSE
            user_id := v_profile.id; full_name := v_profile.full_name; area := v_profile.area; result := 'OK';
        END IF;
        RETURN NEXT;
    END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION public.lookup_sevaks_by_phone(TEXT[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lookup_sevaks_by_phone(TEXT[]) TO authenticated;

-- 4. Invite sevikas to a vihar ------------------------------------------------------
CREATE OR REPLACE FUNCTION public.invite_vihar_sevaks(p_vihar_id UUID, p_phones TEXT[])
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_vihar vihars%ROWTYPE;
    v_row RECORD;
    v_inv_id UUID;
    v_prev TEXT;
    v_inviter TEXT;
    v_label TEXT;
    v_results JSONB := '[]'::jsonb;
    v_outcome TEXT;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'UNAUTHORIZED: Please log in again.';
    END IF;
    SELECT * INTO v_vihar FROM vihars WHERE id = p_vihar_id;
    IF NOT FOUND OR NOT public.is_vihar_team_member(p_vihar_id, v_uid) THEN
        RAISE EXCEPTION 'FORBIDDEN: Only sevikas of this Vihar can invite others.';
    END IF;
    IF v_vihar.status NOT IN ('PLANNED', 'ACTIVE') THEN
        RAISE EXCEPTION 'VIHAR_CLOSED: This Vihar is % — no new sevikas can be added.', v_vihar.status;
    END IF;

    SELECT COALESCE(NULLIF(full_name, ''), 'A sevika') INTO v_inviter FROM profiles WHERE id = v_uid;
    v_label := public.vihar_short_label(p_vihar_id);

    FOR v_row IN SELECT * FROM public.lookup_sevaks_by_phone(p_phones) LOOP
        v_outcome := v_row.result;

        IF v_row.result = 'OK' THEN
            IF public.is_vihar_team_member(p_vihar_id, v_row.user_id) THEN
                v_outcome := 'ALREADY_MEMBER';
            ELSE
                SELECT status INTO v_prev FROM vihar_invitations
                WHERE vihar_id = p_vihar_id AND invited_user_id = v_row.user_id;

                IF v_prev = 'PENDING' THEN
                    v_outcome := 'ALREADY_INVITED';
                ELSE
                    INSERT INTO vihar_invitations (vihar_id, invited_user_id, invited_phone, invited_by, status, created_at, responded_at)
                    VALUES (p_vihar_id, v_row.user_id, v_row.phone, v_uid, 'PENDING', NOW(), NULL)
                    ON CONFLICT (vihar_id, invited_user_id) DO UPDATE SET
                        status = 'PENDING', invited_by = v_uid, invited_phone = EXCLUDED.invited_phone,
                        created_at = NOW(), responded_at = NULL
                    RETURNING id INTO v_inv_id;

                    PERFORM public.vihar_notify_user(
                        v_row.user_id, p_vihar_id,
                        'Vihar Seva invitation',
                        v_inviter || ' invited you to Vihar Seva: ' || COALESCE(v_label, 'Vihar')
                            || '. Open the Vihar tab to accept or reject.',
                        'APPROVAL', 'VIHAR_INVITE',
                        'vinv:' || v_inv_id::TEXT || ':' || extract(epoch FROM NOW())::BIGINT,
                        jsonb_build_object('invitation_id', v_inv_id, 'invited_by', v_uid)
                    );
                    v_outcome := 'INVITED';
                END IF;
                v_prev := NULL;
            END IF;
        END IF;

        v_results := v_results || jsonb_build_array(jsonb_build_object(
            'phone', v_row.phone, 'user_id', v_row.user_id, 'full_name', v_row.full_name, 'result', v_outcome
        ));
    END LOOP;

    RETURN jsonb_build_object('success', TRUE, 'vihar_id', p_vihar_id, 'results', v_results);
END;
$$;
REVOKE ALL ON FUNCTION public.invite_vihar_sevaks(UUID, TEXT[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.invite_vihar_sevaks(UUID, TEXT[]) TO authenticated;

-- 5. Accept / reject an invitation ------------------------------------------------
CREATE OR REPLACE FUNCTION public.respond_vihar_invitation(p_invitation_id UUID, p_accept BOOLEAN)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_inv vihar_invitations%ROWTYPE;
    v_vihar vihars%ROWTYPE;
    v_sub UUID;
    v_name TEXT;
    v_member RECORD;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'UNAUTHORIZED: Please log in again.';
    END IF;

    SELECT * INTO v_inv FROM vihar_invitations WHERE id = p_invitation_id FOR UPDATE;
    IF NOT FOUND OR v_inv.invited_user_id <> v_uid THEN
        RAISE EXCEPTION 'NOT_FOUND: Invitation not found.';
    END IF;
    IF v_inv.status <> 'PENDING' THEN
        RETURN jsonb_build_object('success', TRUE, 'status', v_inv.status, 'is_idempotent', TRUE);
    END IF;

    SELECT * INTO v_vihar FROM vihars WHERE id = v_inv.vihar_id;
    IF NOT FOUND OR v_vihar.status NOT IN ('PLANNED', 'ACTIVE') THEN
        UPDATE vihar_invitations SET status = 'CANCELLED', responded_at = NOW() WHERE id = p_invitation_id;
        RAISE EXCEPTION 'VIHAR_CLOSED: This Vihar has already ended or was cancelled.';
    END IF;

    IF p_accept THEN
        IF v_vihar.status = 'ACTIVE' AND EXISTS (
            SELECT 1 FROM vihars o
            WHERE o.status = 'ACTIVE' AND o.id <> v_vihar.id
              AND public.is_vihar_team_member(o.id, v_uid)
        ) THEN
            RAISE EXCEPTION 'ALREADY_ACTIVE_VIHAR: You already have a Vihar in progress. End it before joining this one.';
        END IF;

        SELECT id INTO v_sub FROM vihar_subsessions
        WHERE vihar_id = v_vihar.id ORDER BY sub_vihar_number DESC LIMIT 1;

        UPDATE vihar_participants SET left_at = NULL, sub_vihar_id = COALESCE(v_sub, sub_vihar_id)
        WHERE vihar_id = v_vihar.id AND user_id = v_uid;
        IF NOT FOUND THEN
            INSERT INTO vihar_participants (vihar_id, sub_vihar_id, user_id, role, is_current_responsible, joined_at, created_at)
            VALUES (v_vihar.id, v_sub, v_uid, 'SEVAK', FALSE, NOW(), NOW());
        END IF;
    END IF;

    UPDATE vihar_invitations
    SET status = CASE WHEN p_accept THEN 'ACCEPTED' ELSE 'REJECTED' END, responded_at = NOW()
    WHERE id = p_invitation_id;

    -- Tell the rest of the group.
    SELECT COALESCE(NULLIF(full_name, ''), 'A sevika') INTO v_name FROM profiles WHERE id = v_uid;
    FOR v_member IN
        SELECT v_vihar.user_id AS uid
        UNION
        SELECT vp.user_id FROM vihar_participants vp WHERE vp.vihar_id = v_vihar.id AND vp.left_at IS NULL
    LOOP
        IF v_member.uid <> v_uid THEN
            PERFORM public.vihar_notify_user(
                v_member.uid, v_vihar.id,
                CASE WHEN p_accept THEN 'Sevika joined your Vihar' ELSE 'Invitation declined' END,
                v_name || CASE WHEN p_accept THEN ' accepted' ELSE ' declined' END
                    || ' the Vihar Seva invitation: ' || COALESCE(public.vihar_short_label(v_vihar.id), 'Vihar') || '.',
                'APPROVAL',
                CASE WHEN p_accept THEN 'VIHAR_INVITE_ACCEPTED' ELSE 'VIHAR_INVITE_REJECTED' END,
                'vresp:' || p_invitation_id::TEXT || ':' || v_member.uid::TEXT || ':' || extract(epoch FROM NOW())::BIGINT,
                jsonb_build_object('invitation_id', p_invitation_id, 'sevak_id', v_uid)
            );
        END IF;
    END LOOP;

    RETURN jsonb_build_object(
        'success', TRUE,
        'status', CASE WHEN p_accept THEN 'ACCEPTED' ELSE 'REJECTED' END,
        'vihar_id', v_vihar.id,
        'vihar_status', v_vihar.status
    );
END;
$$;
REVOKE ALL ON FUNCTION public.respond_vihar_invitation(UUID, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.respond_vihar_invitation(UUID, BOOLEAN) TO authenticated;

-- 6. Cancel a pending invitation (any team member) ---------------------------------
CREATE OR REPLACE FUNCTION public.cancel_vihar_invitation(p_invitation_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_inv vihar_invitations%ROWTYPE;
BEGIN
    SELECT * INTO v_inv FROM vihar_invitations WHERE id = p_invitation_id FOR UPDATE;
    IF NOT FOUND OR NOT public.is_vihar_team_member(v_inv.vihar_id, auth.uid()) THEN
        RAISE EXCEPTION 'NOT_FOUND: Invitation not found.';
    END IF;
    IF v_inv.status = 'PENDING' THEN
        UPDATE vihar_invitations SET status = 'CANCELLED', responded_at = NOW() WHERE id = p_invitation_id;
    END IF;
    RETURN jsonb_build_object('success', TRUE);
END;
$$;
REVOKE ALL ON FUNCTION public.cancel_vihar_invitation(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_vihar_invitation(UUID) TO authenticated;

-- 7. Leave a group vihar (invited sevikas only; the creator cancels instead) -------
CREATE OR REPLACE FUNCTION public.leave_vihar(p_vihar_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_vihar vihars%ROWTYPE;
    v_name TEXT;
BEGIN
    SELECT * INTO v_vihar FROM vihars WHERE id = p_vihar_id;
    IF NOT FOUND OR v_uid IS NULL THEN
        RAISE EXCEPTION 'NOT_FOUND: Vihar not found.';
    END IF;
    IF v_vihar.user_id = v_uid THEN
        RAISE EXCEPTION 'CREATOR_CANNOT_LEAVE: You created this Vihar. Cancel it instead.';
    END IF;

    UPDATE vihar_participants SET left_at = NOW()
    WHERE vihar_id = p_vihar_id AND user_id = v_uid AND left_at IS NULL;
    UPDATE vihar_invitations SET status = 'LEFT', responded_at = NOW()
    WHERE vihar_id = p_vihar_id AND invited_user_id = v_uid;

    SELECT COALESCE(NULLIF(full_name, ''), 'A sevika') INTO v_name FROM profiles WHERE id = v_uid;
    PERFORM public.vihar_notify_user(
        v_vihar.user_id, p_vihar_id, 'Sevika left your Vihar',
        v_name || ' left the Vihar: ' || COALESCE(public.vihar_short_label(p_vihar_id), 'Vihar') || '.',
        'APPROVAL', 'VIHAR_MEMBER_LEFT',
        'vleft:' || p_vihar_id::TEXT || ':' || v_uid::TEXT || ':' || extract(epoch FROM NOW())::BIGINT
    );
    RETURN jsonb_build_object('success', TRUE);
END;
$$;
REVOKE ALL ON FUNCTION public.leave_vihar(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.leave_vihar(UUID) TO authenticated;

-- 8. Read functions for the app -------------------------------------------------------
-- Pending invitations for the logged-in sevika (she cannot read the vihar row yet).
CREATE OR REPLACE FUNCTION public.get_my_vihar_invitations()
RETURNS TABLE (
    invitation_id UUID, vihar_id UUID, vihar_status TEXT, title TEXT,
    source_name TEXT, dest_name TEXT, total_distance_km NUMERIC, notes TEXT,
    invited_by UUID, invited_by_name TEXT, invited_at TIMESTAMPTZ
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT i.id, v.id, v.status::TEXT, v.title, v.source_name, v.dest_name,
           v.total_distance_km::NUMERIC, v.notes, i.invited_by,
           COALESCE(NULLIF(p.full_name, ''), 'Sevika'), i.created_at
    FROM public.vihar_invitations i
    JOIN public.vihars v ON v.id = i.vihar_id
    LEFT JOIN public.profiles p ON p.id = i.invited_by
    WHERE i.invited_user_id = auth.uid()
      AND i.status = 'PENDING'
      AND v.status IN ('PLANNED', 'ACTIVE')
    ORDER BY i.created_at DESC;
$$;
REVOKE ALL ON FUNCTION public.get_my_vihar_invitations() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_my_vihar_invitations() TO authenticated;

-- Every vihar the sevika belongs to (created or accepted). One vihar = one row.
CREATE OR REPLACE FUNCTION public.my_vihar_ids()
RETURNS SETOF UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT v.id FROM public.vihars v WHERE v.user_id = auth.uid()
    UNION
    SELECT vp.vihar_id FROM public.vihar_participants vp
    WHERE vp.user_id = auth.uid() AND vp.left_at IS NULL;
$$;
REVOKE ALL ON FUNCTION public.my_vihar_ids() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.my_vihar_ids() TO authenticated;

-- Team list for a vihar card: creator, joined sevikas, invitations.
CREATE OR REPLACE FUNCTION public.get_vihar_team(p_vihar_id UUID)
RETURNS TABLE (
    user_id UUID, full_name TEXT, phone TEXT, member_status TEXT,
    is_creator BOOLEAN, invitation_id UUID
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NOT public.can_monitor_vihar(p_vihar_id) THEN
        RAISE EXCEPTION 'FORBIDDEN: You cannot view this Vihar team.';
    END IF;

    RETURN QUERY
    SELECT v.user_id, p.full_name, p.phone, 'CREATOR'::TEXT, TRUE, NULL::UUID
    FROM vihars v LEFT JOIN profiles p ON p.id = v.user_id
    WHERE v.id = p_vihar_id
    UNION ALL
    SELECT vp.user_id, p.full_name, p.phone, 'JOINED'::TEXT, FALSE, NULL::UUID
    FROM vihar_participants vp
    JOIN vihars v ON v.id = vp.vihar_id
    LEFT JOIN profiles p ON p.id = vp.user_id
    WHERE vp.vihar_id = p_vihar_id AND vp.left_at IS NULL AND vp.user_id <> v.user_id
    UNION ALL
    SELECT i.invited_user_id, p.full_name, COALESCE(p.phone, i.invited_phone), i.status, FALSE, i.id
    FROM vihar_invitations i
    LEFT JOIN profiles p ON p.id = i.invited_user_id
    WHERE i.vihar_id = p_vihar_id AND i.status IN ('PENDING', 'REJECTED');
END;
$$;
REVOKE ALL ON FUNCTION public.get_vihar_team(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_vihar_team(UUID) TO authenticated;

-- 9. Any accepted sevika can start a scheduled vihar --------------------------------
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
    IF NOT FOUND OR NOT public.is_vihar_team_member(p_vihar_id, v_user_id) THEN
        RAISE EXCEPTION 'NOT_FOUND: This Vihar was not found in your schedule.';
    END IF;
    IF v_vihar.status = 'ACTIVE' THEN
        -- Another sevika of the group already started it: just join the running Vihar.
        SELECT id INTO v_sub_id FROM vihar_subsessions WHERE vihar_id = p_vihar_id AND status = 'ACTIVE'
        ORDER BY sub_vihar_number DESC LIMIT 1;
        RETURN jsonb_build_object('success', TRUE, 'vihar_id', v_vihar.id, 'subvihar_id', v_sub_id,
                                  'status', 'ACTIVE', 'is_idempotent', TRUE);
    END IF;
    IF v_vihar.status <> 'PLANNED' THEN
        RAISE EXCEPTION 'INVALID_STATE: Only a scheduled Vihar can be started (this one is %).', v_vihar.status;
    END IF;
    IF EXISTS (
        SELECT 1 FROM vihars o
        WHERE o.status = 'ACTIVE' AND o.id <> p_vihar_id AND public.is_vihar_team_member(o.id, v_user_id)
    ) THEN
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
            user_id = EXCLUDED.user_id, last_heartbeat_at = v_now, updated_at = v_now;
    EXCEPTION WHEN OTHERS THEN
        NULL;
    END;

    RETURN jsonb_build_object(
        'success', TRUE, 'vihar_id', p_vihar_id, 'subvihar_id', v_sub_id,
        'status', 'ACTIVE', 'started_at', v_now, 'gate_distance_m', ROUND(v_distance, 1)
    );
END;
$$;
REVOKE ALL ON FUNCTION public.start_scheduled_vihar(UUID, DOUBLE PRECISION, DOUBLE PRECISION, NUMERIC, TIMESTAMPTZ, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.start_scheduled_vihar(UUID, DOUBLE PRECISION, DOUBLE PRECISION, NUMERIC, TIMESTAMPTZ, BOOLEAN) TO authenticated;

-- 10. Guards on the vihars table -------------------------------------------------------
-- 10a. 100 m rule now also covers joined sevikas (replaces 20260925 version).
CREATE OR REPLACE FUNCTION public.vihars_presence_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_ok BOOLEAN := COALESCE(current_setting('vihar.gate_ok', TRUE), '') = '1';
    v_member BOOLEAN;
BEGIN
    IF v_ok OR v_uid IS NULL THEN
        RETURN NEW;
    END IF;
    v_member := v_uid = NEW.user_id
        OR (TG_OP = 'UPDATE' AND public.is_vihar_team_member(NEW.id, v_uid));
    IF NOT v_member THEN
        RETURN NEW; -- admins / super admins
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

-- 10b. A joined sevika (not the creator) may only change the safety status directly
--      (SOS / hold). Everything else goes through the functions above.
CREATE OR REPLACE FUNCTION public.vihars_participant_update_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_safety public.vihars.safety_status%TYPE;
    v_updated TIMESTAMPTZ;
BEGIN
    IF COALESCE(current_setting('vihar.gate_ok', TRUE), '') = '1'
       OR v_uid IS NULL
       OR OLD.user_id = v_uid
       OR public.can_manage_vihar(OLD.id) THEN
        RETURN NEW;
    END IF;
    v_safety := NEW.safety_status;
    v_updated := NEW.updated_at;
    NEW := OLD;
    NEW.safety_status := v_safety;
    NEW.updated_at := v_updated;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_vihars_participant_update_guard ON public.vihars;
CREATE TRIGGER trg_vihars_participant_update_guard
    BEFORE UPDATE ON public.vihars
    FOR EACH ROW EXECUTE FUNCTION public.vihars_participant_update_guard();

-- 10c. One running Vihar per sevika (as creator or as joined member).
CREATE OR REPLACE FUNCTION public.vihars_single_active_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
    v_uid UUID := auth.uid();
BEGIN
    IF v_uid IS NULL OR NEW.status <> 'ACTIVE' OR (TG_OP = 'UPDATE' AND OLD.status = 'ACTIVE') THEN
        RETURN NEW;
    END IF;
    IF EXISTS (
        SELECT 1 FROM vihars o
        WHERE o.status = 'ACTIVE' AND o.id <> NEW.id AND public.is_vihar_team_member(o.id, v_uid)
    ) THEN
        RAISE EXCEPTION 'ALREADY_ACTIVE_VIHAR: You already have a Vihar in progress. Complete it from the Vihar tab before starting a new one.';
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_vihars_single_active_guard ON public.vihars;
CREATE TRIGGER trg_vihars_single_active_guard
    BEFORE INSERT OR UPDATE OF status ON public.vihars
    FOR EACH ROW EXECUTE FUNCTION public.vihars_single_active_guard();

-- 10d. Tell the whole group when the Vihar starts / ends / is cancelled.
CREATE OR REPLACE FUNCTION public.vihars_notify_team_on_status()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_name TEXT;
    v_member RECORD;
    v_event TEXT;
    v_title TEXT;
    v_body TEXT;
    v_label TEXT;
BEGIN
    IF NEW.status IS NOT DISTINCT FROM OLD.status OR NEW.status NOT IN ('ACTIVE', 'COMPLETED', 'CANCELLED') THEN
        RETURN NEW;
    END IF;

    IF NEW.status IN ('COMPLETED', 'CANCELLED') THEN
        UPDATE vihar_invitations SET status = 'CANCELLED', responded_at = NOW()
        WHERE vihar_id = NEW.id AND status = 'PENDING';
    END IF;

    SELECT COALESCE(NULLIF(full_name, ''), 'A sevika') INTO v_name FROM profiles WHERE id = v_uid;
    v_name := COALESCE(v_name, 'The admin');
    v_label := COALESCE(public.vihar_short_label(NEW.id), 'Vihar');

    IF NEW.status = 'ACTIVE' THEN
        v_event := 'VIHAR_STARTED';
        v_title := 'Vihar started';
        v_body := v_name || ' started the Vihar: ' || v_label || '. Your GPS tracking is on.';
    ELSIF NEW.status = 'COMPLETED' THEN
        v_event := 'VIHAR_ENDED';
        v_title := 'Vihar completed';
        v_body := v_name || ' ended the Vihar: ' || v_label
            || CASE WHEN NEW.ended_outside_destination THEN ' (away from destination: ' || COALESCE(NEW.end_reason, '') || ')' ELSE '' END
            || '.';
    ELSE
        v_event := 'VIHAR_CANCELLED';
        v_title := 'Vihar cancelled';
        v_body := v_name || ' cancelled the Vihar: ' || v_label || '.';
    END IF;

    FOR v_member IN
        SELECT NEW.user_id AS uid
        UNION
        SELECT vp.user_id FROM vihar_participants vp WHERE vp.vihar_id = NEW.id AND vp.left_at IS NULL
    LOOP
        IF v_member.uid IS DISTINCT FROM v_uid THEN
            PERFORM public.vihar_notify_user(
                v_member.uid, NEW.id, v_title, v_body, 'SYSTEM', v_event,
                'vstat:' || NEW.id::TEXT || ':' || NEW.status || ':' || v_member.uid::TEXT
            );
        END IF;
    END LOOP;
    RETURN NEW;
EXCEPTION WHEN OTHERS THEN
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_vihars_notify_team_on_status ON public.vihars;
CREATE TRIGGER trg_vihars_notify_team_on_status
    AFTER UPDATE OF status ON public.vihars
    FOR EACH ROW EXECUTE FUNCTION public.vihars_notify_team_on_status();

-- 11. Row-level access for joined sevikas --------------------------------------------
-- vihars: joined sevikas may update (guard 10b limits them to safety_status).
DROP POLICY IF EXISTS "Owners and managers can update vihars" ON public.vihars;
CREATE POLICY "Owners and managers can update vihars"
    ON public.vihars FOR UPDATE TO authenticated
    USING (user_id = auth.uid() OR public.can_manage_vihar(id) OR public.is_vihar_team_member(id))
    WITH CHECK (user_id = auth.uid() OR public.can_manage_vihar(id) OR public.is_vihar_team_member(id));

-- vihar_participants: no more self-joining any vihar; joining happens via invitations.
DROP POLICY IF EXISTS "Insert vihar participants" ON public.vihar_participants;
CREATE POLICY "Insert vihar participants" ON public.vihar_participants
    FOR INSERT TO authenticated
    WITH CHECK (
        public.can_manage_vihar(vihar_id)
        AND (user_id = auth.uid() OR public.is_admin_or_super())
    );
DROP POLICY IF EXISTS "Update vihar participants" ON public.vihar_participants;
CREATE POLICY "Update vihar participants" ON public.vihar_participants
    FOR UPDATE TO authenticated
    USING (public.can_manage_vihar(vihar_id));

-- sub-vihars: joined sevikas can read them (needed for tracking).
DROP POLICY IF EXISTS "Users can read subsessions of their vihars or if admin" ON public.vihar_subsessions;
CREATE POLICY "Users can read subsessions of their vihars or if admin" ON public.vihar_subsessions
    FOR SELECT TO authenticated
    USING (public.can_monitor_vihar(vihar_id));

-- route events (SOS / alerts) from joined sevikas.
DROP POLICY IF EXISTS "Users can insert route events for own Vihars" ON public.route_events;
CREATE POLICY "Users can insert route events for own Vihars"
    ON public.route_events FOR INSERT TO authenticated
    WITH CHECK (public.is_vihar_team_member(vihar_id) OR public.is_admin_or_super());

-- 12. Admin alerts: several phones in one group report the same problem → tell admins once.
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
    v_count INT := 0;
BEGIN
    v_area_id := public.resolve_vihar_area_id(p_vihar_id);

    WITH team AS (
        SELECT v.user_id AS uid FROM public.vihars v WHERE v.id = p_vihar_id
        UNION
        SELECT vp.user_id FROM public.vihar_participants vp WHERE vp.vihar_id = p_vihar_id AND vp.left_at IS NULL
    ),
    recipients AS (
        SELECT ad.user_id
        FROM public.administrators ad
        WHERE ad.is_active = TRUE AND v_area_id IS NOT NULL AND ad.area_id = v_area_id
        UNION
        SELECT ur.user_id
        FROM public.user_roles ur
        JOIN public.roles r ON r.id = ur.role_id
        WHERE p_include_super_admins AND r.name = 'SUPER_ADMIN'
    ),
    ins AS (
        INSERT INTO public.notifications (user_id, vihar_id, title, body, type, severity, metadata, notification_key)
        SELECT rc.user_id, p_vihar_id, p_title, p_body, p_type, p_severity,
               COALESCE(p_metadata, '{}'::jsonb) || jsonb_build_object('area_id', v_area_id),
               CASE WHEN p_dedupe_key IS NULL THEN NULL ELSE p_dedupe_key || ':' || rc.user_id::TEXT END
        FROM recipients rc
        WHERE rc.user_id IS NOT NULL
          AND rc.user_id NOT IN (SELECT uid FROM team WHERE uid IS NOT NULL)
          AND NOT EXISTS (
              SELECT 1 FROM public.notifications n
              WHERE n.user_id = rc.user_id AND n.vihar_id = p_vihar_id
                AND n.title = p_title AND n.created_at > NOW() - INTERVAL '3 minutes'
          )
        ON CONFLICT (notification_key) WHERE notification_key IS NOT NULL DO NOTHING
        RETURNING 1
    )
    SELECT COUNT(*) INTO v_count FROM ins;
    RETURN v_count;
END;
$$;
REVOKE ALL ON FUNCTION public.notify_vihar_admins(UUID, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, JSONB) FROM PUBLIC;

NOTIFY pgrst, 'reload schema';
