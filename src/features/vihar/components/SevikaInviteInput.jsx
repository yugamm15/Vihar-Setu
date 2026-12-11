import React, { useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { colors } from '../../../core/theme/colors';
import { borderRadius, spacing } from '../../../core/theme/spacing';
import { viharService } from '../services/viharService';
import { sanitizePhoneInput, isValidIndianMobile } from '../../../shared/utils/numberInput';

export const MAX_INVITED_SEVIKAS = 10;

const last10 = (value) => String(value || '').replace(/[^0-9]/g, '').slice(-10);

const LOOKUP_ERRORS = {
  NOT_REGISTERED: 'No registered sevika has this mobile number. She must sign up in the app first.',
  NOT_ACTIVE: 'This sevika is not approved yet, so she cannot be invited.',
  SELF: 'This is your own number.',
  INVALID: 'Enter a valid 10-digit mobile number.',
};

/**
 * "Sevikas walking with you" – add the mobile numbers of the other sevikas doing the same
 * Vihar. Only registered, approved sevikas can be added. Each one gets an invitation to
 * accept or reject after the Vihar is saved.
 *
 * value: [{ phone, user_id, full_name }]
 */
export const SevikaInviteInput = ({ value = [], onChange, disabled = false, title, hint, onInputFocus }) => {
  const [phone, setPhone] = useState('');
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);

  const addPhone = async () => {
    const digits = last10(phone);
    setError('');
    if (!isValidIndianMobile(digits)) {
      setError(LOOKUP_ERRORS.INVALID);
      return;
    }
    if (value.some((s) => last10(s.phone) === digits)) {
      setError('This sevika is already added.');
      return;
    }
    if (value.length >= MAX_INVITED_SEVIKAS) {
      setError(`You can add up to ${MAX_INVITED_SEVIKAS} sevikas.`);
      return;
    }

    setChecking(true);
    const { data, error: lookupError } = await viharService.lookupSevaksByPhone([digits]);
    setChecking(false);

    if (lookupError) {
      setError(
        /Could not find the function|schema cache/i.test(lookupError.message || '')
          ? 'Inviting sevikas is not set up on the server yet. Ask the admin to run migration 20260926_group_vihar_invitations.sql.'
          : 'Could not check this number. Check your internet and try again.'
      );
      return;
    }
    const row = data?.[0];
    if (!row || row.result !== 'OK') {
      setError(LOOKUP_ERRORS[row?.result] || LOOKUP_ERRORS.NOT_REGISTERED);
      return;
    }
    if (value.some((s) => s.user_id === row.user_id)) {
      setError('This sevika is already added.');
      return;
    }
    onChange?.([...value, { phone: digits, user_id: row.user_id, full_name: row.full_name || 'Sevika' }]);
    setPhone('');
  };

  const removeAt = (index) => onChange?.(value.filter((_, i) => i !== index));

  return (
    <View style={styles.wrap}>
      <Text style={styles.title}>{title || 'Sevikas walking with you (optional)'}</Text>
      <Text style={styles.hint}>
        {hint || 'Add the mobile number of each sevika doing this Vihar with you. She gets an invitation in her app to accept or reject. The Vihar is counted once for everyone.'}
      </Text>

      {value.map((s, index) => (
        <View key={s.user_id || s.phone} style={styles.row}>
          <View style={styles.avatar}>
            <Text style={styles.avatarText}>{(s.full_name || 'S').charAt(0).toUpperCase()}</Text>
          </View>
          <View style={styles.rowBody}>
            <Text style={styles.name}>{s.full_name}</Text>
            <Text style={styles.phone}>+91 {s.phone}</Text>
          </View>
          {!disabled ? (
            <TouchableOpacity onPress={() => removeAt(index)} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
              <Text style={styles.remove}>✕</Text>
            </TouchableOpacity>
          ) : null}
        </View>
      ))}

      {!disabled ? (
        <View style={styles.inputRow}>
          <Text style={styles.prefix}>+91</Text>
          <TextInput
            style={styles.input}
            value={phone}
            onChangeText={(t) => {
              setPhone(sanitizePhoneInput(t));
              if (error) setError('');
            }}
            placeholder="Sevika mobile number"
            placeholderTextColor={colors.textMuted}
            keyboardType="phone-pad"
            returnKeyType="done"
            onSubmitEditing={addPhone}
            onFocus={onInputFocus}
            editable={!checking}
          />
          <TouchableOpacity
            style={[styles.addBtn, (checking || !phone) && styles.addBtnDisabled]}
            onPress={addPhone}
            disabled={checking || !phone}
          >
            {checking ? <ActivityIndicator color={colors.white} size="small" /> : <Text style={styles.addText}>Add</Text>}
          </TouchableOpacity>
        </View>
      ) : null}

      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  );
};

/** One-line summary of invite results for an alert message. */
export const describeInviteResults = (inviteResult) => {
  if (!inviteResult) return '';
  if (inviteResult.error) return `\n\nInvitations could not be sent: ${inviteResult.error}`;
  const results = inviteResult.results || [];
  const invited = results.filter((r) => r.result === 'INVITED' || r.result === 'ALREADY_INVITED');
  const failed = results.filter((r) => !['INVITED', 'ALREADY_INVITED', 'ALREADY_MEMBER'].includes(r.result));
  let text = '';
  if (invited.length) {
    text += `\n\nInvitation sent to ${invited.map((r) => r.full_name || r.phone).join(', ')}.`;
  }
  if (failed.length) {
    text += `\nNot invited: ${failed.map((r) => r.full_name || r.phone).join(', ')}.`;
  }
  return text;
};

const styles = StyleSheet.create({
  wrap: { marginTop: spacing.md },
  title: { fontSize: 14, fontWeight: '700', color: colors.textPrimary },
  hint: { fontSize: 12, color: colors.textMuted, marginTop: 2, marginBottom: spacing.sm, lineHeight: 17 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.surfaceSecondary,
    borderRadius: borderRadius.md,
    padding: spacing.sm,
    marginBottom: spacing.xs + 2,
  },
  avatar: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: colors.deepMaroon,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: spacing.sm,
  },
  avatarText: { color: colors.white, fontWeight: '700' },
  rowBody: { flex: 1 },
  name: { fontSize: 14, fontWeight: '600', color: colors.textPrimary },
  phone: { fontSize: 12, color: colors.textSecondary },
  remove: { fontSize: 16, color: colors.textMuted, paddingHorizontal: spacing.sm },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: colors.inputBorder,
    backgroundColor: colors.inputBg,
    borderRadius: borderRadius.md,
    paddingLeft: spacing.md,
    overflow: 'hidden',
  },
  prefix: { fontSize: 14, color: colors.textSecondary, marginRight: spacing.xs },
  input: { flex: 1, fontSize: 14, color: colors.textPrimary, paddingVertical: spacing.sm + 2 },
  addBtn: {
    backgroundColor: colors.deepMaroon,
    paddingHorizontal: spacing.lg,
    alignSelf: 'stretch',
    justifyContent: 'center',
    minWidth: 64,
    alignItems: 'center',
  },
  addBtnDisabled: { opacity: 0.5 },
  addText: { color: colors.white, fontWeight: '700' },
  error: { color: colors.emergency, fontSize: 12, marginTop: spacing.xs },
});
