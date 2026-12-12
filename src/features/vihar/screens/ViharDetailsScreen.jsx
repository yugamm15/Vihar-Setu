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
  Switch,
  Keyboard,
  NativeModules,
  TurboModuleRegistry,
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
import { useKeyboardAvoidance } from '../../../shared/hooks/useKeyboardHeight';
import { viharAlarmService } from '../services/viharAlarmService';
import {
  buildScheduleNotes,
  formatDateLabel,
  formatTime12,
  getViharDeparture,
  getWakeupAlarmDate,
  parseTime,
  parseViharNotes,
} from '../services/viharSchedule';
import { checkRouteEndpoints } from '../services/routeRules';

const MAX_SCHEDULE_DAYS = 90;

/**
 * Android's native date/time picker. Loaded lazily so an app build made before the picker was
 * added shows a clear message instead of crashing the screen.
 */
const openNativePicker = (options) => {
  try {
    if (!TurboModuleRegistry.get('RNCDatePicker') && !NativeModules.RNCDatePicker) {
      throw new Error('RNCDatePicker missing');
    }
    // eslint-disable-next-line global-require
    const { DateTimePickerAndroid } = require('@react-native-community/datetimepicker');
    DateTimePickerAndroid.open(options);
  } catch (e) {
    console.warn('[ViharDetails] date picker unavailable:', e?.message || e);
    Alert.alert(
      'Update the app',
      'The date and time picker needs the latest version of the app. Please reinstall the app and try again.'
    );
  }
};

/** Tappable field that opens a native date/time picker. */
const PickerField = ({ label, value, hint, onPress, style }) => (
  <View style={style}>
    <Text style={styles.inputLabel}>{label}</Text>
    <TouchableOpacity
      style={styles.pickerField}
      onPress={onPress}
      activeOpacity={0.75}
      accessibilityRole="button"
      accessibilityLabel={`${label}: ${value}. Tap to change`}
    >
      <Text style={styles.pickerValue} numberOfLines={1}>{value}</Text>
      <Text style={styles.pickerChevron}>▾</Text>
    </TouchableOpacity>
    {hint ? <Text style={styles.pickerHint}>{hint}</Text> : null}
  </View>
);

