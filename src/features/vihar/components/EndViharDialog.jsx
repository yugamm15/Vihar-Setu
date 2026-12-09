import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { colors } from '../../../core/theme/colors';
import { borderRadius, spacing, shadows } from '../../../core/theme/spacing';
import { useViharStore } from '../hooks/useViharStore';
import { useKeyboardAvoidance } from '../../../shared/hooks/useKeyboardHeight';
import { GATE_MAX_ACCURACY_M, GATE_RADIUS_M, checkGate, getFreshFix } from '../services/gpsGate';

const MIN_REASON_LENGTH = 5;
const QUICK_REASONS = [
  'Sadhviji Bhagwant decided to stop here',
  'Destination changed on the way',
  'Health or safety issue',
  'GPS not working at destination',
];

/**
 * End Vihar with the 100 m destination rule.
 *  - Within 100 m of the destination → normal "Confirm & Complete".
 *  - Farther away, or location not confirmed → a reason must be written before ending.
 * The database (end_vihar) applies the same rule and informs admins about early endings.
 */
export const EndViharDialog = ({ visible, vihar, totalDistanceKm, onCancel, onEnded, onSubmitting }) => {
  const completeActiveVihar = useViharStore((s) => s.completeActiveVihar);
  const scrollRef = useRef(null);
  const dialogKeyboard = useKeyboardAvoidance({ scrollRef });

  const [phase, setPhase] = useState('LOCATING'); // LOCATING | AT_DESTINATION | OUTSIDE
  const [fix, setFix] = useState(null);
  const [gate, setGate] = useState(null);
  const [locationError, setLocationError] = useState('');
  const [reason, setReason] = useState('');
  const [submitError, setSubmitError] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const checkSeq = useRef(0);

  const checkLocation = useCallback(async () => {
    const seq = ++checkSeq.current;
    setPhase('LOCATING');
    setLocationError('');
    setSubmitError('');
    try {
      const nextFix = await getFreshFix();
      if (seq !== checkSeq.current) return;
      const nextGate = checkGate(nextFix, vihar?.dest_lat, vihar?.dest_lng);
      setFix(nextFix);
      setGate(nextGate);
      setPhase(nextGate.within ? 'AT_DESTINATION' : 'OUTSIDE');
    } catch (e) {
      if (seq !== checkSeq.current) return;
      setFix(null);
      setGate(null);
      setLocationError(e.message);
      setPhase('OUTSIDE');
    }
  }, [vihar?.dest_lat, vihar?.dest_lng]);

  useEffect(() => {
    if (visible) {
      setReason('');
      setIsSubmitting(false);
      checkLocation();
    } else {
      checkSeq.current += 1; // ignore a GPS answer that arrives after closing
    }
  }, [visible, checkLocation]);

  const reasonOk = reason.trim().length >= MIN_REASON_LENGTH;
  const canSubmit = !isSubmitting && (phase === 'AT_DESTINATION' || (phase === 'OUTSIDE' && reasonOk));

  const handleSubmit = async () => {
    if (!canSubmit || !vihar?.id) return;
    setIsSubmitting(true);
    setSubmitError('');
    onSubmitting?.(true);
    const ok = await completeActiveVihar(vihar.id, {
      fix,
      reason: phase === 'OUTSIDE' ? reason.trim() : null,
      total_distance_km: totalDistanceKm,
    });
    if (!ok) {
      const state = useViharStore.getState();
      onSubmitting?.(false);
      setIsSubmitting(false);
      setSubmitError(state.error || 'Could not end the Vihar. Check your internet and try again.');
      if (state.endReasonRequired) setPhase('OUTSIDE');
      return;
    }
    setIsSubmitting(false);
    onEnded?.({ endedOutside: phase === 'OUTSIDE', reason: phase === 'OUTSIDE' ? reason.trim() : null });
  };

  const distanceText = gate?.distanceMeters != null ? `${Math.round(gate.distanceMeters)} m` : null;

  let outsideMessage = '';
  if (phase === 'OUTSIDE') {
    if (locationError) {
      outsideMessage = `${locationError} Your location at the destination could not be confirmed.`;
    } else if (gate?.reason === 'POOR_ACCURACY') {
      outsideMessage = `GPS accuracy is ±${Math.round(fix?.accuracy || 0)} m (needs ±${GATE_MAX_ACCURACY_M} m), so your arrival could not be confirmed${distanceText ? ` (about ${distanceText} from the destination)` : ''}.`;
    } else if (gate?.reason === 'MOCK') {
      outsideMessage = 'A fake GPS app is on, so your arrival could not be confirmed.';
    } else if (gate?.reason === 'NO_TARGET') {
      outsideMessage = 'This Vihar has no destination location saved.';
    } else {
      outsideMessage = `You are ${distanceText} from the destination (${vihar?.dest_name || 'Upashray'}). A normal end is allowed only within ${GATE_RADIUS_M} m.`;
    }
  }

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={isSubmitting ? undefined : onCancel}>
      <KeyboardAvoidingView
        style={[styles.overlay, { paddingBottom: dialogKeyboard.bottomInset }]}
        onLayout={dialogKeyboard.onLayout}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <View
          style={[
            styles.card,
            shadows.prominent,
            dialogKeyboard.keyboardVisible && dialogKeyboard.availableHeight > 0
              ? { maxHeight: dialogKeyboard.availableHeight - 16 }
              : null,
          ]}
        >
          <ScrollView
            ref={scrollRef}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={styles.content}
          >
            <Text style={styles.title}>Complete Vihar Seva</Text>

            {phase === 'LOCATING' ? (
              <View style={styles.center}>
                <ActivityIndicator size="large" color={colors.deepMaroon} />
                <Text style={styles.body}>Checking that you are at the destination…</Text>
              </View>
            ) : null}

            {phase === 'AT_DESTINATION' ? (
              <>
                <View style={[styles.badge, styles.badgeSafe]}>
                  <Text style={styles.badgeSafeText}>
                    ✓ At destination{distanceText ? ` (${distanceText} away)` : ''}
                  </Text>
                </View>
                <Text style={styles.body}>
                  Have all Poojya Sadhviji Bhagwants and Sevikas safely reached{' '}
                  {vihar?.dest_name || 'the destination Upashray'}?
                </Text>
              </>
            ) : null}

            {phase === 'OUTSIDE' ? (
              <>
                <View style={[styles.badge, styles.badgeWarn]}>
                  <Text style={styles.badgeWarnText}>
                    ⚠ Not at destination{distanceText && !locationError ? ` (${distanceText})` : ''}
                  </Text>
                </View>
                <Text style={styles.body}>{outsideMessage}</Text>
                <Text style={styles.label}>
                  Reason for ending here <Text style={styles.required}>(required)</Text>
                </Text>
                <View style={styles.chips}>
                  {QUICK_REASONS.map((r) => (
                    <TouchableOpacity
                      key={r}
                      style={[styles.chip, reason === r && styles.chipActive]}
                      onPress={() => setReason(r)}
                      disabled={isSubmitting}
                    >
                      <Text style={[styles.chipText, reason === r && styles.chipTextActive]}>{r}</Text>
                    </TouchableOpacity>
                  ))}
                </View>
                <TextInput
                  style={styles.input}
                  value={reason}
                  onChangeText={setReason}
                  placeholder="Write the reason (at least 5 letters)"
                  placeholderTextColor={colors.textMuted}
                  multiline
                  maxLength={300}
                  editable={!isSubmitting}
                />
                <Text style={styles.hint}>Your Vihar Admin and Super Admin will see this reason.</Text>
              </>
            ) : null}

            {submitError ? <Text style={styles.error}>{submitError}</Text> : null}

            <View style={styles.buttons}>
              <TouchableOpacity
                style={[styles.primaryBtn, phase === 'OUTSIDE' && styles.warnBtn, !canSubmit && styles.btnDisabled]}
                onPress={handleSubmit}
                disabled={!canSubmit}
                activeOpacity={0.85}
              >
                {isSubmitting ? (
                  <ActivityIndicator color={colors.white} />
                ) : (
                  <Text style={styles.primaryBtnText}>
                    {phase === 'OUTSIDE' ? 'End Vihar with Reason' : 'Confirm & Complete'}
                  </Text>
                )}
              </TouchableOpacity>

              {phase === 'OUTSIDE' ? (
                <TouchableOpacity style={styles.outlineBtn} onPress={checkLocation} disabled={isSubmitting}>
                  <Text style={styles.outlineBtnText}>📍 Check Location Again</Text>
                </TouchableOpacity>
              ) : null}

              <TouchableOpacity style={styles.textBtn} onPress={onCancel} disabled={isSubmitting}>
                <Text style={styles.textBtnText}>Continue Vihar</Text>
              </TouchableOpacity>
            </View>
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
};

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.55)',
    justifyContent: 'center',
    padding: spacing.lg,
  },
  card: {
    backgroundColor: colors.white,
    borderRadius: borderRadius.xl,
    maxHeight: '90%',
  },
  content: { padding: spacing.xl },
  title: { fontSize: 20, fontWeight: '800', color: colors.deepMaroon, textAlign: 'center', marginBottom: spacing.md },
  center: { alignItems: 'center', paddingVertical: spacing.lg },
  body: { fontSize: 14, lineHeight: 21, color: colors.textSecondary, marginTop: spacing.sm, textAlign: 'center' },
  badge: { alignSelf: 'center', borderRadius: borderRadius.full, paddingHorizontal: spacing.md, paddingVertical: spacing.xs + 2 },
  badgeSafe: { backgroundColor: colors.statusSafeBg },
  badgeSafeText: { color: colors.statusSafe, fontWeight: '700', fontSize: 13 },
  badgeWarn: { backgroundColor: colors.statusWarningBg },
  badgeWarnText: { color: colors.statusWarning, fontWeight: '700', fontSize: 13 },
  label: { fontSize: 14, fontWeight: '700', color: colors.textPrimary, marginTop: spacing.lg },
  required: { color: colors.emergency, fontWeight: '600' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', marginTop: spacing.sm },
  chip: {
    borderWidth: 1,
    borderColor: colors.cardBorder,
    borderRadius: borderRadius.full,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
    marginRight: spacing.sm,
    marginBottom: spacing.sm,
    backgroundColor: colors.surface,
  },
  chipActive: { borderColor: colors.deepMaroon, backgroundColor: colors.deepMaroon },
  chipText: { fontSize: 12, color: colors.textSecondary },
  chipTextActive: { color: colors.white, fontWeight: '600' },
  input: {
    minHeight: 72,
    borderWidth: 1,
    borderColor: colors.inputBorder,
    backgroundColor: colors.inputBg,
    borderRadius: borderRadius.md,
    padding: spacing.md,
    fontSize: 14,
    color: colors.textPrimary,
    textAlignVertical: 'top',
  },
  hint: { fontSize: 12, color: colors.textMuted, marginTop: spacing.xs },
  error: { color: colors.emergency, fontSize: 13, marginTop: spacing.md, textAlign: 'center' },
  buttons: { marginTop: spacing.lg },
  primaryBtn: {
    backgroundColor: colors.deepMaroon,
    borderRadius: borderRadius.lg,
    paddingVertical: spacing.md + 2,
    alignItems: 'center',
  },
  warnBtn: { backgroundColor: colors.saffronDark },
  btnDisabled: { opacity: 0.45 },
  primaryBtnText: { color: colors.white, fontWeight: '800', fontSize: 15 },
  outlineBtn: {
    borderWidth: 1.5,
    borderColor: colors.deepMaroon,
    borderRadius: borderRadius.lg,
    paddingVertical: spacing.md,
    alignItems: 'center',
    marginTop: spacing.sm,
  },
  outlineBtnText: { color: colors.deepMaroon, fontWeight: '700', fontSize: 14 },
  textBtn: { paddingVertical: spacing.md, alignItems: 'center', marginTop: spacing.xs },
  textBtnText: { color: colors.textSecondary, fontWeight: '600', fontSize: 14 },
});
