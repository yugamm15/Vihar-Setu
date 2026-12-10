-- ==============================================================================
-- JINAARYA VIHAR SETU — Fix "column client_uuid of relation vihar_locations does not exist"
-- Migration: 20260927_vihar_locations_client_uuid.sql
-- Run AFTER 20260926_group_vihar_invitations.sql. Safe to run repeatedly.
--
-- ingest_locations_batch (20260922) inserts vihar_locations.client_uuid and uses
-- ON CONFLICT (client_uuid) WHERE client_uuid IS NOT NULL so a retried GPS point is
-- never saved twice. That column + partial unique index were only in 20260920, which
-- the live database never received (20260924 added just the vihars columns), so every
-- live GPS point failed and piled up in the phone's offline queue.
-- Once this runs, the queued points upload on the next sync; nothing is lost.
-- ==============================================================================

ALTER TABLE public.vihar_locations
    ADD COLUMN IF NOT EXISTS client_uuid UUID;
-- Must be exactly this partial index: the RPC's ON CONFLICT clause names its predicate.

CREATE UNIQUE INDEX IF NOT EXISTS idx_vihar_locations_client_uuid
    ON public.vihar_locations(client_uuid)
    WHERE client_uuid IS NOT NULL;
-- Make PostgREST see the new column straight away.
NOTIFY pgrst, 'reload schema';
