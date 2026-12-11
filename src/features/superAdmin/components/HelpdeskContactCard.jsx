import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { colors } from '../../../core/theme/colors';
import { typography } from '../../../core/theme/typography';
import { borderRadius, spacing } from '../../../core/theme/spacing';
import { contactService } from '../../../core/services/contactService';
import { sanitizePhoneInput } from '../../../shared/utils/numberInput';
import { useAlertStore } from '../../../shared/hooks/useAlertStore';

/**
 * Super Admin → Configuration: the central helpdesk contact (name + mobile) that admins
 * call and that sevikas fall back to when their area has no admin number. Editable any time.
 */
export const HelpdeskContactCard = ({ onSaved }) => {
  const showAlert = useAlertStore((s) => s.showAlert);
  const [current, setCurrent] = useState({ name: null, phone: null });
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [editing, setEditing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    const c = await contactService.getCentralHelpdesk({ fresh: true });
    setCurrent(c);
    setName(c.name || '');
    setPhone((c.phone || '').replace(/^\+91/, ''));
    setEditing(!c.phone);
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const save = async () => {
    const digits = phone.replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
    if (name.trim().length < 2) {
      showAlert({ title: 'Name needed', message: 'Enter the helpdesk contact name.', type: 'WARNING' });
      return;
    }
    if (!/^[6-9]\d{9}$/.test(digits)) {
      showAlert({ title: 'Check the number', message: 'Enter a valid 10-digit mobile number.', type: 'WARNING' });
      return;
    }
    setSaving(true);
    const { error } = await contactService.setCentralHelpdesk(name.trim(), digits);
    setSaving(false);
    if (error) {
      showAlert({
        title: 'Could not save',
        message: String(error.message || '').replace(/^INVALID_ARGUMENT:\s*/, '') || 'Please try again.',
        type: 'ERROR',
      });
      return;
    }
    await load();
    setEditing(false);
    onSaved?.();
    showAlert({ title: 'Saved', message: 'Central helpdesk contact updated for everyone.', type: 'SUCCESS' });
  };

  return (
    <View style={styles.card}>
      <Text style={styles.title}>Central Helpdesk Contact</Text>
      <Text style={styles.help}>
        Admins call this number, and sevikas call it when their area has no admin number. Shown in SOS screens.
      </Text>

      {loading ? (
        <ActivityIndicator color={colors.saffron} style={{ marginTop: spacing.md }} />
      ) : editing ? (
        <>
          <Text style={styles.label}>Name</Text>
          <TextInput
            style={styles.input}
            value={name}
            onChangeText={setName}
            placeholder="Contact name"
            placeholderTextColor={colors.textMuted}
            maxLength={80}
          />
          <Text style={styles.label}>Mobile number</Text>
          <View style={styles.phoneRow}>
            <Text style={styles.prefix}>+91</Text>
            <TextInput
              style={[styles.input, styles.phoneInput]}
              value={phone}
              onChangeText={(v) => setPhone(sanitizePhoneInput(v))}
              placeholder="10-digit mobile"
              placeholderTextColor={colors.textMuted}
              keyboardType="phone-pad"
            />
          </View>
          <View style={styles.actions}>
            {current.phone ? (
              <TouchableOpacity style={styles.secondaryBtn} onPress={() => load()} disabled={saving}>
                <Text style={styles.secondaryText}>Cancel</Text>
              </TouchableOpacity>
            ) : null}
            <TouchableOpacity style={styles.primaryBtn} onPress={save} disabled={saving}>
              {saving ? <ActivityIndicator color="#FFFFFF" /> : <Text style={styles.primaryText}>Save</Text>}
            </TouchableOpacity>
          </View>
        </>
      ) : (
        <View style={styles.viewRow}>
          <View style={{ flex: 1 }}>
            <Text style={styles.value}>{current.name || 'No name set'}</Text>
            <Text style={styles.phone}>{current.phone}</Text>
          </View>
          <TouchableOpacity style={styles.secondaryBtn} onPress={() => setEditing(true)}>
            <Text style={styles.secondaryText}>Change</Text>
          </TouchableOpacity>
        </View>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.cardBackground,
    borderColor: colors.saffron,
    borderWidth: 1,
    borderRadius: borderRadius.md,
    padding: spacing.md,
    marginBottom: spacing.lg,
  },
  title: { ...typography.h4, color: colors.deepMaroon },
  help: { ...typography.caption, color: colors.textSecondary, marginTop: spacing.xs },
  label: { ...typography.caption, color: colors.textSecondary, fontWeight: '700', marginTop: spacing.md, marginBottom: 4 },
  input: {
    ...typography.bodyMedium,
    color: colors.textPrimary,
    borderWidth: 1,
    borderColor: colors.cardBorder,
    borderRadius: borderRadius.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    backgroundColor: '#FFFFFF',
  },
  phoneRow: { flexDirection: 'row', alignItems: 'center' },
  prefix: { ...typography.bodyMedium, color: colors.textPrimary, marginRight: spacing.sm, fontWeight: '700' },
  phoneInput: { flex: 1 },
  actions: { flexDirection: 'row', justifyContent: 'flex-end', marginTop: spacing.md, gap: spacing.sm },
  viewRow: { flexDirection: 'row', alignItems: 'center', marginTop: spacing.md },
  value: { ...typography.bodyMedium, color: colors.textPrimary, fontWeight: '700' },
  phone: { ...typography.bodySmall, color: colors.textSecondary, marginTop: 2 },
  primaryBtn: {
    backgroundColor: colors.deepMaroon,
    borderRadius: borderRadius.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    minWidth: 90,
    alignItems: 'center',
  },
  primaryText: { ...typography.bodySmall, color: '#FFFFFF', fontWeight: '800' },
  secondaryBtn: {
    borderWidth: 1,
    borderColor: colors.deepMaroon,
    borderRadius: borderRadius.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  secondaryText: { ...typography.bodySmall, color: colors.deepMaroon, fontWeight: '800' },
});
