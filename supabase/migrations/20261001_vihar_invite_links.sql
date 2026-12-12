-- ==============================================================================
-- JINAARYA VIHAR SETU — Join a group Vihar by link / code
-- Migration: 20261001_vihar_invite_links.sql
-- Run AFTER 20260931_central_helpdesk_contact.sql. Safe to run repeatedly.
--
-- A sevika of the Vihar shares a link (WhatsApp etc.) that carries an 8-character code.
-- Another sevika opens it (or types the code) → sends a JOIN REQUEST → any sevika already
-- in the Vihar approves or declines it. Adding by mobile number keeps working as before.
--
-- Safety rules (joining means sharing live location):
--   * Only logged-in, approved (ACTIVE) sevikas with a complete profile can use a code.
--   * Nobody joins by code alone: a sevika of the Vihar must approve each request.
--   * A code works only while the Vihar is scheduled / running, and for 48 hours at most.
--     Making a new link, or "Stop link", turns the old code off at once.
--   * Wrong codes are rate-limited (10 wrong tries per 15 minutes per account).
--   * The preview shows only the route, date/time and the creator's name: no phone
--     numbers, no locations.
--   * All writes go through SECURITY DEFINER functions; tables have no write policies.
-- ==============================================================================

-- 1. Invitation status: add REQUESTED (asked to join by code, waiting for approval) ----------
DO $$
DECLARE
    v_name TEXT;
BEGIN
    FOR v_name IN
        SELECT con.conname
        FROM pg_constraint con
        JOIN pg_class rel ON rel.oid = con.conrelid
        JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
        WHERE nsp.nspname = 'public' AND rel.relname = 'vihar_invitations'
          AND con.contype = 'c' AND pg_get_constraintdef(con.oid) ILIKE '%status%'
    LOOP
        EXECUTE format('ALTER TABLE public.vihar_invitations DROP CONSTRAINT %I', v_name);
    END LOOP;
END $$;

ALTER TABLE public.vihar_invitations
    ADD CONSTRAINT vihar_invitations_status_check
    CHECK (status IN ('PENDING', 'REQUESTED', 'ACCEPTED', 'REJECTED', 'CANCELLED', 'LEFT'));

ALTER TABLE public.vihar_invitations ADD COLUMN IF NOT EXISTS via_link BOOLEAN NOT NULL DEFAULT FALSE;

