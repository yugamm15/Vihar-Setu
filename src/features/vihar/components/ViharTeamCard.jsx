import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Alert, Share, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { colors } from '../../../core/theme/colors';
import { borderRadius, spacing } from '../../../core/theme/spacing';
import { viharService } from '../services/viharService';
import { useViharStore } from '../hooks/useViharStore';
import { useAuthStore } from '../../auth/hooks/useAuthStore';
import { SevikaInviteInput, describeInviteResults } from './SevikaInviteInput';
import { useNotificationStore } from '../../notifications/hooks/useNotificationStore';
import { buildInviteMessage } from '../services/inviteLink';
import { cleanServerError } from '../services/gpsGate';

const STATUS_LABEL = {
  CREATOR: { text: 'Created', color: colors.deepMaroon },
  JOINED: { text: 'Joined', color: colors.statusSafe },
  PENDING: { text: 'Invited', color: colors.statusWarning },
  REQUESTED: { text: 'Wants to join', color: colors.statusWarning },
  REJECTED: { text: 'Declined', color: colors.textMuted },
};

/**
 * Sevikas of a group Vihar: who created it, who joined, who is still invited.
 * Any sevika of the group can invite more. A joined sevika (not the creator) can leave.
 */
export const ViharTeamCard = ({ vihar, compact = false }) => {
  const userId = useAuthStore((s) => s.user?.id);
  const inviteSevikas = useViharStore((s) => s.inviteSevikas);
  const leaveGroupVihar = useViharStore((s) => s.leaveGroupVihar);
  const [team, setTeam] = useState([]);
  const [loading, setLoading] = useState(false);
  const [showInvite, setShowInvite] = useState(false);
  const [newSevikas, setNewSevikas] = useState([]);
  const [sending, setSending] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [linkCode, setLinkCode] = useState(null);
  const [answeringId, setAnsweringId] = useState(null);
  const latestNotificationId = useNotificationStore((s) => s.notifications?.[0]?.id);

  const viharId = vihar?.id;
  const isCreator = vihar ? vihar.user_id === userId : false;
  const canInvite = vihar && ['PLANNED', 'ACTIVE'].includes(vihar.status);

  const loadTeam = useCallback(async () => {
    if (!viharId) return;
    setLoading(true);
    const [{ data }, link] = await Promise.all([
      viharService.getViharTeam(viharId),
      viharService.getInviteLink(viharId),
    ]);
    setTeam(data || []);
    setLinkCode(link?.data?.code || null);
    setLoading(false);
  }, [viharId]);

  // Reload on open and when a notification arrives (join request, someone joined/left).
  useEffect(() => {
    loadTeam();
  }, [loadTeam, latestNotificationId]);

  /** Make (or reuse) the share code and open WhatsApp / any app with the invite text. */
  const shareLink = async () => {
    setSharing(true);
    let code = linkCode;
    if (!code) {
      const { data, error } = await viharService.createInviteLink(viharId);
      if (error || !data?.code) {
        setSharing(false);
        Alert.alert('Could not create the link', cleanServerError(error, 'Please try again.'));
        return;
      }
      code = data.code;
      setLinkCode(code);
    }
    setSharing(false);
    try {
      await Share.share({ message: buildInviteMessage({ code, vihar }) });
    } catch (e) {
      // user closed the share sheet
    }
  };

  const stopLink = () =>
    Alert.alert(
      'Stop the invite link?',
      'The shared link and code will stop working at once. Requests already sent still wait for approval. You can share a new link any time.',
      [
        { text: 'Keep link', style: 'cancel' },
        {
          text: 'Stop link',
          style: 'destructive',
          onPress: async () => {
            const { error } = await viharService.revokeInviteLink(viharId);
            if (error) Alert.alert('Could not stop the link', cleanServerError(error, 'Please try again.'));
            loadTeam();
          },
        },
      ]
    );

  const answerRequest = async (member, approve) => {
    setAnsweringId(member.invitation_id);
    const { error } = await viharService.respondJoinRequest(member.invitation_id, approve);
    setAnsweringId(null);
    if (error) Alert.alert('Could not answer', cleanServerError(error, 'Please try again.'));
    loadTeam();
  };

  const confirmRequest = (member, approve) =>
    Alert.alert(
      approve ? 'Approve join request?' : 'Decline join request?',
      approve
        ? `${member.full_name || 'This sevika'} (${member.phone || 'no number'}) will join this Vihar and share live location with the group. Approve only if you know her.`
        : `${member.full_name || 'This sevika'} will be told that her request was declined.`,
      [
        { text: 'Back', style: 'cancel' },
        { text: approve ? 'Approve' : 'Decline', style: approve ? 'default' : 'destructive', onPress: () => answerRequest(member, approve) },
      ]
    );

  const sendInvites = async () => {
    if (!newSevikas.length) return;
    setSending(true);
    const result = await inviteSevikas(viharId, newSevikas.map((s) => s.phone));
    setSending(false);
    Alert.alert(result?.error ? 'Invitations not sent' : 'Invitations sent', describeInviteResults(result).trim());
    if (!result?.error) {
      setNewSevikas([]);
      setShowInvite(false);
      loadTeam();
    }
  };

  const cancelInvite = (member) =>
    Alert.alert('Cancel invitation?', `${member.full_name || 'This sevika'} will no longer be able to join.`, [
      { text: 'No', style: 'cancel' },
      {
        text: 'Cancel invitation',
        style: 'destructive',
        onPress: async () => {
          await viharService.cancelInvitation(member.invitation_id);
          loadTeam();
        },
      },
    ]);

  const leave = () =>
    Alert.alert(
      'Leave this Vihar?',
      vihar?.status === 'ACTIVE'
        ? 'Your GPS tracking for this Vihar will stop. The other sevikas continue.'
        : 'It will be removed from your schedule. The creator will be told.',
      [
        { text: 'Stay', style: 'cancel' },
        {
          text: 'Leave',
          style: 'destructive',
          onPress: async () => {
            const { ok, error } = await leaveGroupVihar(userId, viharId);
            if (!ok) Alert.alert('Could not leave', error);
          },
        },
      ]
    );

  if (!viharId) return null;
  const requests = canInvite ? team.filter((m) => m.member_status === 'REQUESTED') : [];
  const members = team.filter(
    (m) => m.member_status !== 'REQUESTED' && (m.member_status !== 'REJECTED' || isCreator)
  );

  return (
    <View style={[styles.card, compact && styles.compact]}>
      <View style={styles.headerRow}>
        <Text style={styles.header}>👥 Sevikas in this Vihar</Text>
        {loading ? <ActivityIndicator size="small" color={colors.deepMaroon} /> : null}
      </View>

      <View style={styles.chips}>
        {members.map((m) => {
          const label = STATUS_LABEL[m.member_status] || STATUS_LABEL.JOINED;
          const isMe = m.user_id === userId;
          return (
            <TouchableOpacity
              key={`${m.user_id}-${m.member_status}`}
              style={styles.chip}
              disabled={m.member_status !== 'PENDING'}
              onLongPress={() => cancelInvite(m)}
              onPress={() => cancelInvite(m)}
            >
              <Text style={styles.chipName}>{isMe ? 'You' : m.full_name || 'Sevika'}</Text>
              <Text style={[styles.chipStatus, { color: label.color }]}>{label.text}</Text>
            </TouchableOpacity>
          );
        })}
        {!members.length && !loading ? <Text style={styles.empty}>Only you</Text> : null}
      </View>

      {requests.length ? (
        <View style={styles.requests}>
          <Text style={styles.requestsTitle}>🔔 Asked to join ({requests.length})</Text>
          {requests.map((m) => (
            <View key={m.invitation_id} style={styles.requestRow}>
              <View style={{ flex: 1 }}>
                <Text style={styles.chipName}>{m.full_name || 'Sevika'}</Text>
                <Text style={styles.requestPhone}>{m.phone || ''}</Text>
              </View>
              {answeringId === m.invitation_id ? (
                <ActivityIndicator size="small" color={colors.deepMaroon} />
              ) : (
                <>
                  <TouchableOpacity style={styles.declineBtn} onPress={() => confirmRequest(m, false)}>
                    <Text style={styles.declineText}>Decline</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.approveBtn} onPress={() => confirmRequest(m, true)}>
                    <Text style={styles.approveText}>Approve</Text>
                  </TouchableOpacity>
                </>
              )}
            </View>
          ))}
        </View>
      ) : null}

      {canInvite && showInvite ? (
        <>
          <SevikaInviteInput
            value={newSevikas}
            onChange={setNewSevikas}
            title="Invite more sevikas"
            hint="Only registered sevikas can be invited."
          />
          <View style={styles.row}>
            <TouchableOpacity style={styles.linkBtn} onPress={() => { setShowInvite(false); setNewSevikas([]); }}>
              <Text style={styles.linkText}>Close</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.sendBtn, (!newSevikas.length || sending) && styles.disabled]}
              onPress={sendInvites}
              disabled={!newSevikas.length || sending}
            >
              {sending ? <ActivityIndicator color={colors.white} size="small" /> : <Text style={styles.sendText}>Send Invitations</Text>}
            </TouchableOpacity>
          </View>
        </>
      ) : null}

      {canInvite ? (
        <View style={styles.shareRow}>
          <TouchableOpacity style={styles.shareBtn} onPress={shareLink} disabled={sharing}>
            {sharing ? (
              <ActivityIndicator color={colors.white} size="small" />
            ) : (
              <Text style={styles.shareText}>📤 Share invite link</Text>
            )}
          </TouchableOpacity>
          {linkCode ? (
            <TouchableOpacity style={styles.linkBtn} onPress={stopLink}>
              <Text style={[styles.linkText, styles.leaveText]}>Stop link</Text>
            </TouchableOpacity>
          ) : null}
        </View>
      ) : null}
      {canInvite && linkCode ? <Text style={styles.codeHint}>Code: {linkCode} · works until the Vihar ends (max 48 h)</Text> : null}

      <View style={styles.row}>
        {canInvite && !showInvite ? (
          <TouchableOpacity style={styles.linkBtn} onPress={() => setShowInvite(true)}>
            <Text style={styles.linkText}>+ Invite by mobile number</Text>
          </TouchableOpacity>
        ) : <View />}
        {!isCreator && canInvite ? (
          <TouchableOpacity style={styles.linkBtn} onPress={leave}>
            <Text style={[styles.linkText, styles.leaveText]}>Leave Vihar</Text>
          </TouchableOpacity>
        ) : null}
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.surfaceSecondary,
    borderRadius: borderRadius.md,
    padding: spacing.md,
    marginTop: spacing.md,
  },
  compact: { marginTop: spacing.sm, padding: spacing.sm },
  headerRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  header: { fontSize: 13, fontWeight: '700', color: colors.textPrimary },
  chips: { flexDirection: 'row', flexWrap: 'wrap', marginTop: spacing.sm },
  chip: {
    backgroundColor: colors.white,
    borderRadius: borderRadius.md,
    borderWidth: 1,
    borderColor: colors.cardBorder,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: spacing.xs,
    marginRight: spacing.xs + 2,
    marginBottom: spacing.xs + 2,
  },
  chipName: { fontSize: 13, fontWeight: '600', color: colors.textPrimary },
  chipStatus: { fontSize: 11, fontWeight: '700' },
  empty: { fontSize: 12, color: colors.textMuted },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: spacing.xs },
  linkBtn: { paddingVertical: spacing.xs + 2 },
  linkText: { color: colors.deepMaroon, fontWeight: '700', fontSize: 13 },
  leaveText: { color: colors.emergency },
  sendBtn: {
    backgroundColor: colors.deepMaroon,
    borderRadius: borderRadius.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    marginTop: spacing.sm,
  },
  sendText: { color: colors.white, fontWeight: '700', fontSize: 13 },
  disabled: { opacity: 0.5 },
  requests: {
    backgroundColor: colors.white,
    borderRadius: borderRadius.md,
    borderWidth: 1.5,
    borderColor: colors.statusWarning,
    padding: spacing.sm,
    marginTop: spacing.sm,
  },
  requestsTitle: { fontSize: 13, fontWeight: '800', color: colors.textPrimary, marginBottom: spacing.xs },
  requestRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: spacing.xs },
  requestPhone: { fontSize: 11, color: colors.textMuted },
  approveBtn: {
    backgroundColor: colors.statusSafe,
    borderRadius: borderRadius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
    marginLeft: spacing.xs,
  },
  approveText: { color: colors.white, fontWeight: '800', fontSize: 12 },
  declineBtn: {
    borderWidth: 1,
    borderColor: colors.textMuted,
    borderRadius: borderRadius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
  },
  declineText: { color: colors.textSecondary, fontWeight: '700', fontSize: 12 },
  shareRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: spacing.sm },
  shareBtn: {
    backgroundColor: colors.deepMaroon,
    borderRadius: borderRadius.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    minWidth: 170,
    alignItems: 'center',
  },
  shareText: { color: colors.white, fontWeight: '800', fontSize: 13 },
  codeHint: { fontSize: 11, color: colors.textMuted, marginTop: spacing.xs },
});
