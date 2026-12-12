import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { colors } from '../../../core/theme/colors';
import { borderRadius, spacing } from '../../../core/theme/spacing';
import { viharService } from '../services/viharService';
import { useJoinViharStore } from '../hooks/useJoinViharStore';
import { INVITE_CODE_LENGTH, isValidInviteCode, sanitizeInviteCodeInput } from '../services/inviteLink';

export const JOIN_ERRORS = {
  INVALID_CODE: 'This code is wrong, stopped or expired. Ask the sevika for a new link.',
  NOT_ACTIVE: 'Your account must be approved by your area admin before you can join a Vihar.',
  TOO_MANY_ATTEMPTS: 'Too many wrong codes. Please wait 15 minutes and try again.',
  ALREADY_MEMBER: 'You are already in this Vihar. It is in your Vihar tab.',
  ALREADY_INVITED: 'You are already invited to this Vihar. Accept it under "Vihar Seva Invitations".',
  TOO_MANY_REQUESTS: 'This Vihar has many requests waiting. Ask a sevika of the Vihar to approve them first.',
  UNAUTHORIZED: 'Please log in again.',
  DECLINED: 'Your request to join this Vihar was declined.',
};

const pick = (notes, label) => {
  const m = new RegExp(`${label}:\\s*([^|]+)`).exec(notes || '');
  return m ? m[1].trim() : '';
};

const errorText = (data, error) => {
  if (error) return 'Could not reach the server. Check your internet and try again.';
  return JOIN_ERRORS[data?.error] || 'Something went wrong. Please try again.';
};

/**
 * Join a group Vihar with a code (typed, or from a shared link): preview → ask to join.
 * A sevika of the Vihar approves the request on her phone.
 */
