import React, { useEffect, useRef, useState } from 'react';
import { Modal, View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import { routeDeviationEngine, DEVIATION_THRESHOLDS_M } from '../services/routeDeviationEngine';
import { stationaryWatchdogService, RESPONSE_SECONDS } from '../services/stationaryWatchdogService';
import { alertEffectsService } from '../services/alertEffectsService';
import { colors } from '../../../core/theme/colors';

/**
 * App-wide safety alarm screens for the sevak, shown on top of whatever screen is open:
 *  - Route deviation ≥ 100 m (level 2) and ≥ 500 m (level 3): full alarm screen until acknowledged.
 *    (Level 1 / 50 m is shown as a banner on the Vihar screens + notification + voice.)
 *  - Halt for 5 minutes: "Are you safe?" screen with response countdown.
 */
export const ViharSafetyAlertsOverlay = () => {
  const navigation = useNavigation();
  const [deviation, setDeviation] = useState(routeDeviationEngine.getSnapshot());
  const [halt, setHalt] = useState({ visible: false, minutes: 5, escalated: false });
  const [secondsLeft, setSecondsLeft] = useState(RESPONSE_SECONDS);
  const countdownRef = useRef(null);

  useEffect(() => routeDeviationEngine.subscribe(setDeviation), []);

  useEffect(
    () =>
      stationaryWatchdogService.subscribe((event) => {
        switch (event.type) {
          case 'TRIGGER_SAFETY_CHECK':
            setHalt({ visible: true, minutes: event.elapsedMinutes || 5, escalated: false });
            setSecondsLeft(event.responseSeconds || RESPONSE_SECONDS);
            break;
          case 'ESCALATED_TO_ADMIN':
            setHalt((h) => ({ ...h, visible: true, escalated: true }));
            break;
          case 'DISARMED':
          case 'ACKNOWLEDGED_SAFE':
          case 'STOPPED':
          case 'HOLD_ACTIVE':
            setHalt((h) => ({ ...h, visible: false, escalated: false }));
            break;
          default:
            break;
        }
      }),
    []
  );

  useEffect(() => {
    if (!halt.visible || halt.escalated) {
      if (countdownRef.current) clearInterval(countdownRef.current);
      countdownRef.current = null;
      return undefined;
    }
    countdownRef.current = setInterval(() => {
      setSecondsLeft((s) => Math.max(0, s - 1));
    }, 1000);
    return () => {
      if (countdownRef.current) clearInterval(countdownRef.current);
      countdownRef.current = null;
    };
  }, [halt.visible, halt.escalated]);

  const showDeviation = deviation.level >= 2 && !deviation.acknowledged && !halt.visible;
  const isCritical = deviation.level >= 3;

  const openHold = () => {
    setHalt((h) => ({ ...h, visible: false }));
    try {
      navigation.navigate('SevakTabs', { screen: 'ViharTab', params: { openHold: Date.now() } });
    } catch {
      // ignore
    }
  };

  return (
    <>
      <Modal visible={showDeviation} transparent animationType="fade" onRequestClose={() => routeDeviationEngine.acknowledge()}>
        <View style={styles.backdrop}>
          <View style={[styles.card, { borderTopColor: isCritical ? colors.emergency : colors.warning }]}>
            <Text style={[styles.kicker, { color: isCritical ? colors.emergency : colors.warning }]}>
              {isCritical ? 'CRITICAL ROUTE DEVIATION' : 'WRONG DIRECTION'}
            </Text>
            <Text style={styles.big}>{deviation.deviationMeters} m</Text>
            <Text style={styles.body}>
              You are more than {DEVIATION_THRESHOLDS_M[deviation.level] || 100} m away from the planned vihar route.
              Please turn back towards the route.
            </Text>
            {isCritical ? (
              <Text style={styles.notice}>Your area Vihar Admin and the Super Admin have been informed.</Text>
            ) : null}
            {deviation.approximateRoute ? (
              <Text style={styles.muted}>Note: road route was unavailable, distance is measured from a straight line.</Text>
            ) : null}
            <TouchableOpacity
              style={[styles.primaryBtn, { backgroundColor: isCritical ? colors.emergency : colors.saffron }]}
              onPress={() => routeDeviationEngine.acknowledge()}
            >
              <Text style={styles.primaryText}>I understand – returning to route</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      <Modal visible={halt.visible} transparent animationType="fade" onRequestClose={() => {}}>
        <View style={styles.backdrop}>
          <View style={[styles.card, { borderTopColor: halt.escalated ? colors.emergency : colors.warning }]}>
            <Text style={[styles.kicker, { color: halt.escalated ? colors.emergency : colors.warning }]}>
              {halt.escalated ? 'ADMINS INFORMED' : 'HALT DETECTED'}
            </Text>
            <Text style={styles.title}>
              {halt.escalated ? 'No response received' : `No movement for ${halt.minutes} minutes`}
            </Text>
            <Text style={styles.body}>
              {halt.escalated
                ? 'Your Vihar Admin and Super Admin were alerted. Confirm you are safe to clear the alert.'
                : 'Are you and Pujya Sadhviji safe? Please confirm, or start a hold if this is a planned stop.'}
            </Text>
            {!halt.escalated ? (
              <Text style={styles.countdown}>Admins will be alerted in {secondsLeft}s</Text>
            ) : null}
            <TouchableOpacity
              style={[styles.primaryBtn, { backgroundColor: colors.success || '#2E7D32' }]}
              onPress={() => {
                alertEffectsService.stopVibration();
                stationaryWatchdogService.acknowledgeSafe();
              }}
            >
              <Text style={styles.primaryText}>I am safe</Text>
            </TouchableOpacity>
            <TouchableOpacity style={[styles.secondaryBtn]} onPress={openHold}>
              <Text style={styles.secondaryText}>Start a hold (planned stop)</Text>
            </TouchableOpacity>
            {!halt.escalated ? (
              <TouchableOpacity
                style={[styles.secondaryBtn, { borderColor: colors.emergency }]}
                onPress={() => stationaryWatchdogService.escalateNow()}
              >
                <Text style={[styles.secondaryText, { color: colors.emergency }]}>I need help – alert admins now</Text>
              </TouchableOpacity>
            ) : null}
          </View>
        </View>
      </Modal>
    </>
  );
};

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.6)',
    justifyContent: 'center',
    padding: 20,
  },
  card: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 20,
    borderTopWidth: 6,
  },
  kicker: { fontSize: 13, fontWeight: '800', letterSpacing: 1 },
  big: { fontSize: 44, fontWeight: '900', color: '#1F2937', marginVertical: 6 },
  title: { fontSize: 20, fontWeight: '800', color: '#1F2937', marginVertical: 8 },
  body: { fontSize: 15, color: '#374151', lineHeight: 21 },
  notice: { marginTop: 10, fontSize: 14, fontWeight: '700', color: '#B83232' },
  muted: { marginTop: 8, fontSize: 12, color: '#6B7280' },
  countdown: { marginTop: 12, fontSize: 14, fontWeight: '700', color: '#B45309' },
  primaryBtn: { marginTop: 18, borderRadius: 12, paddingVertical: 14, alignItems: 'center' },
  primaryText: { color: '#FFFFFF', fontSize: 16, fontWeight: '800' },
  secondaryBtn: {
    marginTop: 10,
    borderRadius: 12,
    paddingVertical: 12,
    alignItems: 'center',
    borderWidth: 1.5,
    borderColor: '#D1D5DB',
  },
  secondaryText: { color: '#374151', fontSize: 15, fontWeight: '700' },
});
