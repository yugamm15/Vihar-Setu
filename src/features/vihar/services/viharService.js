import { supabase } from '../../../core/config/supabase';
import { escalationService } from './escalationService';

/**
 * Vihar Service Layer
 * Direct interface with Supabase PostgreSQL `public.vihars` and `public.route_events`
 */
export const viharService = {
  /**
   * Atomic Transactional Start Vihar with Start Gate Verification
   * Calls PostgreSQL RPC `start_vihar`
   */
  async startViharRPC(payload) {
    try {
      const { data, error } = await supabase.rpc('start_vihar', {
        p_client_uuid: payload.client_uuid,
        p_source_name: payload.source_name,
        p_source_lat: payload.source_lat,
        p_source_lng: payload.source_lng,
        p_dest_name: payload.dest_name,
        p_dest_lat: payload.dest_lat,
        p_dest_lng: payload.dest_lng,
        p_expected_arrival: payload.expected_arrival || null,
        p_notes: payload.notes || '',
        p_route_geometry: payload.route_geometry || '',
        p_total_distance_km: payload.total_distance_km || 0,
        p_estimated_duration_mins: payload.estimated_duration_mins || 60,
        p_participant_ids: payload.participant_ids || [],
        p_device_lat: payload.device_lat,
        p_device_lng: payload.device_lng,
        p_accuracy: payload.accuracy,
        p_fix_time: payload.fix_time,
        p_is_mock: Boolean(payload.is_mock),
      });

      if (error) throw error;
      return { data, error: null };
    } catch (e) {
      console.warn('[viharService] startViharRPC error:', e?.message || e);
      return { data: null, error: e };
    }
  },

  /**
   * Create a new Vihar (either Immediate ACTIVE or Future PLANNED)
   */
  async createVihar(userId, payload) {
    try {
      const record = {
        user_id: userId,
        title: payload.title || `Vihar to ${payload.dest_name || 'Destination'}`,
        source_name: payload.source_name,
        source_lat: payload.source_lat || 21.1959,
        source_lng: payload.source_lng || 72.7933,
        dest_name: payload.dest_name,
        dest_lat: payload.dest_lat || 21.1442,
        dest_lng: payload.dest_lng || 72.7758,
        total_distance_km: payload.total_distance_km || 4.5,
        estimated_duration_mins: payload.estimated_duration_mins || 65,
        city: payload.city || 'Surat',
        area: payload.area || '',
        status: payload.status || 'PLANNED', // 'PLANNED' | 'ACTIVE'
        safety_status: 'SAFE',
        started_at: payload.status === 'ACTIVE' ? new Date().toISOString() : null,
        notes: payload.notes || '',
        // Route chosen on the map (scheduled Vihars keep it for tracking/deviation on start).
        planned_route_polyline: payload.planned_route_polyline || null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };

      const { data, error } = await supabase
        .from('vihars')
        .insert(record)
        .select()
        .single();

      if (error) throw error;

      // Automatically initialize Sub-Vihar #1 and initial participant (Phase 12 & 13)
      try {
        const subViharPayload = {
          vihar_id: data.id,
          sub_vihar_number: 1,
          title: `Sub-Vihar 1: ${record.source_name || 'Origin'} → ${record.dest_name || 'Destination'}`,
          source_name: record.source_name,
          source_lat: record.source_lat,
          source_lng: record.source_lng,
          dest_name: record.dest_name,
          dest_lat: record.dest_lat,
          dest_lng: record.dest_lng,
          total_distance_km: record.total_distance_km,
          status: record.status === 'ACTIVE' ? 'ACTIVE' : 'PLANNED',
          started_at: record.started_at,
          notes: record.notes,
        };

        const { data: subData, error: subError } = await supabase
          .from('vihar_subsessions')
          .insert(subViharPayload)
          .select()
          .single();
        if (subError) throw subError;

        if (subData?.id) {
          const { error: participantError } = await supabase
            .from('vihar_participants')
            .insert({
            vihar_id: data.id,
            sub_vihar_id: subData.id,
            user_id: userId,
            role: 'LEAD_SEVAK',
            is_current_responsible: true,
            });
          if (participantError) throw participantError;
        }
      } catch (subErr) {
        console.warn('[ViharService] Sub-vihar auto-init error:', subErr);
        const { error: rollbackError } = await supabase
          .from('vihars')
          .delete()
          .eq('id', data.id);
        if (rollbackError) {
          console.warn('[ViharService] Vihar rollback error:', rollbackError);
        }
        return { data: null, error: subErr };
      }

      return { data, error: null };
    } catch (e) {
      console.warn('[ViharService] createVihar error:', e);
      return { data: null, error: e };
    }
  },

  /**
   * Fetch Active Vihar for a Sevak
   */
  async getActiveVihar(userId) {
    try {
      const ids = await this.myViharIds(userId);
      if (!ids.length) return { data: null, error: null };
      const { data, error } = await supabase
        .from('vihars')
        .select('*')
        .in('id', ids)
        .eq('status', 'ACTIVE')
        .order('started_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (error) throw error;
      return { data: data ? { ...data, is_creator: data.user_id === userId } : null, error: null };
    } catch (e) {
      console.warn('[ViharService] getActiveVihar error:', e);
      return { data: null, error: e };
    }
  },

  /**
   * Fetch Scheduled / Upcoming Vihars for a Sevak
   */
  async getScheduledVihars(userId) {
    try {
      const ids = await this.myViharIds(userId);
      if (!ids.length) return { data: [], error: null };
      const { data, error } = await supabase
        .from('vihars')
        .select('*')
        .in('id', ids)
        .eq('status', 'PLANNED')
        .order('created_at', { ascending: false });

      if (error) throw error;
      return {
        data: (data || []).map((v) => ({ ...v, is_creator: v.user_id === userId })),
        error: null,
      };
    } catch (e) {
      console.warn('[ViharService] getScheduledVihars error:', e);
      return { data: [], error: e };
    }
  },

  /**
   * Update a Vihar only while it is still scheduled
   */
  async updateScheduledVihar(userId, viharId, payload) {
    try {
      const { data, error } = await supabase
        .from('vihars')
        .update({
          title: payload.title,
          source_name: payload.source_name,
          source_lat: payload.source_lat,
          source_lng: payload.source_lng,
          dest_name: payload.dest_name,
          dest_lat: payload.dest_lat,
          dest_lng: payload.dest_lng,
          total_distance_km: payload.total_distance_km,
          estimated_duration_mins: payload.estimated_duration_mins,
          city: payload.city || 'Surat',
          area: payload.area || '',
          notes: payload.notes,
          ...(payload.planned_route_polyline !== undefined
            ? { planned_route_polyline: payload.planned_route_polyline || null }
            : {}),
          updated_at: new Date().toISOString(),
        })
        .eq('id', viharId)
        .eq('user_id', userId)
        .eq('status', 'PLANNED')
        .select()
        .single();

      if (error) throw error;
      return { data, error: null };
    } catch (e) {
      console.warn('[ViharService] updateScheduledVihar error:', e);
      return { data: null, error: e };
    }
  },

  /**
   * Transition a Scheduled Vihar to ACTIVE (database checks the 100 m start rule).
   * fix = { latitude, longitude, accuracy, fixTime, isMock }
   */
  async startScheduledVihar(viharId, fix) {
    try {
      const { data, error } = await supabase.rpc('start_scheduled_vihar', {
        p_vihar_id: viharId,
        p_device_lat: fix?.latitude ?? null,
        p_device_lng: fix?.longitude ?? null,
        p_accuracy: fix?.accuracy ?? null,
        p_fix_time: fix?.fixTime ?? null,
        p_is_mock: Boolean(fix?.isMock),
      });
      if (error) throw error;

      const { data: vihar, error: readError } = await supabase
        .from('vihars')
        .select('*')
        .eq('id', viharId)
        .single();
      if (readError) throw readError;
      return { data: { ...vihar, subvihar_id: data?.subvihar_id || null }, error: null };
    } catch (e) {
      console.warn('[ViharService] startScheduledVihar error:', e?.message || e);
      return { data: null, error: e };
    }
  },

  /**
   * End the Active Vihar (database checks the 100 m destination rule).
   * completionData = { fix, reason, total_distance_km }
   * Outside 100 m (or without a good GPS fix) a reason is required, else error REASON_REQUIRED.
   */
  async completeVihar(viharId, completionData = {}) {
    try {
      if (!viharId) throw new Error('Vihar ID is required to complete the Vihar');
      const fix = completionData.fix || null;
      const km = Number(completionData.total_distance_km);
      const { data, error } = await supabase.rpc('end_vihar', {
        p_vihar_id: viharId,
        p_device_lat: fix?.latitude ?? null,
        p_device_lng: fix?.longitude ?? null,
        p_accuracy: fix?.accuracy ?? null,
        p_fix_time: fix?.fixTime ?? null,
        p_is_mock: Boolean(fix?.isMock),
        p_reason: completionData.reason ? String(completionData.reason).trim() : null,
        p_total_distance_km: Number.isFinite(km) && km > 0 ? km : null,
      });
      if (error) throw error;
      return { data, error: null };
    } catch (e) {
      console.warn('[ViharService] completeVihar error:', e?.message || e);
      return { data: null, error: e };
    }
  },

  /**
   * Cancel Scheduled Vihar
   */
  async cancelScheduledVihar(viharId) {
    try {
      const { error } = await supabase
        .from('vihars')
        .update({
          status: 'CANCELLED',
          updated_at: new Date().toISOString(),
        })
        .eq('id', viharId);

      if (error) throw error;
      return { success: true };
    } catch (e) {
      console.warn('[ViharService] cancelScheduledVihar error:', e);
      return { success: false, error: e };
    }
  },

  /**
   * Fetch History of Completed/Past Vihars for a Sevak
   */
  async getViharHistory(userId) {
    try {
      const ids = await this.myViharIds(userId);
      if (!ids.length) return { data: [], error: null };
      const { data, error } = await supabase
        .from('vihars')
        .select('*')
        .in('id', ids)
        .order('created_at', { ascending: false });

      if (error) throw error;
      return {
        data: (data || []).map((v) => ({ ...v, is_creator: v.user_id === userId })),
        error: null,
      };
    } catch (e) {
      console.warn('[ViharService] getViharHistory error:', e);
      return { data: [], error: e };
    }
  },

  // ---------------------------------------------------------------------------
  // Group Vihar: one Vihar shared by several sevikas (invitations)
  // ---------------------------------------------------------------------------

  /**
   * Ids of every Vihar the sevika belongs to: created by her or joined by invitation.
   * Falls back to "created by her" if the group-vihar migration is not installed yet.
   */
  async myViharIds(userId) {
    const { data, error } = await supabase.rpc('my_vihar_ids');
    if (!error && Array.isArray(data)) {
      return data.map((row) => (typeof row === 'string' ? row : row?.my_vihar_ids || row?.id)).filter(Boolean);
    }
    const { data: own } = await supabase.from('vihars').select('id').eq('user_id', userId);
    return (own || []).map((row) => row.id);
  },

  /** Check mobile numbers. Each row: { phone, user_id, full_name, area, result: OK|NOT_REGISTERED|NOT_ACTIVE|SELF|INVALID } */
  async lookupSevaksByPhone(phones) {
    try {
      const { data, error } = await supabase.rpc('lookup_sevaks_by_phone', { p_phones: phones });
      if (error) throw error;
      return { data: data || [], error: null };
    } catch (e) {
      return { data: [], error: e };
    }
  },

  /** Send invitations. data.results: [{ phone, full_name, result: INVITED|ALREADY_INVITED|ALREADY_MEMBER|... }] */
  async inviteSevaks(viharId, phones) {
    try {
      const { data, error } = await supabase.rpc('invite_vihar_sevaks', {
        p_vihar_id: viharId,
        p_phones: phones,
      });
      if (error) throw error;
      return { data, error: null };
    } catch (e) {
      console.warn('[ViharService] inviteSevaks error:', e?.message || e);
      return { data: null, error: e };
    }
  },

  async getMyInvitations() {
    try {
      const { data, error } = await supabase.rpc('get_my_vihar_invitations');
      if (error) throw error;
      return { data: data || [], error: null };
    } catch (e) {
      return { data: [], error: e };
    }
  },

  async respondToInvitation(invitationId, accept) {
    try {
      const { data, error } = await supabase.rpc('respond_vihar_invitation', {
        p_invitation_id: invitationId,
        p_accept: Boolean(accept),
      });
      if (error) throw error;
      return { data, error: null };
    } catch (e) {
      return { data: null, error: e };
    }
  },

  async cancelInvitation(invitationId) {
    try {
      const { error } = await supabase.rpc('cancel_vihar_invitation', { p_invitation_id: invitationId });
      if (error) throw error;
      return { error: null };
    } catch (e) {
      return { error: e };
    }
  },

  async leaveVihar(viharId) {
    try {
      const { error } = await supabase.rpc('leave_vihar', { p_vihar_id: viharId });
      if (error) throw error;
      return { error: null };
    } catch (e) {
      return { error: e };
    }
  },

  // ---------------------------------------------------------------------------
  // Join by link / code (see 20261001_vihar_invite_links.sql)
  // ---------------------------------------------------------------------------

  async _rpc(name, args) {
    try {
      const { data, error } = await supabase.rpc(name, args);
      if (error) throw error;
      return { data, error: null };
    } catch (e) {
      return { data: null, error: e };
    }
  },

  /** New share code for a Vihar (turns any older code off). data: { code, expires_at, label } */
  createInviteLink(viharId) {
    return this._rpc('create_vihar_invite_link', { p_vihar_id: viharId });
  },

  /** Current live code or { code: null }. */
  getInviteLink(viharId) {
    return this._rpc('get_vihar_invite_link', { p_vihar_id: viharId });
  },

  revokeInviteLink(viharId) {
    return this._rpc('revoke_vihar_invite_link', { p_vihar_id: viharId });
  },

  /** data: { ok, error?, source_name, dest_name, notes, created_by_name, member_count, vihar_status, my_state } */
  previewInvite(code) {
    return this._rpc('preview_vihar_invite', { p_code: code });
  },

  /** data: { ok, status: 'REQUESTED' } or { ok: false, error } */
  requestJoinByCode(code) {
    return this._rpc('request_join_vihar_by_code', { p_code: code });
  },

  withdrawJoinRequest(invitationId) {
    return this._rpc('withdraw_vihar_join_request', { p_invitation_id: invitationId });
  },

  async getMyJoinRequests() {
    const { data, error } = await this._rpc('get_my_join_requests', {});
    return { data: Array.isArray(data) ? data : [], error };
  },

  /** A sevika of the Vihar approves (true) or declines (false) a join request. */
  respondJoinRequest(invitationId, approve) {
    return this._rpc('respond_vihar_join_request', { p_invitation_id: invitationId, p_approve: Boolean(approve) });
  },

  /** Team of a Vihar: [{ user_id, full_name, phone, member_status: CREATOR|JOINED|PENDING|REJECTED, is_creator, invitation_id }] */
  async getViharTeam(viharId) {
    try {
      const { data, error } = await supabase.rpc('get_vihar_team', { p_vihar_id: viharId });
      if (error) throw error;
      return { data: data || [], error: null };
    } catch (e) {
      return { data: [], error: e };
    }
  },

  /**
   * Fetch All Active Vihars for Admin Live Tracking
   */
  async getAllActiveVihars() {
    try {
      const { data, error } = await supabase
        .from('vihars')
        .select('*, profiles:user_id(full_name, phone, emergency_contact_phone, city, area), vihar_subsessions(id, sub_vihar_number, title, status), vihar_holds(id, reason, location_name, status, hold_start), vihar_live_state(battery, speed, network, lat, lng)')
        .eq('status', 'ACTIVE')
        .order('started_at', { ascending: false });

      if (error) {
        const { data: fallbackData } = await supabase
          .from('vihars')
          .select('*, profiles:user_id(full_name, phone, emergency_contact_phone, city, area), vihar_subsessions(id, sub_vihar_number, title, status)')
          .eq('status', 'ACTIVE')
          .order('started_at', { ascending: false });
        return { data: fallbackData || [], error: null };
      }
      return { data: data || [], error: null };
    } catch (e) {
      console.warn('[ViharService] getAllActiveVihars error:', e);
      return { data: [], error: e };
    }
  },

  /**
   * Fetch All Alerts & Emergencies for Admin Alerts Center
   */
  async getAllAlerts() {
    try {
      const { data, error } = await supabase
        .from('emergencies')
        .select('*, profiles:user_id(full_name, phone, city, area)')
        .order('triggered_at', { ascending: false });

      if (error) throw error;
      return { data: data || [], error: null };
    } catch (e) {
      console.warn('[ViharService] getAllAlerts error:', e);
      return { data: [], error: e };
    }
  },

  /**
   * Resolve an Emergency in Supabase (by Admin)
   */
  async resolveEmergency(emergencyId, resolutionNotes = 'Resolved by Administrator') {
    try {
      escalationService.clearTimers(emergencyId);

      const { data, error } = await supabase
        .from('emergencies')
        .update({
          status: 'RESOLVED',
          resolved_at: new Date().toISOString(),
          resolution_notes: resolutionNotes,
        })
        .eq('id', emergencyId)
        .select();

      if (error) throw error;
      return { data: data?.[0] || null, error: null };
    } catch (e) {
      console.warn('[ViharService] resolveEmergency error:', e);
      return { data: null, error: e };
    }
  },

  /**
   * Real Emergency SOS Trigger (Multi-Tier Women Safety Engine)
   * Inserts into `emergencies`, updates `vihars.safety_status` to 'EMERGENCY',
   * logs into `route_events` and `audit_logs`.
   */
  async triggerEmergencySOS({
    userId,
    viharId = null,
    latitude = null,
    longitude = null,
    batteryPercentage = null,
    triggerType = 'MANUAL_SOS', // 'MANUAL_SOS' | 'AUTOMATIC_DEVIATION' | 'STATIONARY_TIMEOUT' | 'FALL_DETECTED'
    notes = 'Immediate safety assistance requested during Vihar seva',
  }) {
    try {
      if (!userId) throw new Error('User ID is required to trigger emergency SOS');

      // 1. Insert into emergencies table
      const emergencyPayload = {
        user_id: userId,
        vihar_id: viharId || null,
        status: 'TRIGGERED',
        trigger_type: triggerType,
        // Never invent a location: null means "no GPS fix yet" (admins see the last live ping).
        latitude: Number.isFinite(Number(latitude)) && latitude !== null ? Number(latitude) : null,
        longitude: Number.isFinite(Number(longitude)) && longitude !== null ? Number(longitude) : null,
        battery_percentage: Number.isFinite(Number(batteryPercentage)) && batteryPercentage !== null ? Math.round(Number(batteryPercentage)) : null,
        resolution_notes: notes,
        triggered_at: new Date().toISOString(),
      };

      const { data: emergencyData, error: emergencyError } = await supabase
        .from('emergencies')
        .insert(emergencyPayload)
        .select()
        .single();

      if (emergencyError) throw emergencyError;

      // 2. If active vihar exists, elevate its safety status to EMERGENCY
      if (viharId) {
        await supabase
          .from('vihars')
          .update({
            safety_status: 'EMERGENCY',
            updated_at: new Date().toISOString(),
          })
          .eq('id', viharId);

        // 3. Log into route_events
        await supabase.from('route_events').insert({
          vihar_id: viharId,
          event_type: 'DEVIATION_LEVEL_2',
          severity: 'CRITICAL',
          message: `CRITICAL ALERT: ${triggerType} broadcast at (${latitude.toFixed(4)}, ${longitude.toFixed(4)})`,
          latitude: latitude,
          longitude: longitude,
          metadata: { battery: batteryPercentage, notes: notes },
        });
      }

      // 4. Log into audit_logs for governance
      try {
        await supabase.from('audit_logs').insert({
          actor_id: userId,
          action: 'EMERGENCY_SOS_TRIGGERED',
          entity: 'emergencies',
          entity_id: emergencyData.id,
          details: {
            latitude,
            longitude,
            triggerType,
            viharId,
          },
        });
      } catch (auditErr) {
        // Non-fatal
      }

      // 5. Initiate Multi-Admin Escalation Engine (Phase 22)
      try {
        escalationService.initiateEscalation(emergencyData.id);
      } catch (escErr) {
        console.warn('[ViharService] Escalation initiate warning:', escErr);
      }

      return { data: emergencyData, error: null };
    } catch (e) {
      console.warn('[ViharService] triggerEmergencySOS error:', e);
      return { data: null, error: e };
    }
  },

  /**
   * Cancel or Disarm Emergency by Sevak (e.g. False Alarm or Safe Recovery)
   */
  async cancelEmergencyBySevak(emergencyId, viharId = null, reason = 'False Alarm - Sevika & Sadhviji Safe') {
    try {
      escalationService.clearTimers(emergencyId);

      const { data, error } = await supabase
        .from('emergencies')
        .update({
          status: 'FALSE_ALARM',
          resolved_at: new Date().toISOString(),
          resolution_notes: reason,
        })
        .eq('id', emergencyId)
        .select();

      if (error) throw error;

      if (viharId) {
        await supabase
          .from('vihars')
          .update({
            safety_status: 'SAFE',
            updated_at: new Date().toISOString(),
          })
          .eq('id', viharId);

        await supabase.from('route_events').insert({
          vihar_id: viharId,
          event_type: 'ROUTE_RECOVERED',
          severity: 'INFO',
          message: `Emergency SOS cancelled by Sevak: ${reason}`,
        });
      }

      return { data: data?.[0] || null, error: null };
    } catch (e) {
      console.warn('[ViharService] cancelEmergencyBySevak error:', e);
      return { data: null, error: e };
    }
  },

  /**
   * Record Real-Time GPS Telemetry Ping in `vihar_locations`
   */
  async recordLocationPing({
    viharId,
    subViharId = null,
    userId,
    latitude,
    longitude,
    speedKmh = 4.0,
    heading = 0.0,
    accuracyMeters = 5.0,
    batteryPercentage = 90,
    networkStatus = 'ONLINE',
  }) {
    try {
      if (!viharId || !userId) return { error: 'Missing viharId or userId' };

      const pingPayload = {
        vihar_id: viharId,
        user_id: userId,
        latitude,
        longitude,
        speed_kmh: speedKmh,
        heading,
        accuracy_meters: accuracyMeters,
        battery_percentage: batteryPercentage,
        network_status: networkStatus,
        recorded_at: new Date().toISOString(),
        synced_at: new Date().toISOString(),
      };

      if (subViharId) {
        pingPayload.sub_vihar_id = subViharId;
      }

      const { data, error } = await supabase
        .from('vihar_locations')
        .insert(pingPayload);

      return { data, error };
    } catch (e) {
      console.warn('[ViharService] recordLocationPing error:', e);
      return { error: e };
    }
  },

  /**
   * Submit Safety Heartbeat Check-In (Dead-Man's Periodic Check)
   */
  async submitSafetyCheckResponse({
    viharId,
    userId,
    userResponse = 'SAFE', // 'SAFE' | 'HELP'
  }) {
    try {
      const { data, error } = await supabase
        .from('safety_checks')
        .insert({
          vihar_id: viharId,
          user_id: userId,
          prompt_sent_at: new Date().toISOString(),
          user_response: userResponse,
          responded_at: new Date().toISOString(),
          status: 'COMPLETED',
        });

      return { data, error };
    } catch (e) {
      console.warn('[ViharService] submitSafetyCheckResponse error:', e);
      return { error: e };
    }
  },
};
