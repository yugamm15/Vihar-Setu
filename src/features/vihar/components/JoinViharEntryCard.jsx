import React, { useEffect } from 'react';
import { Alert, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { colors } from '../../../core/theme/colors';
import { borderRadius, spacing } from '../../../core/theme/spacing';
import { useJoinViharStore } from '../hooks/useJoinViharStore';
import { useNotificationStore } from '../../notifications/hooks/useNotificationStore';

/** "Join with code" button + this sevika's join requests that still wait for approval. */
export const JoinViharEntryCard = ({ style }) => {
  const open = useJoinViharStore((s) => s.open);
  const joinRequests = useJoinViharStore((s) => s.joinRequests);
  const loadJoinRequests = useJoinViharStore((s) => s.loadJoinRequests);
  const withdraw = useJoinViharStore((s) => s.withdraw);
  const latestNotificationId = useNotificationStore((s) => s.notifications?.[0]?.id);

  // Reload on open and whenever a notification arrives (approved / declined).
  useEffect(() => {
    loadJoinRequests();
  }, [loadJoinRequests, latestNotificationId]);

  const confirmWithdraw = (req) =>
    Alert.alert('Cancel your request?', `${req.source_name || 'Start'} → ${req.dest_name || 'Destination'}`, [
      { text: 'Keep', style: 'cancel' },
      { text: 'Cancel request', style: 'destructive', onPress: () => withdraw(req.invitation_id) },
    ]);

  return (
    <View style={[styles.card, style]}>
      <TouchableOpacity style={styles.joinBtn} onPress={() => open('', false)}>
        <Text style={styles.joinText}>🔗 Join a Vihar with code</Text>
      </TouchableOpacity>
      {joinRequests.map((req) => (
        <View key={req.invitation_id} style={styles.request}>
          <View style={{ flex: 1 }}>
            <Text style={styles.route}>
              {req.source_name || 'Start'} → {req.dest_name || 'Destination'}
            </Text>
            <Text style={styles.waiting}>⏳ Waiting for approval</Text>
          </View>
          <TouchableOpacity onPress={() => confirmWithdraw(req)}>
            <Text style={styles.cancel}>Cancel</Text>
          </TouchableOpacity>
        </View>
      ))}
    </View>
  );
};

const styles = StyleSheet.create({
  card: { marginBottom: spacing.lg },
  joinBtn: {
    borderWidth: 1.5,
    borderColor: colors.deepMaroon,
    borderStyle: 'dashed',
    borderRadius: borderRadius.md,
    paddingVertical: spacing.sm + 4,
    alignItems: 'center',
    backgroundColor: colors.white,
  },
  joinText: { color: colors.deepMaroon, fontWeight: '800', fontSize: 14 },
  request: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.surfaceSecondary,
    borderRadius: borderRadius.md,
    padding: spacing.md,
    marginTop: spacing.sm,
  },
  route: { fontSize: 14, fontWeight: '700', color: colors.textPrimary },
  waiting: { fontSize: 12, color: colors.statusWarning, fontWeight: '700', marginTop: 2 },
  cancel: { color: colors.emergency, fontWeight: '700', paddingLeft: spacing.md },
});