-- 2. Invite links ------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.vihar_invite_links (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    vihar_id UUID NOT NULL REFERENCES public.vihars(id) ON DELETE CASCADE,
    code TEXT NOT NULL UNIQUE CHECK (code ~ '^[A-Z2-9]{8}$'),
    created_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_vihar_invite_links_vihar ON public.vihar_invite_links(vihar_id);

ALTER TABLE public.vihar_invite_links ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Team reads its invite links" ON public.vihar_invite_links;
CREATE POLICY "Team reads its invite links" ON public.vihar_invite_links
    FOR SELECT TO authenticated
    USING (public.is_vihar_team_member(vihar_id));
-- No INSERT/UPDATE/DELETE policies: only the functions below change links.

-- Wrong-code counter (brute-force guard). Nobody reads it from the app.
CREATE TABLE IF NOT EXISTS public.vihar_join_code_attempts (
    id BIGSERIAL PRIMARY KEY,
    user_id UUID NOT NULL,
    attempted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_vihar_join_code_attempts_user ON public.vihar_join_code_attempts(user_id, attempted_at);
ALTER TABLE public.vihar_join_code_attempts ENABLE ROW LEVEL SECURITY;

-- 3. Helpers ------------------------------------------------------------------------
-- Letters/digits that cannot be confused when read aloud or typed (no 0/O, 1/I/L).
CREATE OR REPLACE FUNCTION public.vihar_generate_invite_code()
RETURNS TEXT
LANGUAGE plpgsql
VOLATILE
SET search_path = public, pg_temp
AS $$
DECLARE
    v_alphabet CONSTANT TEXT := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    v_code TEXT;
    v_bytes BYTEA;
    i INT;
BEGIN
    LOOP
        v_bytes := uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid());
        v_code := '';
        FOR i IN 0..7 LOOP
            -- bytes 0-5 and 16-21 of two random UUIDs (skips the fixed version bits)
            v_code := v_code || substr(
                v_alphabet,
                (get_byte(v_bytes, CASE WHEN i < 6 THEN i ELSE 10 + i END) % length(v_alphabet)) + 1,
                1
            );
        END LOOP;
        EXIT WHEN NOT EXISTS (SELECT 1 FROM vihar_invite_links WHERE code = v_code);
    END LOOP;
    RETURN v_code;
END;
$$;
REVOKE ALL ON FUNCTION public.vihar_generate_invite_code() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.vihar_normalize_invite_code(p_code TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
AS $$
    SELECT upper(regexp_replace(COALESCE(p_code, ''), '[^A-Za-z0-9]', '', 'g'));
$$;

-- Too many wrong codes recently?
CREATE OR REPLACE FUNCTION public.vihar_join_code_blocked(p_user_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT (
        SELECT COUNT(*) FROM vihar_join_code_attempts
        WHERE user_id = p_user_id AND attempted_at > NOW() - INTERVAL '15 minutes'
    ) >= 10;
$$;
REVOKE ALL ON FUNCTION public.vihar_join_code_blocked(UUID) FROM PUBLIC, anon, authenticated;

-- Live link for a code, or NULL (wrong / stopped / expired / Vihar over).
CREATE OR REPLACE FUNCTION public.vihar_find_invite_link(p_code TEXT)
RETURNS public.vihar_invite_links
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT l.*
    FROM vihar_invite_links l
    JOIN vihars v ON v.id = l.vihar_id
    WHERE l.code = public.vihar_normalize_invite_code(p_code)
      AND l.revoked_at IS NULL
      AND l.expires_at > NOW()
      AND v.status IN ('PLANNED', 'ACTIVE')
    LIMIT 1;
$$;
REVOKE ALL ON FUNCTION public.vihar_find_invite_link(TEXT) FROM PUBLIC, anon, authenticated;

-- Checks shared by preview + request. Returns NULL when OK, else an error code.
CREATE OR REPLACE FUNCTION public.vihar_join_code_gate(p_user_id UUID)
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_profile RECORD;
BEGIN
    IF p_user_id IS NULL THEN
        RETURN 'UNAUTHORIZED';
    END IF;
    SELECT p.status::TEXT AS status, p.profile_complete INTO v_profile FROM profiles p WHERE p.id = p_user_id;
    IF NOT FOUND OR v_profile.status <> 'ACTIVE' OR NOT COALESCE(v_profile.profile_complete, FALSE) THEN
        RETURN 'NOT_ACTIVE';
    END IF;
    IF public.vihar_join_code_blocked(p_user_id) THEN
        RETURN 'TOO_MANY_ATTEMPTS';
    END IF;
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.vihar_join_code_gate(UUID) FROM PUBLIC, anon, authenticated;

-- 4. Make / show / stop a link (any sevika of the Vihar) ---------------------------------
CREATE OR REPLACE FUNCTION public.create_vihar_invite_link(p_vihar_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_vihar vihars%ROWTYPE;
    v_code TEXT;
    v_expires TIMESTAMPTZ := NOW() + INTERVAL '48 hours';
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'UNAUTHORIZED: Please log in again.';
    END IF;
    SELECT * INTO v_vihar FROM vihars WHERE id = p_vihar_id FOR UPDATE;
    IF NOT FOUND OR NOT public.is_vihar_team_member(p_vihar_id, v_uid) THEN
        RAISE EXCEPTION 'FORBIDDEN: Only sevikas of this Vihar can share its link.';
    END IF;
    IF v_vihar.status NOT IN ('PLANNED', 'ACTIVE') THEN
        RAISE EXCEPTION 'VIHAR_CLOSED: This Vihar is % — it can no longer be shared.', v_vihar.status;
    END IF;

    UPDATE vihar_invite_links SET revoked_at = NOW()
    WHERE vihar_id = p_vihar_id AND revoked_at IS NULL;

    v_code := public.vihar_generate_invite_code();
    INSERT INTO vihar_invite_links (vihar_id, code, created_by, expires_at)
    VALUES (p_vihar_id, v_code, v_uid, v_expires);

    RETURN jsonb_build_object(
        'success', TRUE, 'code', v_code, 'expires_at', v_expires,
        'label', public.vihar_short_label(p_vihar_id)
    );
END;
$$;
REVOKE ALL ON FUNCTION public.create_vihar_invite_link(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_vihar_invite_link(UUID) TO authenticated;

-- Current live link of a Vihar (team only), or {code: null}.
CREATE OR REPLACE FUNCTION public.get_vihar_invite_link(p_vihar_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_link vihar_invite_links%ROWTYPE;
BEGIN
    IF NOT public.is_vihar_team_member(p_vihar_id, auth.uid()) THEN
        RAISE EXCEPTION 'FORBIDDEN: Only sevikas of this Vihar can see its link.';
    END IF;
    SELECT l.* INTO v_link
    FROM vihar_invite_links l JOIN vihars v ON v.id = l.vihar_id
    WHERE l.vihar_id = p_vihar_id AND l.revoked_at IS NULL AND l.expires_at > NOW()
      AND v.status IN ('PLANNED', 'ACTIVE')
    ORDER BY l.created_at DESC LIMIT 1;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('code', NULL);
    END IF;
    RETURN jsonb_build_object('code', v_link.code, 'expires_at', v_link.expires_at,
                              'label', public.vihar_short_label(p_vihar_id));
END;
$$;
REVOKE ALL ON FUNCTION public.get_vihar_invite_link(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_vihar_invite_link(UUID) TO authenticated;

CREATE OR REPLACE FUNCTION public.revoke_vihar_invite_link(p_vihar_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NOT public.is_vihar_team_member(p_vihar_id, auth.uid()) THEN
        RAISE EXCEPTION 'FORBIDDEN: Only sevikas of this Vihar can stop its link.';
    END IF;
    UPDATE vihar_invite_links SET revoked_at = NOW()
    WHERE vihar_id = p_vihar_id AND revoked_at IS NULL;
    RETURN jsonb_build_object('success', TRUE);
END;
$$;
REVOKE ALL ON FUNCTION public.revoke_vihar_invite_link(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.revoke_vihar_invite_link(UUID) TO authenticated;

-- 5. Joining sevika: preview a code, then ask to join ----------------------------------
-- Errors are RETURNED (not raised) so that a wrong code is still counted.
CREATE OR REPLACE FUNCTION public.preview_vihar_invite(p_code TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_gate TEXT;
    v_link vihar_invite_links%ROWTYPE;
    v_vihar vihars%ROWTYPE;
    v_creator TEXT;
    v_inv_status TEXT;
    v_members INT;
BEGIN
    v_gate := public.vihar_join_code_gate(v_uid);
    IF v_gate IS NOT NULL THEN
        RETURN jsonb_build_object('ok', FALSE, 'error', v_gate);
    END IF;

    v_link := public.vihar_find_invite_link(p_code);
    IF v_link.id IS NULL THEN
        INSERT INTO vihar_join_code_attempts (user_id) VALUES (v_uid);
        RETURN jsonb_build_object('ok', FALSE, 'error', 'INVALID_CODE');
    END IF;

    SELECT * INTO v_vihar FROM vihars WHERE id = v_link.vihar_id;
    SELECT COALESCE(NULLIF(split_part(BTRIM(full_name), ' ', 1), ''), 'A sevika') INTO v_creator
    FROM profiles WHERE id = v_vihar.user_id;
    SELECT status INTO v_inv_status FROM vihar_invitations
    WHERE vihar_id = v_vihar.id AND invited_user_id = v_uid;
    SELECT 1 + COUNT(*) INTO v_members FROM vihar_participants
    WHERE vihar_id = v_vihar.id AND left_at IS NULL AND user_id <> v_vihar.user_id;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'code', v_link.code,
        'vihar_status', v_vihar.status,
        'source_name', v_vihar.source_name,
        'dest_name', v_vihar.dest_name,
        'total_distance_km', v_vihar.total_distance_km,
        'notes', v_vihar.notes,
        'created_by_name', COALESCE(v_creator, 'A sevika'),
        'member_count', v_members,
        'my_state', CASE
            WHEN public.is_vihar_team_member(v_vihar.id, v_uid) THEN 'MEMBER'
            WHEN v_inv_status = 'REQUESTED' THEN 'REQUESTED'
            WHEN v_inv_status = 'PENDING' THEN 'INVITED'
            WHEN v_inv_status = 'REJECTED' AND EXISTS (
                SELECT 1 FROM vihar_invitations
                WHERE vihar_id = v_vihar.id AND invited_user_id = v_uid AND via_link
            ) THEN 'DECLINED'
            ELSE 'NONE'
        END
    );
END;
$$;
REVOKE ALL ON FUNCTION public.preview_vihar_invite(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.preview_vihar_invite(TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.request_join_vihar_by_code(p_code TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_gate TEXT;
    v_link vihar_invite_links%ROWTYPE;
    v_vihar vihars%ROWTYPE;
    v_prev TEXT;
    v_prev_link BOOLEAN;
    v_inv_id UUID;
    v_name TEXT;
    v_phone TEXT;
    v_waiting INT;
    v_member RECORD;
BEGIN
    v_gate := public.vihar_join_code_gate(v_uid);
    IF v_gate IS NOT NULL THEN
        RETURN jsonb_build_object('ok', FALSE, 'error', v_gate);
    END IF;

    v_link := public.vihar_find_invite_link(p_code);
    IF v_link.id IS NULL THEN
        INSERT INTO vihar_join_code_attempts (user_id) VALUES (v_uid);
        RETURN jsonb_build_object('ok', FALSE, 'error', 'INVALID_CODE');
    END IF;

    SELECT * INTO v_vihar FROM vihars WHERE id = v_link.vihar_id FOR UPDATE;
    IF public.is_vihar_team_member(v_vihar.id, v_uid) THEN
        RETURN jsonb_build_object('ok', FALSE, 'error', 'ALREADY_MEMBER', 'vihar_id', v_vihar.id);
    END IF;

    SELECT status, via_link INTO v_prev, v_prev_link FROM vihar_invitations
    WHERE vihar_id = v_vihar.id AND invited_user_id = v_uid FOR UPDATE;
    -- Declined once by the group: no asking again for this Vihar (they can still invite her by number).
    IF v_prev = 'REJECTED' AND v_prev_link THEN
        RETURN jsonb_build_object('ok', FALSE, 'error', 'DECLINED');
    END IF;
    IF v_prev = 'PENDING' THEN
        RETURN jsonb_build_object('ok', FALSE, 'error', 'ALREADY_INVITED');
    END IF;
    IF v_prev = 'REQUESTED' THEN
        RETURN jsonb_build_object('ok', TRUE, 'status', 'REQUESTED', 'is_idempotent', TRUE);
    END IF;

    SELECT COUNT(*) INTO v_waiting FROM vihar_invitations
    WHERE vihar_id = v_vihar.id AND status = 'REQUESTED';
    IF v_waiting >= 15 THEN
        RETURN jsonb_build_object('ok', FALSE, 'error', 'TOO_MANY_REQUESTS');
    END IF;

    SELECT COALESCE(NULLIF(full_name, ''), 'A sevika'), phone INTO v_name, v_phone
    FROM profiles WHERE id = v_uid;

    INSERT INTO vihar_invitations (vihar_id, invited_user_id, invited_phone, invited_by, status, via_link, created_at, responded_at)
    VALUES (v_vihar.id, v_uid, v_phone, NULL, 'REQUESTED', TRUE, NOW(), NULL)
    ON CONFLICT (vihar_id, invited_user_id) DO UPDATE SET
        status = 'REQUESTED', invited_by = NULL, invited_phone = EXCLUDED.invited_phone,
        via_link = TRUE, created_at = NOW(), responded_at = NULL
    RETURNING id INTO v_inv_id;

    FOR v_member IN
        SELECT v_vihar.user_id AS uid
        UNION
        SELECT vp.user_id FROM vihar_participants vp WHERE vp.vihar_id = v_vihar.id AND vp.left_at IS NULL
    LOOP
        PERFORM public.vihar_notify_user(
            v_member.uid, v_vihar.id,
            'Request to join your Vihar',
            v_name || ' wants to join: ' || COALESCE(public.vihar_short_label(v_vihar.id), 'Vihar')
                || '. Open the Vihar tab to approve or decline.',
            'APPROVAL', 'VIHAR_JOIN_REQUEST',
            'vjreq:' || v_inv_id::TEXT || ':' || v_member.uid::TEXT || ':' || extract(epoch FROM NOW())::BIGINT,
            jsonb_build_object('invitation_id', v_inv_id, 'sevak_id', v_uid)
        );
    END LOOP;

    RETURN jsonb_build_object('ok', TRUE, 'status', 'REQUESTED', 'invitation_id', v_inv_id);
END;
$$;
REVOKE ALL ON FUNCTION public.request_join_vihar_by_code(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.request_join_vihar_by_code(TEXT) TO authenticated;

-- The joining sevika can take back her own request.
CREATE OR REPLACE FUNCTION public.withdraw_vihar_join_request(p_invitation_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    UPDATE vihar_invitations SET status = 'CANCELLED', responded_at = NOW()
    WHERE id = p_invitation_id AND invited_user_id = auth.uid() AND status = 'REQUESTED';
    RETURN jsonb_build_object('success', TRUE);
END;
$$;
REVOKE ALL ON FUNCTION public.withdraw_vihar_join_request(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.withdraw_vihar_join_request(UUID) TO authenticated;

-- The joining sevika's own waiting requests (she cannot read the Vihar row yet).
CREATE OR REPLACE FUNCTION public.get_my_join_requests()
RETURNS TABLE (
    invitation_id UUID, vihar_id UUID, vihar_status TEXT,
    source_name TEXT, dest_name TEXT, notes TEXT, requested_at TIMESTAMPTZ
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT i.id, v.id, v.status::TEXT, v.source_name, v.dest_name, v.notes, i.created_at
    FROM vihar_invitations i JOIN vihars v ON v.id = i.vihar_id
    WHERE i.invited_user_id = auth.uid() AND i.status = 'REQUESTED'
      AND v.status IN ('PLANNED', 'ACTIVE')
    ORDER BY i.created_at DESC;
$$;
REVOKE ALL ON FUNCTION public.get_my_join_requests() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_my_join_requests() TO authenticated;

-- 6. A sevika of the Vihar approves / declines a request -----------------------------
CREATE OR REPLACE FUNCTION public.respond_vihar_join_request(p_invitation_id UUID, p_approve BOOLEAN)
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
    v_status TEXT;
    v_approver TEXT;
    v_name TEXT;
    v_label TEXT;
    v_member RECORD;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'UNAUTHORIZED: Please log in again.';
    END IF;

    SELECT * INTO v_inv FROM vihar_invitations WHERE id = p_invitation_id FOR UPDATE;
    IF NOT FOUND OR NOT public.is_vihar_team_member(v_inv.vihar_id, v_uid) THEN
        RAISE EXCEPTION 'NOT_FOUND: Request not found.';
    END IF;
    IF v_inv.status <> 'REQUESTED' THEN
        RETURN jsonb_build_object('success', TRUE, 'status', v_inv.status, 'is_idempotent', TRUE);
    END IF;

    SELECT * INTO v_vihar FROM vihars WHERE id = v_inv.vihar_id FOR UPDATE;
    IF v_vihar.status NOT IN ('PLANNED', 'ACTIVE') THEN
        UPDATE vihar_invitations SET status = 'CANCELLED', responded_at = NOW() WHERE id = p_invitation_id;
        RAISE EXCEPTION 'VIHAR_CLOSED: This Vihar has already ended or was cancelled.';
    END IF;

    v_label := COALESCE(public.vihar_short_label(v_vihar.id), 'Vihar');
    SELECT COALESCE(NULLIF(full_name, ''), 'A sevika') INTO v_approver FROM profiles WHERE id = v_uid;
    SELECT COALESCE(NULLIF(full_name, ''), 'A sevika') INTO v_name FROM profiles WHERE id = v_inv.invited_user_id;

    IF p_approve THEN
        SELECT p.status::TEXT INTO v_status FROM profiles p WHERE p.id = v_inv.invited_user_id;
        IF v_status IS DISTINCT FROM 'ACTIVE' THEN
            UPDATE vihar_invitations SET status = 'CANCELLED', responded_at = NOW() WHERE id = p_invitation_id;
            RAISE EXCEPTION 'NOT_ACTIVE: This sevika''s account is not active any more.';
        END IF;
        IF v_vihar.status = 'ACTIVE' AND EXISTS (
            SELECT 1 FROM vihars o
            WHERE o.status = 'ACTIVE' AND o.id <> v_vihar.id
              AND public.is_vihar_team_member(o.id, v_inv.invited_user_id)
        ) THEN
            RAISE EXCEPTION 'ALREADY_ACTIVE_VIHAR: % is already on another running Vihar.', v_name;
        END IF;

        SELECT id INTO v_sub FROM vihar_subsessions
        WHERE vihar_id = v_vihar.id ORDER BY sub_vihar_number DESC LIMIT 1;
        UPDATE vihar_participants SET left_at = NULL, sub_vihar_id = COALESCE(v_sub, sub_vihar_id)
        WHERE vihar_id = v_vihar.id AND user_id = v_inv.invited_user_id;
        IF NOT FOUND THEN
            INSERT INTO vihar_participants (vihar_id, sub_vihar_id, user_id, role, is_current_responsible, joined_at, created_at)
            VALUES (v_vihar.id, v_sub, v_inv.invited_user_id, 'SEVAK', FALSE, NOW(), NOW());
        END IF;
    END IF;

    UPDATE vihar_invitations
    SET status = CASE WHEN p_approve THEN 'ACCEPTED' ELSE 'REJECTED' END,
        invited_by = v_uid, responded_at = NOW()
    WHERE id = p_invitation_id;

    -- Tell the sevika who asked.
    PERFORM public.vihar_notify_user(
        v_inv.invited_user_id, v_vihar.id,
        CASE WHEN p_approve THEN 'You joined the Vihar' ELSE 'Join request declined' END,
        CASE WHEN p_approve
            THEN v_approver || ' approved your request. You are now in the Vihar: ' || v_label
                || CASE WHEN v_vihar.status = 'ACTIVE' THEN '. It is running: your GPS tracking is on.' ELSE '.' END
            ELSE v_approver || ' declined your request to join: ' || v_label || '.'
        END,
        'APPROVAL',
        CASE WHEN p_approve THEN 'VIHAR_JOIN_APPROVED' ELSE 'VIHAR_JOIN_DECLINED' END,
        'vjres:' || p_invitation_id::TEXT || ':' || extract(epoch FROM NOW())::BIGINT,
        jsonb_build_object('invitation_id', p_invitation_id)
    );

    -- Tell the rest of the group when someone joins.
    IF p_approve THEN
        FOR v_member IN
            SELECT v_vihar.user_id AS uid
            UNION
            SELECT vp.user_id FROM vihar_participants vp WHERE vp.vihar_id = v_vihar.id AND vp.left_at IS NULL
        LOOP
            IF v_member.uid <> v_uid AND v_member.uid <> v_inv.invited_user_id THEN
                PERFORM public.vihar_notify_user(
                    v_member.uid, v_vihar.id, 'Sevika joined your Vihar',
                    v_name || ' joined the Vihar (approved by ' || v_approver || '): ' || v_label || '.',
                    'APPROVAL', 'VIHAR_INVITE_ACCEPTED',
                    'vjjoin:' || p_invitation_id::TEXT || ':' || v_member.uid::TEXT || ':' || extract(epoch FROM NOW())::BIGINT,
                    jsonb_build_object('invitation_id', p_invitation_id, 'sevak_id', v_inv.invited_user_id)
                );
            END IF;
        END LOOP;
    END IF;

    RETURN jsonb_build_object(
        'success', TRUE,
        'status', CASE WHEN p_approve THEN 'ACCEPTED' ELSE 'REJECTED' END,
        'vihar_id', v_vihar.id
    );
END;
$$;
REVOKE ALL ON FUNCTION public.respond_vihar_join_request(UUID, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.respond_vihar_join_request(UUID, BOOLEAN) TO authenticated;

-- 7. Team list now also shows "wants to join" requests ---------------------------------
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
    WHERE i.vihar_id = p_vihar_id AND i.status IN ('PENDING', 'REQUESTED', 'REJECTED');
END;
$$;
REVOKE ALL ON FUNCTION public.get_vihar_team(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_vihar_team(UUID) TO authenticated;

-- 8. When a Vihar ends or is cancelled: stop its links and close waiting requests ------
CREATE OR REPLACE FUNCTION public.vihars_close_invite_links()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NEW.status IN ('COMPLETED', 'CANCELLED') AND NEW.status IS DISTINCT FROM OLD.status THEN
        UPDATE vihar_invite_links SET revoked_at = NOW() WHERE vihar_id = NEW.id AND revoked_at IS NULL;
        UPDATE vihar_invitations SET status = 'CANCELLED', responded_at = NOW()
        WHERE vihar_id = NEW.id AND status = 'REQUESTED';
    END IF;
    RETURN NEW;
EXCEPTION WHEN OTHERS THEN
    RETURN NEW; -- never block ending a Vihar
END;
$$;
DROP TRIGGER IF EXISTS trg_vihars_close_invite_links ON public.vihars;
CREATE TRIGGER trg_vihars_close_invite_links
    AFTER UPDATE OF status ON public.vihars
    FOR EACH ROW EXECUTE FUNCTION public.vihars_close_invite_links();

-- Old wrong-code rows are useless after a day.
DELETE FROM public.vihar_join_code_attempts WHERE attempted_at < NOW() - INTERVAL '1 day';

NOTIFY pgrst, 'reload schema';
