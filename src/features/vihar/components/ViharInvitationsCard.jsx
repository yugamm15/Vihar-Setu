import React, { useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { colors } from '../../../core/theme/colors';
import { borderRadius, spacing, shadows } from '../../../core/theme/spacing';
import { useViharStore } from '../hooks/useViharStore';
import { useAuthStore } from '../../auth/hooks/useAuthStore';

const pick = (notes, label) => {
  const m = new RegExp(`${label}:\\s*([^|]+)`).exec(notes || '');
  return m ? m[1].trim() : '';
};

/**
 * Pending Vihar Seva invitations for this sevika, with Accept / Reject.
 * Renders nothing when there are none.
 */
export const ViharInvitationsCard = ({ style }) => {
  const invitations = useViharStore((s) => s.invitations);
  const respondToInvitation = useViharStore((s) => s.respondToInvitation);
  const userId = useAuthStore((s) => s.user?.id);
  const [busyId, setBusyId] = useState(null);

  if (!invitations?.length) return null;

  const answer = async (inv, accept) => {
    setBusyId(inv.invitation_id);
    const { ok, error } = await respondToInvitation(userId, inv.invitation_id, accept);
    setBusyId(null);
    if (!ok) {
      Alert.alert('Invitation', error);
      return;
    }
    if (accept) {
      Alert.alert(
        'Jai Jinendra',
        inv.vihar_status === 'ACTIVE'
          ? 'You joined the Vihar. It is already running, so your GPS tracking and safety alerts are now on.'
          : 'You joined the Vihar. It is now in your scheduled Vihars. Any sevika of the group can start it at the starting point.'
      );
    }
  };

  const confirmReject = (inv) =>
    Alert.alert('Reject invitation?', `${inv.invited_by_name} will be told that you are not joining.`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Reject', style: 'destructive', onPress: () => answer(inv, false) },
    ]);

  return (
    <View style={[styles.card, shadows.subtle, style]}>
      <Text style={styles.header}>📩 Vihar Seva Invitations ({invitations.length})</Text>
      {invitations.map((inv) => {
        const date = pick(inv.notes, 'Date');
        const time = pick(inv.notes, 'Time');
        const busy = busyId === inv.invitation_id;
        return (
          <View key={inv.invitation_id} style={styles.item}>
            <Text style={styles.from}>
              <Text style={styles.bold}>{inv.invited_by_name}</Text> invited you
              {inv.vihar_status === 'ACTIVE' ? <Text style={styles.live}>  ● Running now</Text> : null}
            </Text>
            <Text style={styles.route}>
              {inv.source_name || 'Start'} → {inv.dest_name || 'Destination'}
            </Text>
            <Text style={styles.meta}>
              {[date, time, inv.total_distance_km ? `${Number(inv.total_distance_km).toFixed(1)} km` : '']
                .filter(Boolean)
                .join(' · ')}
            </Text>
            <View style={styles.buttons}>
              <TouchableOpacity
                style={[styles.btn, styles.reject]}
                onPress={() => confirmReject(inv)}
                disabled={busy}
              >
                <Text style={styles.rejectText}>Reject</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.btn, styles.accept]}
                onPress={() => answer(inv, true)}
                disabled={busy}
              >
                {busy ? <ActivityIndicator color={colors.white} size="small" /> : <Text style={styles.acceptText}>Accept</Text>}
              </TouchableOpacity>
            </View>
          </View>
        );
      })}
    </View>
  );
};

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.white,
    borderRadius: borderRadius.lg,
    borderWidth: 1.5,
    borderColor: colors.gold,
    padding: spacing.lg,
    marginBottom: spacing.lg,
  },
  header: { fontSize: 15, fontWeight: '800', color: colors.deepMaroon, marginBottom: spacing.sm },
  item: { borderTopWidth: 1, borderTopColor: colors.cardBorder, paddingTop: spacing.md, marginTop: spacing.sm },
  from: { fontSize: 13, color: colors.textSecondary },
  bold: { fontWeight: '700', color: colors.textPrimary },
  live: { color: colors.statusSafe, fontWeight: '700' },
  route: { fontSize: 15, fontWeight: '700', color: colors.textPrimary, marginTop: 4 },
  meta: { fontSize: 12, color: colors.textMuted, marginTop: 2 },
  buttons: { flexDirection: 'row', marginTop: spacing.md },
  btn: {
    flex: 1,
    borderRadius: borderRadius.md,
    paddingVertical: spacing.sm + 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  reject: { borderWidth: 1.5, borderColor: colors.textMuted, marginRight: spacing.sm },
  rejectText: { color: colors.textSecondary, fontWeight: '700' },
  accept: { backgroundColor: colors.deepMaroon },
  acceptText: { color: colors.white, fontWeight: '800' },
});
