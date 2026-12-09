import React, { useEffect, useRef, useState } from 'react';
import {
  StyleSheet,
  View,
  Text,
  TextInput,
  TouchableOpacity,
  ScrollView,
  ActivityIndicator,
  Alert,
  StatusBar,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Geolocation from 'react-native-geolocation-service';
import { colors } from '../../../core/theme/colors';
import { typography } from '../../../core/theme/typography';
import { borderRadius, spacing, shadows } from '../../../core/theme/spacing';
import { AppHeader } from '../../../shared/components/AppHeader';
import { checkGate, describeStartGateFailure, cleanServerError } from '../services/gpsGate';
import { viharService } from '../services/viharService';
import { locationTelemetryService } from '../services/locationTelemetryService';
import { StartGateDialog } from '../components/StartGateDialog';
import { SevikaInviteInput, describeInviteResults } from '../components/SevikaInviteInput';
import { useAuthStore } from '../../auth/hooks/useAuthStore';
import { useViharStore } from '../hooks/useViharStore';
import { useKeyboardHeight } from '../../../shared/hooks/useKeyboardHeight';

export const ViharDetailsScreen = ({ route, navigation }) => {
  const insets = useSafeAreaInsets();
  const { origin, destination, route: chosenRoute, weatherData, currentPosition } = route.params || {};
  const { user } = useAuthStore();
  const { setActiveVihar, inviteSevikas } = useViharStore();

  const [sadhvijiName, setSadhvijiName] = useState('Pujya Sadhviji Mayurashriji Maharaj Saheb');
  const [sadhvijiCount, setSadhvijiCount] = useState('2');
  const [expectedArrival, setExpectedArrival] = useState(
    chosenRoute?.etaDate
      ? new Date(chosenRoute.etaDate).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : '07:30 AM'
  );
  const [notes, setNotes] = useState('');
  const [invitedSevikas, setInvitedSevikas] = useState([]);

  // Keep inputs near the bottom (notes, sevika number) visible above the keyboard.
  const keyboardHeight = useKeyboardHeight();
  const scrollRef = useRef(null);
  const wantsBottom = useRef(false);
  const scrollToBottomSoon = () => {
    wantsBottom.current = true;
    setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 250);
  };
  useEffect(() => {
    if (keyboardHeight > 0 && wantsBottom.current) {
      setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 50);
    }
    if (keyboardHeight === 0) wantsBottom.current = false;
  }, [keyboardHeight]);
  const [isStarting, setIsStarting] = useState(false);

  // Start Gate Dialog State
  const [gateDialogVisible, setGateDialogVisible] = useState(false);
  const [gateDistanceMeters, setGateDistanceMeters] = useState(0);
  const [isWaitingGps, setIsWaitingGps] = useState(false);

  const handleStartVihar = () => {
    setIsStarting(true);
    setIsWaitingGps(true);

    // 1. Get Fresh High-Accuracy GPS Position
    Geolocation.getCurrentPosition(
      async (pos) => {
        setIsWaitingGps(false);
        const { latitude, longitude, accuracy, speed, heading } = pos.coords;
        const fixTime = new Date(pos.timestamp);
        const isMock = Boolean(pos.mocked);

        // Reject stale fix (> 30s)
        const isStale = Date.now() - pos.timestamp > 30000;
        if (isStale) {
          setIsStarting(false);
          Alert.alert('GPS Fix Stale', 'Location fix is more than 30 seconds old. Acquiring fresh fix...');
          return;
        }

        // 2. Start gate: the phone itself must be within 100 m of the starting point.
        const gate = checkGate(
          { latitude, longitude, accuracy, isMock },
          origin?.latitude,
          origin?.longitude
        );
        if (!gate.within) {
          setIsStarting(false);
          if (gate.reason === 'TOO_FAR') {
            setGateDistanceMeters(gate.distanceMeters);
            setGateDialogVisible(true);
          } else {
            Alert.alert('Cannot Start Vihar', describeStartGateFailure(gate, { accuracy }));
          }
          return;
        }

        // 3. START GATE PASSED: Invoke Server Atomic RPC
        try {
          const clientUuid = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
            const r = (Math.random() * 16) | 0;
            const v = c === 'x' ? r : (r & 0x3) | 0x8;
            return v.toString(16);
          });

          const rpcPayload = {
            client_uuid: clientUuid,
            source_name: origin.name,
            source_lat: origin.latitude,
            source_lng: origin.longitude,
            dest_name: destination.name,
            dest_lat: destination.latitude,
            dest_lng: destination.longitude,
            expected_arrival: new Date(
              Date.now() + (chosenRoute?.durationMinutes || 60) * 60000
            ).toISOString(),
            notes: `Sadhviji: ${sadhvijiName.trim()} (${sadhvijiCount}) | Notes: ${notes.trim()}`,
            route_geometry: chosenRoute?.overviewPolyline || '',
            total_distance_km: chosenRoute?.distanceKm || 0,
            estimated_duration_mins: chosenRoute?.durationMinutes || 60,
            participant_ids: [],
            device_lat: latitude,
            device_lng: longitude,
            accuracy: accuracy || 5.0,
            fix_time: fixTime.toISOString(),
            is_mock: isMock,
          };

          const result = await viharService.startViharRPC(rpcPayload);

          if (result.error) {
            setIsStarting(false);
            Alert.alert('Start Vihar Failed', cleanServerError(result.error, 'Could not start Vihar.'));
            return;
          }

          // 4. Update Store & Start Telemetry Background Tracking
          const viharRecord = {
            id: result.data.vihar_id,
            status: 'ACTIVE',
            source_name: origin.name,
            dest_name: destination.name,
            source_lat: origin.latitude,
            source_lng: origin.longitude,
            dest_lat: destination.latitude,
            dest_lng: destination.longitude,
            total_distance_km: chosenRoute?.distanceKm || 0,
            planned_route_polyline: chosenRoute?.overviewPolyline || '',
            subvihar_id: result.data.subvihar_id,
            current_subvihar_id: result.data.subvihar_id,
            safety_status: 'SAFE',
            started_at: new Date().toISOString(),
            user_id: user?.id,
            notes: rpcPayload.notes,
          };

          // Start GPS tracking with the exact route the sevak chose (deviation checks use it).
          await locationTelemetryService.startTracking({
            viharId: result.data.vihar_id,
            subViharId: result.data.subvihar_id,
            vihar: viharRecord,
            route: chosenRoute?.overviewPolyline || chosenRoute?.geojsonCoords || null,
            approximateRoute: Boolean(chosenRoute?.isApproximate),
          });

          // Store drives the tracking lifecycle + Vihar tab UI.
          setActiveVihar(viharRecord);

          // Group Vihar: invite the other sevikas walking this route (same Vihar, counted once).
          const inviteResult = invitedSevikas.length
            ? await inviteSevikas(result.data.vihar_id, invitedSevikas.map((s) => s.phone))
            : null;

          setIsStarting(false);

          // 5. Navigate to Active Vihar Screen
          navigation.reset({
            index: 1,
            routes: [
              { name: 'SevakTabs', params: { screen: 'ViharTab' } },
              {
                name: 'ActiveVihar',
                params: {
                  vihar: viharRecord,
                  route: chosenRoute,
                  weatherData,
                },
              },
            ],
          });
          if (inviteResult) {
            Alert.alert('Vihar started', describeInviteResults(inviteResult).trim());
          }
        } catch (e) {
          setIsStarting(false);
          Alert.alert('Error', e.message || 'Failed to start Vihar.');
        }
      },
      (err) => {
        setIsStarting(false);
        setIsWaitingGps(false);
        Alert.alert('GPS Error', 'Could not obtain GPS fix. Please ensure location services are enabled.');
      },
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 10000 }
    );
  };

  const handleUseCurrentLocationAsStart = () => {
    setGateDialogVisible(false);
    if (currentPosition) {
      navigation.navigate('ChooseRoute');
    }
  };

  return (
    <View style={styles.container}>
      <StatusBar barStyle="light-content" backgroundColor={colors.deepMaroon} />
      <AppHeader
        title="Vihar Seva Details"
        subtitle="Confirm details before initiating live tracking"
        showBack
        onBack={() => navigation.goBack()}
      />

      <ScrollView
        ref={scrollRef}
        contentContainerStyle={[
          styles.content,
          { paddingBottom: Math.max(insets.bottom, 20) + 24 + keyboardHeight },
        ]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {/* Route Card Preview */}
        <View style={[styles.routeCard, shadows.card]}>
          <View style={styles.routeHeader}>
            <Text style={styles.routeHeaderText}>CHOSEN ROUTE</Text>
            <Text style={styles.distanceBadge}>
              {chosenRoute?.distanceKm || 0} km · ~{chosenRoute?.durationMinutes || 0} mins
            </Text>
          </View>
          <View style={styles.routeEndpointRow}>
            <View style={[styles.routeDot, { backgroundColor: colors.statusSafe }]} />
            <Text style={styles.placeName} numberOfLines={2}>{origin?.name}</Text>
          </View>
          <View style={styles.routeConnector} />
          <View style={styles.routeEndpointRow}>
            <View style={[styles.routeDot, { backgroundColor: colors.deepMaroon }]} />
            <Text style={styles.placeName} numberOfLines={2}>{destination?.name}</Text>
          </View>
        </View>

        {/* Input: Sadhviji Bhagwant Name */}
        <Text style={styles.inputLabel}>Poojya Sadhviji Bhagwant Name *</Text>
        <TextInput
          style={styles.textInput}
          value={sadhvijiName}
          onChangeText={setSadhvijiName}
          placeholder="e.g. Pujya Sadhviji Mayurashriji Maharaj Saheb"
          placeholderTextColor={colors.textMuted}
        />

        {/* Input: Number of Sadhvijis */}
        <Text style={styles.inputLabel}>Number of Sadhviji Bhagwants in Group</Text>
        <TextInput
          style={styles.textInput}
          value={sadhvijiCount}
          onChangeText={setSadhvijiCount}
          keyboardType="numeric"
          placeholder="2"
          placeholderTextColor={colors.textMuted}
        />

        {/* Input: Expected Arrival */}
        <Text style={styles.inputLabel}>Expected Arrival Time</Text>
        <TextInput
          style={styles.textInput}
          value={expectedArrival}
          onChangeText={setExpectedArrival}
          placeholder="07:30 AM"
          placeholderTextColor={colors.textMuted}
        />

        {/* Input: Seva Notes */}
        <Text style={styles.inputLabel}>Additional Seva Notes (Optional)</Text>
        <TextInput
          style={[styles.textInput, styles.textArea]}
          value={notes}
          onChangeText={setNotes}
          onFocus={scrollToBottomSoon}
          placeholder="Specific luggage, weather precautions, or intermediate upashray stops..."
          placeholderTextColor={colors.textMuted}
          multiline
          numberOfLines={3}
        />

        {/* Group Vihar: other sevikas walking the same route */}
        <SevikaInviteInput
          value={invitedSevikas}
          onChange={setInvitedSevikas}
          disabled={isStarting}
          onInputFocus={scrollToBottomSoon}
        />

        {/* Start Gate Notice */}
        <View style={styles.gateNoticeBox}>
          <Text style={styles.gateNoticeTitle}>📍 Start Gate Security Protocol</Text>
          <Text style={styles.gateNoticeText}>
            Physical presence within 100 meters of the starting point is verified at the moment of start. Live telemetry streams to community administrators automatically.
          </Text>
        </View>

        {/* Big Start Button */}
        <TouchableOpacity
          style={styles.startBtn}
          onPress={handleStartVihar}
          disabled={isStarting}
          activeOpacity={0.85}
        >
          {isStarting ? (
            <ActivityIndicator color={colors.warmIvory} />
          ) : (
            <Text style={styles.startBtnText}>START VIHAR SEVA</Text>
          )}
        </TouchableOpacity>
      </ScrollView>

      {/* Start Gate Distance Failure Dialog */}
      <StartGateDialog
        visible={gateDialogVisible}
        distanceMeters={gateDistanceMeters}
        thresholdMeters={100}
        sourceName={origin?.name || 'Start Point'}
        isWaitingGps={isWaitingGps}
        onNavigateToStart={() => {
          setGateDialogVisible(false);
          navigation.navigate('ChooseRoute');
        }}
        onUseCurrentLocation={handleUseCurrentLocationAsStart}
        onCheckAgain={handleStartVihar}
        onCancel={() => setGateDialogVisible(false)}
      />
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.background,
  },
  content: {
    padding: spacing.lg,
    paddingBottom: spacing.xxxl,
  },
  title: {
    ...typography.h2,
    color: colors.deepMaroon,
  },
  subtitle: {
    ...typography.caption,
    color: colors.textSecondary,
    marginBottom: spacing.md,
  },
  routeCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: borderRadius.md,
    borderColor: colors.cardBorder,
    borderWidth: 1,
    padding: spacing.md,
    marginBottom: spacing.md,
  },
  routeHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: spacing.sm,
  },
  routeHeaderText: {
    fontSize: 10,
    fontWeight: '800',
    color: colors.textMuted,
    letterSpacing: 0.8,
  },
  distanceBadge: {
    backgroundColor: colors.surfaceSecondary,
    color: colors.deepMaroon,
    fontWeight: '800',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    fontSize: 11,
  },
  routeEndpointRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  routeDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },
  routeConnector: {
    width: 1.5,
    height: 16,
    backgroundColor: colors.cardBorder,
    marginLeft: 4.25,
    marginVertical: 3,
  },
  placeName: {
    ...typography.bodyMedium,
    fontWeight: '700',
    color: colors.textPrimary,
    flex: 1,
  },
  inputLabel: {
    ...typography.caption,
    color: colors.textSecondary,
    fontWeight: '700',
    marginBottom: 4,
    marginTop: spacing.sm,
  },
  textInput: {
    backgroundColor: '#FFFFFF',
    borderColor: colors.cardBorder,
    borderWidth: 1,
    borderRadius: borderRadius.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    ...typography.bodyMedium,
    color: colors.textPrimary,
  },
  textArea: {
    height: 70,
    textAlignVertical: 'top',
  },
  gateNoticeBox: {
    backgroundColor: '#FFF8E7',
    borderColor: colors.saffron,
    borderWidth: 1,
    borderRadius: borderRadius.sm,
    padding: spacing.sm,
    marginTop: spacing.md,
    marginBottom: spacing.lg,
  },
  gateNoticeTitle: {
    ...typography.caption,
    color: colors.deepMaroon,
    fontWeight: '800',
    marginBottom: 2,
  },
  gateNoticeText: {
    fontSize: 11,
    color: colors.textSecondary,
    lineHeight: 16,
  },
  startBtn: {
    backgroundColor: colors.saffron,
    borderRadius: borderRadius.md,
    paddingVertical: spacing.lg,
    alignItems: 'center',
  },
  startBtnText: {
    ...typography.button,
    color: colors.warmIvory,
    fontSize: 16,
    fontWeight: '800',
    letterSpacing: 0.8,
  },
});
