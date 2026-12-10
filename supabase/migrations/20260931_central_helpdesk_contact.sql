-- ==============================================================================
-- JINAARYA VIHAR SETU — Editable central helpdesk (super admin) contact
-- Migration: 20260931_central_helpdesk_contact.sql
-- Run AFTER 20260930_push_notifications.sql. Safe to run repeatedly.
--
-- The central helpdesk is the super admin everyone can call: admins ("Call Central
-- Helpdesk") and sevikas whose area has no admin number yet. Name + number live in
-- system_settings and are changed from Super Admin → Configuration → Central Helpdesk
-- Contact (super_admin_set_helpdesk_contact below), with an audit log entry.
-- No phone number is written here: this repository is public.
-- ==============================================================================

INSERT INTO public.system_settings (key, value, description)
VALUES
    ('central_helpdesk_phone', '""'::jsonb, 'Central Vihar helpdesk phone (super admin). Edit in Configuration.'),
    ('central_helpdesk_name', '""'::jsonb, 'Central Vihar helpdesk contact name. Edit in Configuration.')
ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION public.super_admin_set_helpdesk_contact(p_name TEXT, p_phone TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    caller_id UUID := public.require_active_super_admin();
    v_name TEXT := btrim(COALESCE(p_name, ''));
    v_phone TEXT := regexp_replace(COALESCE(p_phone, ''), '[^0-9+]', '', 'g');
    v_digits TEXT;
    v_old JSONB;
BEGIN
    v_digits := regexp_replace(v_phone, '\D', '', 'g');
    -- Accept 10-digit Indian mobiles, optionally with 91 / +91 in front.
    IF v_digits ~ '^91[6-9][0-9]{9}$' THEN
        v_digits := substr(v_digits, 3);
    END IF;
    IF v_digits !~ '^[6-9][0-9]{9}$' THEN
        RAISE EXCEPTION 'INVALID_ARGUMENT: Enter a valid 10-digit mobile number.';
    END IF;
    IF length(v_name) < 2 OR length(v_name) > 80 THEN
        RAISE EXCEPTION 'INVALID_ARGUMENT: Enter the contact name (2–80 characters).';
    END IF;
    v_phone := '+91' || v_digits;

    SELECT jsonb_object_agg(key, value) INTO v_old
    FROM public.system_settings
    WHERE key IN ('central_helpdesk_name', 'central_helpdesk_phone');

    INSERT INTO public.system_settings (key, value, description, updated_by, updated_at)
    VALUES
        ('central_helpdesk_name', to_jsonb(v_name), 'Central Vihar helpdesk contact name. Edit in Configuration.', caller_id, NOW()),
        ('central_helpdesk_phone', to_jsonb(v_phone), 'Central Vihar helpdesk phone (super admin). Edit in Configuration.', caller_id, NOW())
    ON CONFLICT (key) DO UPDATE
        SET value = EXCLUDED.value, updated_by = caller_id, updated_at = NOW();

    INSERT INTO public.audit_logs (actor_id, action, entity, entity_id, details)
    VALUES (
        caller_id,
        'SYSTEM_SETTING_UPDATED',
        'system_settings',
        'central_helpdesk',
        jsonb_build_object(
            'previous_value', COALESCE(v_old, '{}'::jsonb),
            'new_value', jsonb_build_object('central_helpdesk_name', v_name, 'central_helpdesk_phone', v_phone)
        )
    );

    RETURN jsonb_build_object('name', v_name, 'phone', v_phone);
END;
$$;

REVOKE ALL ON FUNCTION public.super_admin_set_helpdesk_contact(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.super_admin_set_helpdesk_contact(TEXT, TEXT) TO authenticated;

NOTIFY pgrst, 'reload schema';
