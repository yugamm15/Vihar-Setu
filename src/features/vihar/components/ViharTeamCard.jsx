import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { colors } from '../../../core/theme/colors';
import { borderRadius, spacing } from '../../../core/theme/spacing';
import { viharService } from '../services/viharService';
import { useViharStore } from '../hooks/useViharStore';
import { useAuthStore } from '../../auth/hooks/useAuthStore';
import { SevikaInviteInput, describeInviteResults } from './SevikaInviteInput';

const STATUS_LABEL = {
  CREATOR: { text: 'Created', color: colors.deepMaroon },
  JOINED: { text: 'Joined', color: colors.statusSafe },
  PENDING: { text: 'Invited', color: colors.statusWarning },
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

  const viharId = vihar?.id;
  const isCreator = vihar ? vihar.user_id === userId : false;
  const canInvite = vihar && ['PLANNED', 'ACTIVE'].includes(vihar.status);

  const loadTeam = useCallback(async () => {
    if (!viharId) return;
    setLoading(true);
    const { data } = await viharService.getViharTeam(viharId);
    setTeam(data || []);
    setLoading(false);
  }, [viharId]);

  useEffect(() => {
    loadTeam();
  }, [loadTeam]);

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
  const members = team.filter((m) => m.member_status !== 'REJECTED' || isCreator);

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

      <View style={styles.row}>
        {canInvite && !showInvite ? (
          <TouchableOpacity style={styles.linkBtn} onPress={() => setShowInvite(true)}>
            <Text style={styles.linkText}>+ Invite sevika</Text>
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
});