export const JoinViharModal = () => {
  const visible = useJoinViharStore((s) => s.visible);
  const initialCode = useJoinViharStore((s) => s.code);
  const fromLink = useJoinViharStore((s) => s.fromLink);
  const close = useJoinViharStore((s) => s.close);
  const loadJoinRequests = useJoinViharStore((s) => s.loadJoinRequests);

  const [code, setCode] = useState('');
  const [preview, setPreview] = useState(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);

  const checkCode = useCallback(async (value) => {
    if (!isValidInviteCode(value)) {
      setMessage(`Enter the ${INVITE_CODE_LENGTH}-character code from the invite.`);
      return;
    }
    setBusy(true);
    setMessage('');
    setPreview(null);
    const { data, error } = await viharService.previewInvite(value);
    setBusy(false);
    if (error || !data?.ok) {
      setMessage(errorText(data, error));
      return;
    }
    setPreview(data);
  }, []);

  useEffect(() => {
    if (!visible) return;
    const start = sanitizeInviteCodeInput(initialCode);
    setCode(start);
    setPreview(null);
    setMessage('');
    setSent(false);
    if (fromLink && isValidInviteCode(start)) checkCode(start);
  }, [visible, initialCode, fromLink, checkCode]);

  const askToJoin = async () => {
    setBusy(true);
    setMessage('');
    const { data, error } = await viharService.requestJoinByCode(code);
    setBusy(false);
    if (error || !data?.ok) {
      setMessage(errorText(data, error));
      return;
    }
    setSent(true);
    loadJoinRequests();
  };

  const date = pick(preview?.notes, 'Date');
  const time = pick(preview?.notes, 'Time');
  const state = preview?.my_state;

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={close}>
      <KeyboardAvoidingView
        style={styles.backdrop}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <View style={styles.sheet}>
          <Text style={styles.title}>Join a Vihar</Text>

          {sent ? (
            <>
              <Text style={styles.success}>✅ Request sent</Text>
              <Text style={styles.body}>
                A sevika of this Vihar will approve it. You will get a notification, and the Vihar will
                appear in your Vihar tab.
              </Text>
              <TouchableOpacity style={styles.primary} onPress={close}>
                <Text style={styles.primaryText}>OK</Text>
              </TouchableOpacity>
            </>
          ) : (
            <>
              <Text style={styles.body}>Enter the code from the invite message.</Text>
              <TextInput
                style={styles.codeInput}
                value={code}
                onChangeText={(v) => {
                  setCode(sanitizeInviteCodeInput(v));
                  setPreview(null);
                  setMessage('');
                }}
                placeholder="e.g. K7QMX2PA"
                placeholderTextColor={colors.textMuted}
                autoCapitalize="characters"
                autoCorrect={false}
                autoComplete="off"
                maxLength={INVITE_CODE_LENGTH + 4}
                editable={!busy}
                onSubmitEditing={() => checkCode(code)}
              />

              {preview ? (
                <View style={styles.preview}>
                  <Text style={styles.route}>
                    {preview.source_name || 'Start'} → {preview.dest_name || 'Destination'}
                  </Text>
                  <Text style={styles.meta}>
                    {[date, time, preview.total_distance_km ? `${Number(preview.total_distance_km).toFixed(1)} km` : '']
                      .filter(Boolean)
                      .join(' · ')}
                  </Text>
                  <Text style={styles.meta}>
                    Created by {preview.created_by_name} · {preview.member_count} sevika
                    {preview.member_count === 1 ? '' : 's'}
                    {preview.vihar_status === 'ACTIVE' ? '  ● Running now' : ''}
                  </Text>
                  {state === 'MEMBER' ? <Text style={styles.note}>{JOIN_ERRORS.ALREADY_MEMBER}</Text> : null}
                  {state === 'REQUESTED' ? (
                    <Text style={styles.note}>You already asked to join. Waiting for approval.</Text>
                  ) : null}
                  {state === 'INVITED' ? <Text style={styles.note}>{JOIN_ERRORS.ALREADY_INVITED}</Text> : null}
                  {state === 'DECLINED' ? <Text style={styles.note}>{JOIN_ERRORS.DECLINED}</Text> : null}
                </View>
              ) : null}

              {message ? <Text style={styles.error}>{message}</Text> : null}

              <View style={styles.row}>
                <TouchableOpacity style={styles.secondary} onPress={close} disabled={busy}>
                  <Text style={styles.secondaryText}>Close</Text>
                </TouchableOpacity>
                {preview && state === 'NONE' ? (
                  <TouchableOpacity style={styles.primary} onPress={askToJoin} disabled={busy}>
                    {busy ? <ActivityIndicator color={colors.white} /> : <Text style={styles.primaryText}>Ask to join</Text>}
                  </TouchableOpacity>
                ) : !preview ? (
                  <TouchableOpacity
                    style={[styles.primary, !isValidInviteCode(code) && styles.disabled]}
                    onPress={() => checkCode(code)}
                    disabled={busy || !isValidInviteCode(code)}
                  >
                    {busy ? <ActivityIndicator color={colors.white} /> : <Text style={styles.primaryText}>Check code</Text>}
                  </TouchableOpacity>
                ) : null}
              </View>
            </>
          )}
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
};

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', justifyContent: 'center', padding: spacing.lg },
  sheet: { backgroundColor: colors.white, borderRadius: borderRadius.lg, padding: spacing.lg },
  title: { fontSize: 18, fontWeight: '800', color: colors.deepMaroon },
  body: { fontSize: 14, color: colors.textSecondary, marginTop: spacing.sm, lineHeight: 20 },
  success: { fontSize: 16, fontWeight: '800', color: colors.statusSafe, marginTop: spacing.md },
  codeInput: {
    borderWidth: 1.5,
    borderColor: colors.cardBorder,
    borderRadius: borderRadius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 2,
    marginTop: spacing.md,
    fontSize: 22,
    fontWeight: '800',
    letterSpacing: 4,
    textAlign: 'center',
    color: colors.textPrimary,
  },
  preview: {
    backgroundColor: colors.surfaceSecondary,
    borderRadius: borderRadius.md,
    padding: spacing.md,
    marginTop: spacing.md,
  },
  route: { fontSize: 15, fontWeight: '700', color: colors.textPrimary },
  meta: { fontSize: 12, color: colors.textMuted, marginTop: 4 },
  note: { fontSize: 13, color: colors.deepMaroon, fontWeight: '600', marginTop: spacing.sm },
  error: { fontSize: 13, color: colors.emergency, marginTop: spacing.md, fontWeight: '600' },
  row: { flexDirection: 'row', justifyContent: 'flex-end', marginTop: spacing.lg },
  primary: {
    backgroundColor: colors.deepMaroon,
    borderRadius: borderRadius.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm + 2,
    minWidth: 120,
    alignItems: 'center',
    marginLeft: spacing.sm,
  },
  primaryText: { color: colors.white, fontWeight: '800' },
  secondary: {
    borderWidth: 1.5,
    borderColor: colors.textMuted,
    borderRadius: borderRadius.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm + 2,
  },
  secondaryText: { color: colors.textSecondary, fontWeight: '700' },
  disabled: { opacity: 0.5 },
});