export const ViharDetailsScreen = ({ route, navigation }) => {
  const insets = useSafeAreaInsets();
  const {
    origin,
    destination,
    route: chosenRoute,
    weatherData,
    currentPosition,
    mode = 'START', // 'START' | 'SCHEDULE' | 'EDIT'
    editVihar = null,
  } = route.params || {};
  const isScheduling = mode === 'SCHEDULE' || mode === 'EDIT';
  const { user, profile } = useAuthStore();
  const { setActiveVihar, inviteSevikas, scheduleFutureVihar, updateScheduledVihar } = useViharStore();

  const routeMinutes = Number(chosenRoute?.durationMinutes) || 60;
  const saved = editVihar ? parseViharNotes(editVihar.notes) : null;

  const [sadhvijiName, setSadhvijiName] = useState(
    saved?.sadhvijiName || 'Pujya Sadhviji Mayurashriji Maharaj Saheb'
  );
  const [sadhvijiCount, setSadhvijiCount] = useState(saved?.sadhvijiCount || '2');

  // Departure (scheduled Vihars): default tomorrow 05:30 AM.
  const [departure, setDeparture] = useState(() => {
    const fromVihar = editVihar ? getViharDeparture(editVihar) : null;
    if (fromVihar) return fromVihar;
    const d = new Date(Date.now() + 24 * 60 * 60 * 1000);
    d.setHours(5, 30, 0, 0);
    return d;
  });

  // Expected arrival follows departure + walking time until the sevika picks it herself.
  const [arrivalManual, setArrivalManual] = useState(() => {
    if (!saved?.arrival) return null;
    const t = parseTime(saved.arrival);
    if (!t) return null;
    const d = new Date();
    d.setHours(t.hours, t.minutes, 0, 0);
    return d;
  });
  const autoArrival = new Date(
    (isScheduling ? departure.getTime() : Date.now()) + routeMinutes * 60000
  );
  const arrival = arrivalManual || autoArrival;

  const [notes, setNotes] = useState(saved?.notes || '');
  const [invitedSevikas, setInvitedSevikas] = useState([]);
  const [alarmOn, setAlarmOn] = useState(true);
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    if (mode === 'EDIT' && editVihar?.id) {
      viharAlarmService.isEnabled(editVihar.id).then(setAlarmOn);
    }
  }, [mode, editVihar?.id]);

  // Keep inputs near the bottom (notes, sevika number) visible above the keyboard.
  const scrollRef = useRef(null);
  const formKeyboard = useKeyboardAvoidance({ scrollRef });
  const [isStarting, setIsStarting] = useState(false);

  // Start Gate Dialog State
  const [gateDialogVisible, setGateDialogVisible] = useState(false);
  const [gateDistanceMeters, setGateDistanceMeters] = useState(0);
  const [isWaitingGps, setIsWaitingGps] = useState(false);

  // ---- Native pickers ---------------------------------------------------------
  const openDatePicker = () => {
    Keyboard.dismiss();
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    openNativePicker({
      value: departure,
      mode: 'date',
      minimumDate: today,
      maximumDate: new Date(Date.now() + MAX_SCHEDULE_DAYS * 24 * 60 * 60 * 1000),
      onChange: (event, picked) => {
        if (event.type !== 'set' || !picked) return;
        const next = new Date(departure);
        next.setFullYear(picked.getFullYear(), picked.getMonth(), picked.getDate());
        setDeparture(next);
      },
    });
  };

  const openTimePicker = (which) => {
    Keyboard.dismiss();
    const current = which === 'departure' ? departure : arrival;
    openNativePicker({
      value: current,
      mode: 'time',
      is24Hour: false,
      onChange: (event, picked) => {
        if (event.type !== 'set' || !picked) return;
        const next = new Date(which === 'departure' ? departure : current);
        next.setHours(picked.getHours(), picked.getMinutes(), 0, 0);
        if (which === 'departure') setDeparture(next);
        else setArrivalManual(next);
      },
    });
  };

  const alarmAt = getWakeupAlarmDate(departure);
  const alarmInPast = alarmAt.getTime() <= Date.now();

  // ---- Schedule / save ---------------------------------------------------------
  const handleSaveSchedule = async () => {
    if (!sadhvijiName.trim()) {
      Alert.alert('Sadhviji name needed', 'Please enter the name of Pujya Sadhviji Bhagwant.');
      return;
    }
    const count = Number(sadhvijiCount);
    if (!Number.isInteger(count) || count < 1 || count > 50) {
      Alert.alert('Check the number', 'Number of Sadhviji Bhagwants should be between 1 and 50.');
      return;
    }
    if (departure.getTime() <= Date.now() + 60 * 1000) {
      Alert.alert('Pick a later time', 'The departure date and time must be in the future.');
      return;
    }
    if (!origin || !destination) {
      Alert.alert('Route missing', 'Please choose the starting point and destination on the map.');
      return;
    }
    const endpoints = checkRouteEndpoints(origin, destination);
    if (!endpoints.ok) {
      Alert.alert('Choose a different destination', endpoints.message);
      return;
    }

    const payload = {
      title: `Vihar to ${destination.name}`,
      source_name: origin.name,
      source_lat: origin.latitude,
      source_lng: origin.longitude,
      dest_name: destination.name,
      dest_lat: destination.latitude,
      dest_lng: destination.longitude,
      total_distance_km: Number(chosenRoute?.distanceKm) || 0,
      estimated_duration_mins: routeMinutes,
      city: profile?.city || 'Surat',
      area: profile?.area || '',
      planned_route_polyline: chosenRoute?.overviewPolyline || null,
      notes: buildScheduleNotes({
        sadhvijiName,
        sadhvijiCount: count,
        departure,
        arrivalTime: formatTime12(arrival),
        notes,
      }),
    };

    setIsSaving(true);
    let vihar = null;
    if (mode === 'EDIT') {
      const ok = await updateScheduledVihar(user.id, editVihar.id, payload);
      if (ok) vihar = useViharStore.getState().scheduledVihars.find((v) => v.id === editVihar.id);
    } else {
      const ok = await scheduleFutureVihar(user.id, {
        ...payload,
        invitePhones: invitedSevikas.map((s) => s.phone),
      });
      if (ok) vihar = useViharStore.getState().scheduledVihars[0];
    }

    if (!vihar) {
      setIsSaving(false);
      Alert.alert(
        mode === 'EDIT' ? 'Could not save changes' : 'Could not schedule Vihar',
        useViharStore.getState().error || 'Please check your internet and try again.'
      );
      return;
    }

    // Wake-up alarm on this phone (the other sevikas get theirs when they accept).
    let alarmLine = '';
    await viharAlarmService.setEnabled(vihar, alarmOn && !alarmInPast);
    if (alarmOn && !alarmInPast) {
      const perms = await viharAlarmService.ensurePermissions();
      alarmLine = `\n\nWake-up alarm will ring at ${formatTime12(alarmAt)} (30 minutes before).`;
      if (!perms.notificationsOk) {
        alarmLine += '\nNotifications are turned off for this app, so the alarm cannot ring. Please allow notifications.';
      } else if (!perms.exactAlarmsOk) {
        alarmLine += '\nFor an on-time alarm, allow "Alarms & reminders" for this app.';
      }
    } else if (alarmInPast) {
      alarmLine = '\n\nDeparture is less than 30 minutes away, so no wake-up alarm is set.';
    }

    const inviteLine =
      mode === 'SCHEDULE' ? describeInviteResults(useViharStore.getState().lastInviteResults) : '';
    setIsSaving(false);

    navigation.navigate('SevakTabs', { screen: 'ViharTab' });
    const needsAlarmSetting = alarmOn && !alarmInPast && alarmLine.includes('Alarms & reminders');
    Alert.alert(
      mode === 'EDIT' ? 'Vihar updated' : 'Vihar scheduled',
      `${formatDateLabel(departure)} at ${formatTime12(departure)}\n${origin.name} → ${destination.name}${alarmLine}${inviteLine}`,
      needsAlarmSetting
        ? [
          { text: 'Later', style: 'cancel' },
          { text: 'Allow alarms', onPress: () => viharAlarmService.openExactAlarmSettings() },
        ]
        : [{ text: 'OK' }]
    );
  };

  const handleChangeRoute = () => {
    navigation.navigate('ChooseRoute', {
      mode,
      editVihar,
      initialOrigin: origin,
      initialDestination: destination,
    });
  };

  const handleStartVihar = () => {
    const endpoints = checkRouteEndpoints(origin, destination);
    if (!endpoints.ok) {
      Alert.alert('Choose a different destination', endpoints.message);
      return;
    }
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
            expected_arrival: arrival.toISOString(),
            notes: buildScheduleNotes({
              sadhvijiName,
              sadhvijiCount,
              arrivalTime: formatTime12(arrival),
              notes,
            }),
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
        title={mode === 'EDIT' ? 'Edit Scheduled Vihar' : isScheduling ? 'Schedule Vihar' : 'Vihar Seva Details'}
        subtitle={
          isScheduling
            ? 'Pick the date, time and details for this Vihar'
            : 'Confirm details before initiating live tracking'
        }
        showBack
        onBack={() => navigation.goBack()}
      />

      <ScrollView
        ref={scrollRef}
        onLayout={formKeyboard.onLayout}
        contentContainerStyle={[
          styles.content,
          { paddingBottom: Math.max(insets.bottom, 20) + 24 + formKeyboard.bottomInset },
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
          {mode === 'EDIT' ? (
            <TouchableOpacity onPress={handleChangeRoute} style={styles.changeRouteBtn} activeOpacity={0.75}>
              <Text style={styles.changeRouteText}>Change route on map</Text>
            </TouchableOpacity>
          ) : null}
        </View>

        {isScheduling ? (
          <>
            <Text style={styles.sectionTitle}>When is the Vihar?</Text>
            <View style={styles.pickerRow}>
              <PickerField
                label="Departure date"
                value={formatDateLabel(departure)}
                onPress={openDatePicker}
                style={styles.pickerDate}
              />
              <PickerField
                label="Departure time"
                value={formatTime12(departure)}
                onPress={() => openTimePicker('departure')}
                style={styles.pickerTime}
              />
            </View>
          </>
        ) : null}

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
          onChangeText={(v) => setSadhvijiCount(v.replace(/[^0-9]/g, '').slice(0, 2))}
          keyboardType="number-pad"
          maxLength={2}
          placeholder="2"
          placeholderTextColor={colors.textMuted}
        />

        {/* Expected Arrival (time picker) */}
        <PickerField
          label="Expected arrival time"
          value={formatTime12(arrival)}
          hint={arrivalManual ? 'Set by you' : `Auto: ${isScheduling ? 'departure' : 'now'} + ~${routeMinutes} min walk`}
          onPress={() => openTimePicker('arrival')}
        />

        {/* Input: Seva Notes */}
        <Text style={styles.inputLabel}>Additional Seva Notes (Optional)</Text>
        <TextInput
          style={[styles.textInput, styles.textArea]}
          value={notes}
          onChangeText={setNotes}
          onFocus={formKeyboard.onInputFocus}
          placeholder="Specific luggage, weather precautions, or intermediate upashray stops..."
          placeholderTextColor={colors.textMuted}
          multiline
          numberOfLines={3}
        />

        {/* Group Vihar: other sevikas walking the same route (edit: use the team card) */}
        {mode !== 'EDIT' ? (
          <SevikaInviteInput
            value={invitedSevikas}
            onChange={setInvitedSevikas}
            disabled={isStarting || isSaving}
            onInputFocus={formKeyboard.onInputFocus}
          />
        ) : null}

        {isScheduling ? (
          <View style={[styles.alarmBox, alarmOn && !alarmInPast && styles.alarmBoxOn]}>
            <View style={styles.alarmTextCol}>
              <Text style={styles.alarmTitle}>30-min wake-up alarm</Text>
              <Text style={styles.alarmSub}>
                {alarmInPast
                  ? 'Departure is less than 30 minutes away - no alarm.'
                  : alarmOn
                    ? `Rings at ${formatTime12(alarmAt)} with sound, even if the phone is locked.`
                    : 'Off - no alarm will ring on this phone.'}
              </Text>
            </View>
            <Switch
              value={alarmOn && !alarmInPast}
              disabled={alarmInPast}
              onValueChange={setAlarmOn}
              trackColor={{ false: colors.cardBorder, true: colors.saffron }}
              thumbColor={alarmOn && !alarmInPast ? colors.deepMaroon : '#f4f3f4'}
            />
          </View>
        ) : (
          <View style={styles.gateNoticeBox}>
          <Text style={styles.gateNoticeTitle}>📍 Start Gate Security Protocol</Text>
          <Text style={styles.gateNoticeText}>
            Physical presence within 100 meters of the starting point is verified at the moment of start. Live telemetry streams to community administrators automatically.
          </Text>
          </View>
        )}

        {/* Big Start Button */}
        <TouchableOpacity
          style={[styles.startBtn, isScheduling && styles.scheduleBtn]}
          onPress={isScheduling ? handleSaveSchedule : handleStartVihar}
          disabled={isStarting || isSaving}
          activeOpacity={0.85}
        >
          {isStarting || isSaving ? (
            <ActivityIndicator color={colors.warmIvory} />
          ) : (
            <Text style={styles.startBtnText}>
              {mode === 'EDIT' ? 'SAVE CHANGES' : isScheduling ? 'SCHEDULE VIHAR' : 'START VIHAR SEVA'}
            </Text>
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
  scheduleBtn: {
    backgroundColor: colors.deepMaroon,
  },
  changeRouteBtn: {
    alignSelf: 'flex-start',
    marginTop: spacing.sm,
    paddingVertical: 4,
  },
  changeRouteText: {
    ...typography.caption,
    color: colors.saffron,
    fontWeight: '800',
    textDecorationLine: 'underline',
  },
  sectionTitle: {
    ...typography.bodyMedium,
    color: colors.deepMaroon,
    fontWeight: '800',
    marginTop: spacing.xs,
  },
  pickerRow: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  pickerDate: {
    flex: 1.4,
  },
  pickerTime: {
    flex: 1,
  },
  pickerField: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#FFFFFF',
    borderColor: colors.cardBorder,
    borderWidth: 1,
    borderRadius: borderRadius.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  pickerValue: {
    ...typography.bodyMedium,
    color: colors.textPrimary,
    fontWeight: '700',
    flex: 1,
  },
  pickerChevron: {
    color: colors.textMuted,
    fontSize: 14,
    marginLeft: 6,
  },
  pickerHint: {
    fontSize: 11,
    color: colors.textMuted,
    marginTop: 3,
  },
  alarmBox: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderColor: colors.cardBorder,
    borderWidth: 1,
    borderRadius: borderRadius.sm,
    padding: spacing.md,
    marginTop: spacing.md,
    marginBottom: spacing.lg,
    gap: spacing.sm,
  },
  alarmBoxOn: {
    backgroundColor: '#FFF8E7',
    borderColor: colors.saffron,
  },
  alarmTextCol: {
    flex: 1,
  },
  alarmTitle: {
    ...typography.bodyMedium,
    color: colors.deepMaroon,
    fontWeight: '800',
  },
  alarmSub: {
    fontSize: 12,
    color: colors.textSecondary,
    lineHeight: 17,
    marginTop: 2,
  },
  startBtnText: {
    ...typography.button,
    color: colors.warmIvory,
    fontSize: 16,
    fontWeight: '800',
    letterSpacing: 0.8,
  },
});
