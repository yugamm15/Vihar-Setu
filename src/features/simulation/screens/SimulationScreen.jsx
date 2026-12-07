import React, { useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  StatusBar,
  Alert,
} from 'react-native';
import { colors } from '../../../core/theme/colors';
import { typography } from '../../../core/theme/typography';
import { borderRadius, shadows, spacing } from '../../../core/theme/spacing';
import { AppHeader } from '../../../shared/components/AppHeader';
import {
  AlertTriangleIcon,
  NavigationIcon,
  ShieldIcon,
  CheckCircleIcon,
  ClockIcon,
  PhoneIcon,
} from '../../../shared/components/CustomSvgIcons';
import { alertEffectsService } from '../../vihar/services/alertEffectsService';
import { voiceAlertService } from '../../../core/services/voiceAlertService';
import { smsFallbackService } from '../../vihar/services/smsFallbackService';

export const SimulationScreen = ({ navigation }) => {
  const [activeScenario, setActiveScenario] = useState('IDLE');
  const [logMessages, setLogMessages] = useState([
    'Simulation Engine initialized.',
    'Ready to test Master Context v3 safety thresholds.',
  ]);

  const addLog = (msg) => {
    const timestamp = new Date().toLocaleTimeString();
    setLogMessages((prev) => [`[${timestamp}] ${msg}`, ...prev.slice(0, 15)]);
  };

  // Local demo of the sevak-side alarms (no server calls, does not touch a real running vihar).
  const handleSimulateNormalWalk = () => {
    setActiveScenario('NORMAL');
    addLog('Normal walk: 20 m from route. Below 50 m → no alert.');
  };

  const handleSimulate90mDrift = () => {
    setActiveScenario('DRIFT_90M');
    alertEffectsService.deviationAlarm(1, 60);
    addLog('LEVEL 1: 60 m from route (≥50 m). Wrong-direction notification + vibration + voice.');
  };

  const handleSimulate110mDrift = () => {
    setActiveScenario('TIER_1');
    alertEffectsService.deviationAlarm(2, 120);
    addLog('LEVEL 2: 120 m from route (≥100 m). Loud alarm, full-screen warning, repeats every minute.');
  };

  const handleSimulate510mDrift = () => {
    setActiveScenario('TIER_2');
    alertEffectsService.deviationAlarm(3, 520);
    addLog('LEVEL 3: 520 m from route (≥500 m). Critical alarm + area Vihar Admin and Super Admin notified.');
  };

  const handleSimulate1050mDrift = () => {
    setActiveScenario('TIER_3');
    alertEffectsService.haltEscalated();
    addLog('Halt unanswered: 5 min stop + 2 min no response → admins + super admins notified.');
  };

  const handleSimulateReturnToRoute = () => {
    setActiveScenario('RETURN');
    alertEffectsService.backOnRoute();
    addLog('Back within 35 m of route → "Back on route", episode closed for admins.');
  };

  const handleSimulateLowBattery = () => {
    setActiveScenario('LOW_BATTERY');
    addLog(`Low Battery Simulation (8%): Battery critical alert raised. GPS throttling adapted to 20s.`);
    Alert.alert(
      'Low Battery Alert (8%)',
      'Battery level dropped below 10%. Adaptive power-saver mode enabled and Surat Admin notified.',
      [{ text: 'OK' }]
    );
  };

  const handleSimulateStationaryWatchdog = () => {
    setActiveScenario('STATIONARY');
    addLog(`Stationary Watchdog Triggered: No movement for 10 min without active Hold. Showing 60s "Are you safe?" challenge.`);
    Alert.alert(
      'Safety Heartbeat Challenge',
      'You have been stationary for 10 minutes. Are you safe?\n\n(Unanswered prompt will escalate to Surat Admins in 60s)',
      [
        { text: 'I NEED HELP', onPress: () => addLog('User tapped I NEED HELP -> Emergency triggered') },
        { text: 'YES, I AM SAFE', onPress: () => addLog('User tapped SAFE -> Watchdog reset') },
      ]
    );
  };

  const handleTestSmsFallback = async () => {
    setActiveScenario('SMS_TEST');
    addLog('Testing SMS Fallback with GPS coordinates link...');
    const result = await smsFallbackService.sendEmergencySmsFallback({
      phoneNumber: '9979942197',
      coords: { latitude: 21.1959, longitude: 72.7933 },
      sevakName: 'Yugam Kothari',
      viharName: 'Adajan Tri-Mandir Upashray',
    });
    addLog(`SMS Intent launched: ${JSON.stringify(result)}`);
  };

  return (
    <View style={styles.container}>
      <StatusBar backgroundColor={colors.deepMaroon} barStyle="light-content" />
      <AppHeader
        title="Viva Simulation Console"
        subtitle="Master Context v3 Safety Scenarios"
        showBack={true}
        onBack={() => navigation.goBack()}
      />

      <ScrollView contentContainerStyle={styles.scrollContent}>
        {/* Banner */}
        <View style={[styles.bannerCard, shadows.card]}>
          <Text style={styles.bannerBadge}>VIVA / DEMO TEST SUITE</Text>
          <Text style={styles.bannerTitle}>Interactive Safety Verification</Text>
          <Text style={styles.bannerDesc}>
            Test all deterministic safety thresholds on stage without walking outdoors.
          </Text>
        </View>

        {/* Live Simulation Buttons */}
        <Text style={styles.sectionHeader}>Route Deviation Tiers (Section B12)</Text>

        <TouchableOpacity
          activeOpacity={0.8}
          onPress={handleSimulateNormalWalk}
          style={[styles.simBtn, styles.btnSafe]}
        >
          <CheckCircleIcon size={20} color={colors.statusSafe} />
          <View style={styles.btnTextCol}>
            <Text style={styles.simBtnTitle}>1. Normal Walk (15m Drift)</Text>
            <Text style={styles.simBtnSub}>Expected: On Track, Safe, No Alerts</Text>
          </View>
        </TouchableOpacity>

        <TouchableOpacity
          activeOpacity={0.8}
          onPress={handleSimulate90mDrift}
          style={[styles.simBtn, styles.btnTolerance]}
        >
          <NavigationIcon size={20} color={colors.saffronDark} />
          <View style={styles.btnTextCol}>
            <Text style={styles.simBtnTitle}>2. Drift 60m (Level 1 ≥50m)</Text>
            <Text style={styles.simBtnSub}>Expected: Wrong-direction notification</Text>
          </View>
        </TouchableOpacity>

        <TouchableOpacity
          activeOpacity={0.8}
          onPress={handleSimulate110mDrift}
          style={[styles.simBtn, styles.btnWarning]}
        >
          <AlertTriangleIcon size={20} color={colors.statusWarning} />
          <View style={styles.btnTextCol}>
            <Text style={styles.simBtnTitle}>3. Drift 120m (Level 2 ≥100m)</Text>
            <Text style={styles.simBtnSub}>Expected: Loud alarm + full-screen warning</Text>
          </View>
        </TouchableOpacity>

        <TouchableOpacity
          activeOpacity={0.8}
          onPress={handleSimulate510mDrift}
          style={[styles.simBtn, styles.btnAlarm]}
        >
          <AlertTriangleIcon size={20} color="#D84315" />
          <View style={styles.btnTextCol}>
            <Text style={styles.simBtnTitle}>4. Drift 520m (Level 3 ≥500m)</Text>
            <Text style={styles.simBtnSub}>Expected: Critical alarm + Admin &amp; Super Admin notified</Text>
          </View>
        </TouchableOpacity>

        <TouchableOpacity
          activeOpacity={0.8}
          onPress={handleSimulate1050mDrift}
          style={[styles.simBtn, styles.btnEmergency]}
        >
          <AlertTriangleIcon size={20} color={colors.statusEmergency} />
          <View style={styles.btnTextCol}>
            <Text style={[styles.simBtnTitle, { color: colors.statusEmergency }]}>
              5. Halt 5 min, no response
            </Text>
            <Text style={styles.simBtnSub}>Expected: Admins + Super Admins informed</Text>
          </View>
        </TouchableOpacity>

        <TouchableOpacity
          activeOpacity={0.8}
          onPress={handleSimulateReturnToRoute}
          style={[styles.simBtn, styles.btnSafe]}
        >
          <CheckCircleIcon size={20} color={colors.statusSafe} />
          <View style={styles.btnTextCol}>
            <Text style={styles.simBtnTitle}>6. Return to Route (&lt;60m)</Text>
            <Text style={styles.simBtnSub}>Expected: Hysteresis clears local alarm &amp; logs return</Text>
          </View>
        </TouchableOpacity>

        <Text style={styles.sectionHeader}>Hardware &amp; Watchdog Tests</Text>

        <TouchableOpacity
          activeOpacity={0.8}
          onPress={handleSimulateLowBattery}
          style={styles.simBtn}
        >
          <ClockIcon size={20} color={colors.gold} />
          <View style={styles.btnTextCol}>
            <Text style={styles.simBtnTitle}>7. Low Battery Mode (&lt;10%)</Text>
            <Text style={styles.simBtnSub}>Throttle GPS sampling to 20s power-saver</Text>
          </View>
        </TouchableOpacity>

        <TouchableOpacity
          activeOpacity={0.8}
          onPress={handleSimulateStationaryWatchdog}
          style={styles.simBtn}
        >
          <ShieldIcon size={20} color={colors.deepMaroon} />
          <View style={styles.btnTextCol}>
            <Text style={styles.simBtnTitle}>8. Stationary Watchdog (10 Min Stop)</Text>
            <Text style={styles.simBtnSub}>60s Heartbeat challenge with auto-escalation</Text>
          </View>
        </TouchableOpacity>

        <TouchableOpacity
          activeOpacity={0.8}
          onPress={handleTestSmsFallback}
          style={styles.simBtn}
        >
          <PhoneIcon size={20} color={colors.statusSafe} />
          <View style={styles.btnTextCol}>
            <Text style={styles.simBtnTitle}>9. Offline SMS Fallback Test</Text>
            <Text style={styles.simBtnSub}>Dispatches SMS with Google Maps coordinates link</Text>
          </View>
        </TouchableOpacity>

        {/* Live Simulation Log Console */}
        <Text style={styles.sectionHeader}>Live Console Output</Text>
        <View style={styles.consoleCard}>
          {logMessages.map((msg, i) => (
            <Text key={i} style={styles.consoleText}>
              {msg}
            </Text>
          ))}
        </View>
      </ScrollView>
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.warmIvory,
  },
  scrollContent: {
    padding: spacing.lg,
    paddingBottom: spacing.xxxl,
  },
  bannerCard: {
    backgroundColor: colors.deepMaroon,
    borderRadius: borderRadius.lg,
    padding: spacing.lg,
    marginBottom: spacing.lg,
  },
  bannerBadge: {
    ...typography.caption,
    color: colors.goldLight,
    fontWeight: '800',
    letterSpacing: 1,
  },
  bannerTitle: {
    ...typography.h3,
    color: colors.warmIvory,
    marginTop: 2,
  },
  bannerDesc: {
    ...typography.caption,
    color: colors.goldMuted,
    marginTop: 4,
    lineHeight: 16,
  },
  sectionHeader: {
    ...typography.caption,
    fontWeight: '800',
    color: colors.deepMaroon,
    textTransform: 'uppercase',
    letterSpacing: 0.8,
    marginTop: spacing.md,
    marginBottom: spacing.sm,
  },
  simBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderRadius: borderRadius.md,
    borderWidth: 1.5,
    borderColor: colors.cardBorder,
    padding: spacing.md,
    marginBottom: spacing.sm,
    gap: spacing.md,
  },
  btnSafe: {
    borderColor: '#C8E6C9',
    backgroundColor: '#F1F8E9',
  },
  btnTolerance: {
    borderColor: '#FFE0B2',
    backgroundColor: '#FFF8E1',
  },
  btnWarning: {
    borderColor: '#FFD54F',
    backgroundColor: '#FFF9C4',
  },
  btnAlarm: {
    borderColor: '#FFAB91',
    backgroundColor: '#FBE9E7',
  },
  btnEmergency: {
    borderColor: '#EF9A9A',
    backgroundColor: '#FFEBEE',
  },
  btnTextCol: {
    flex: 1,
  },
  simBtnTitle: {
    ...typography.bodyMedium,
    fontWeight: '700',
    color: colors.deepMaroon,
  },
  simBtnSub: {
    ...typography.caption,
    color: colors.textSecondary,
    fontSize: 11,
    marginTop: 1,
  },
  consoleCard: {
    backgroundColor: '#1E1A1B',
    borderRadius: borderRadius.md,
    padding: spacing.md,
    marginTop: spacing.xs,
    borderWidth: 1,
    borderColor: colors.gold,
  },
  consoleText: {
    fontFamily: 'monospace',
    fontSize: 11,
    color: '#81C784',
    lineHeight: 18,
  },
});

