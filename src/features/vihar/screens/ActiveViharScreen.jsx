import React, { useState, useEffect, useRef } from 'react';
import {
  StyleSheet,
  View,
  Text,
  TouchableOpacity,
  ScrollView,
  Alert,
  Linking,
  Platform,
  StatusBar,
} from 'react-native';
import { EndViharDialog } from '../components/EndViharDialog';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ViharMap } from '../../../shared/components/ViharMap';
import { ArrowLeftIcon } from '../../../shared/components/CustomSvgIcons';
import { colors } from '../../../core/theme/colors';
import { typography } from '../../../core/theme/typography';
import { borderRadius, spacing, shadows } from '../../../core/theme/spacing';
import { locationTelemetryService, GPS_STATUS } from '../services/locationTelemetryService';
import { routeDeviationEngine, DEVIATION_TIERS } from '../services/routeDeviationEngine';
import { viharService } from '../services/viharService';
import { AiOrchestrator } from '../../ai/AiOrchestrator';
import { BriefingCard } from '../components/BriefingCard';
import { decodePolylineLatLng, progressAlongRoute, formatDistance } from '../../../core/geo/geoUtils';
import { useViharStore } from '../hooks/useViharStore';
import { useAuthStore } from '../../auth/hooks/useAuthStore';
import { batteryService } from '../../../core/services/batteryService';

export const ActiveViharScreen = ({ route, navigation }) => {
  const insets = useSafeAreaInsets();
  const { route: chosenRoute, weatherData } = route.params || {};
  const storeVihar = useViharStore((s) => s.activeVihar);
  const triggerEmergency = useViharStore((s) => s.triggerEmergency);
  const user = useAuthStore((s) => s.user);
  const vihar = storeVihar || route.params?.vihar || null;

  // Telemetry & GPS State
  const [telemetry, setTelemetry] = useState(locationTelemetryService.getTelemetrySnapshot());
  const [deviationInfo, setDeviationInfo] = useState(routeDeviationEngine.getSnapshot());

  // Briefing & Steps
  const [briefing, setBriefing] = useState(null);
  const [currentStepIndex, setCurrentStepIndex] = useState(0);
  const [remainingMeters, setRemainingMeters] = useState(
    (chosenRoute?.distanceKm || vihar?.total_distance_km || 0) * 1000
  );
  const [etaTime, setEtaTime] = useState(
    chosenRoute?.etaDate
      ? new Date(chosenRoute.etaDate).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : '--:--'
  );
  const [isEnding, setIsEnding] = useState(false);

  const plannedLatLng = React.useMemo(() => {
    if (chosenRoute?.coordinates?.length > 1) return chosenRoute.coordinates;
    if (vihar?.planned_route_polyline) {
      try {
        return decodePolylineLatLng(vihar.planned_route_polyline);
      } catch {
        return [];
      }
    }
    return [];
  }, [chosenRoute, vihar?.planned_route_polyline]);

  const plannedLngLat = React.useMemo(
    () => plannedLatLng.map((p) => [p.longitude, p.latitude]),
    [plannedLatLng]
  );

  // Cumulative distance at the end of each step, for turn-by-turn progress.
  const stepEnds = React.useMemo(() => {
    let acc = 0;
    return (chosenRoute?.steps || []).map((st) => {
      acc += Number(st.distanceMeters || st.distance || 0);
      return acc;
    });
  }, [chosenRoute]);

  useEffect(() => {
    const unsubTelemetry = locationTelemetryService.subscribe((snap) => {
      setTelemetry(snap);
      if (!snap.lastPosition || plannedLngLat.length < 2) return;

      const prog = progressAlongRoute(
        { latitude: snap.lastPosition.latitude, longitude: snap.lastPosition.longitude },
        plannedLngLat
      );
      setRemainingMeters(prog.remainingMeters);

      const speedKmh = Math.max(3.5, snap.lastPosition.speedKmh || 0);
      const eta = new Date(Date.now() + (prog.remainingMeters / 1000 / speedKmh) * 3600000);
      setEtaTime(eta.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));

      if (stepEnds.length > 0) {
        const idx = stepEnds.findIndex((end) => end > prog.progressMeters);
        setCurrentStepIndex(idx === -1 ? stepEnds.length - 1 : idx);
      }
    });

    const unsubDeviation = routeDeviationEngine.subscribe(setDeviationInfo);

    if (weatherData) {
      try {
        const b = AiOrchestrator.generateBriefing({
          navContext: {
            routeProgressMeters: 0,
            totalDistanceMeters: (chosenRoute?.distanceKm || 4.5) * 1000,
            currentSpeedKmph: 4.5,
            sunsetTime: weatherData.sunset,
          },
          weatherData,
          safetyContext: {
            batteryPercentage: batteryService.getSnapshot().level,
            networkStatus: 'ONLINE',
            gpsAccuracyMeters: 5,
          },
        });
        setBriefing(b);
      } catch (e) {
        console.warn('[ActiveVihar] briefing failed:', e?.message);
      }
    }

    return () => {
      unsubTelemetry();
      unsubDeviation();
    };
  }, [plannedLngLat, stepEnds]);

  // Vihar ended elsewhere (another sevika of the group, Vihar tab or admin) → leave this screen.
  const hadStoreVihar = useRef(Boolean(storeVihar));
  const selfEndingRef = useRef(false);
  useEffect(() => {
    if (storeVihar) {
      hadStoreVihar.current = true;
      return;
    }
    if (isEnding || selfEndingRef.current) return;
    if (hadStoreVihar.current || (route.params?.vihar && !locationTelemetryService.isTracking)) {
      if (hadStoreVihar.current) {
        Alert.alert('Vihar ended', 'This Vihar was ended by another sevika of your group.');
      }
      navigation.reset({ index: 0, routes: [{ name: 'SevakTabs' }] });
    }
  }, [storeVihar]);

  const [endDialogVisible, setEndDialogVisible] = useState(false);
  const walkedKmForEnd = () => {
    const walkedKm = Math.max(
      0,
      ((chosenRoute?.distanceKm || vihar?.total_distance_km || 0) * 1000 - remainingMeters) / 1000
    );
    return Number((walkedKm || chosenRoute?.distanceKm || 0).toFixed(2));
  };

  const handleEndVihar = () => {
    if (!vihar?.id) return;
    setEndDialogVisible(true);
  };

  const handleViharEnded = async ({ endedOutside }) => {
    setIsEnding(true);
    setEndDialogVisible(false);
    // Store activeVihar is now null → useViharTrackingLifecycle stops GPS tracking.
    await locationTelemetryService.stopTracking();
    Alert.alert(
      'Jai Jinendra',
      endedOutside
        ? 'Vihar ended. Your reason has been sent to the Vihar Admin.'
        : 'Vihar Seva completed successfully. Punyanumodna!'
    );
    navigation.reset({ index: 0, routes: [{ name: 'SevakTabs' }] });
  };

  const handleManualSOS = () => {
    Alert.alert(
      'Trigger Emergency SOS',
      'This will broadcast an immediate critical alarm to your Vihar Admin, Super Admin and control room.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'TRIGGER SOS',
          style: 'destructive',
          onPress: async () => {
            const pos = telemetry.lastPosition;
            const res = await triggerEmergency({
              userId: user?.id,
              viharId: vihar?.id,
              latitude: pos?.latitude ?? vihar?.source_lat,
              longitude: pos?.longitude ?? vihar?.source_lng,
              batteryPercentage: telemetry.batteryPercentage,
              triggerType: 'MANUAL_SOS',
              notes: 'SOS raised from live navigation screen',
            });
            Alert.alert(
              res ? 'SOS sent' : 'SOS failed',
              res
                ? 'Admins have been alerted with your live location.'
                : 'Could not reach the server. Call 112 or your admin directly.',
              res
                ? [{ text: 'OK' }]
                : [
                  { text: 'Call 112', onPress: () => Linking.openURL('tel:112') },
                  { text: 'Close', style: 'cancel' },
                ]
            );
          },
        },
      ]
    );
  };

  const steps = chosenRoute?.steps || [];
  const currentStep = steps[currentStepIndex] || {
    instruction: 'Proceed along the planned Vihar route',
    distanceMeters: remainingMeters,
  };

  const topOffset = Math.max(insets.top, 28) + 8;
  const bottomOffset = Math.max(insets.bottom, 16);

  return (
    <View style={styles.container}>
      <StatusBar barStyle="dark-content" translucent backgroundColor="transparent" />
      {/* Active Tracking Map (MapLibre, no Google key needed) */}
      <ViharMap
        style={[StyleSheet.absoluteFillObject, { borderRadius: 0 }]}
        height="100%"
        routes={plannedLatLng.length > 1 ? [{ id: 'planned', coordinates: plannedLatLng }] : []}
        selectedRouteId="planned"
        traveledPath={telemetry.traveledPath}
        livePosition={telemetry.lastPosition}
        source={vihar?.source_lat != null ? { latitude: vihar.source_lat, longitude: vihar.source_lng } : null}
        destination={vihar?.dest_lat != null ? { latitude: vihar.dest_lat, longitude: vihar.dest_lng } : null}
        followUser={Boolean(telemetry.lastPosition)}
      />

      {/* Top Floating Heads-Up Display */}
      <View style={[styles.topHud, { top: topOffset }]}>
        {/* Route Deviation Banner: 50 / 100 / 500 m */}
        {deviationInfo.level > 0 && !telemetry.holdActive && (
          <View
            style={[
              styles.deviationBanner,
              deviationInfo.level >= 2 ? styles.deviationBannerHigh : styles.deviationBannerWarning,
            ]}
          >
            <Text style={styles.deviationBannerText}>
              {deviationInfo.level >= 3 ? 'CRITICAL' : 'Wrong direction'}: {deviationInfo.deviationMeters} m off the route.
              {deviationInfo.level >= 3 ? ' Admins informed.' : ' Please turn back.'}
            </Text>
          </View>
        )}
        {!deviationInfo.hasRoute ? (
          <View style={[styles.deviationBanner, styles.deviationBannerWarning]}>
            <Text style={styles.deviationBannerText}>Loading planned route… deviation alerts start once it is ready.</Text>
          </View>
        ) : null}

        {/* Turn-by-Turn Instruction Banner */}
        <View style={[styles.navBanner, shadows.elevated]}>
          <TouchableOpacity
            style={styles.hudBackBtn}
            onPress={() => navigation.goBack()}
            activeOpacity={0.7}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          >
            <ArrowLeftIcon size={20} color={colors.deepMaroon} />
          </TouchableOpacity>
          <Text style={styles.navManeuverIcon}>➔</Text>
          <View style={styles.navTextCol}>
            <Text style={styles.navInstruction} numberOfLines={2}>
              {currentStep.instruction}
            </Text>
            <Text style={styles.navDist}>In {formatDistance(currentStep.distanceMeters)}</Text>
          </View>
          {/* Status Chips */}
          <View style={styles.statusChipsCol}>
            <View style={styles.batteryChip}>
              <Text style={styles.chipSmallText}>🔋 {telemetry.batteryPercentage}%</Text>
            </View>
            <View
              style={[
                styles.networkChip,
                telemetry.networkStatus === 'ONLINE' ? styles.chipOnline : styles.chipOffline,
              ]}
            >
              <Text style={styles.chipSmallText}>{telemetry.networkStatus}</Text>
            </View>
          </View>
        </View>
      </View>

      {/* Bottom Floating Control Sheet */}
      <View style={[styles.bottomSheet, shadows.elevated, { paddingBottom: bottomOffset }]}>
        <View style={styles.sheetHandle} />
        {/* Progress & Speed Stats */}
        <View style={styles.statsRow}>
          <View style={styles.statCol}>
            <Text style={styles.statVal}>{formatDistance(remainingMeters)}</Text>
            <Text style={styles.statLbl}>Remaining</Text>
          </View>
          <View style={styles.statDivider} />
          <View style={styles.statCol}>
            <Text style={styles.statVal}>{etaTime}</Text>
            <Text style={styles.statLbl}>Projected ETA</Text>
          </View>
          <View style={styles.statDivider} />
          <View style={styles.statCol}>
            <Text style={styles.statVal}>
              {(telemetry.lastPosition?.speedKmh || 4.2).toFixed(1)} km/h
            </Text>
            <Text style={styles.statLbl}>Walking Pace</Text>
          </View>
        </View>

        {/* Scrollable Advisory Briefing Card */}
        {briefing ? (
          <ScrollView
            style={styles.sheetScroll}
            showsVerticalScrollIndicator={false}
            nestedScrollEnabled
          >
            <BriefingCard briefing={briefing} />
          </ScrollView>
        ) : null}

        {/* Action Button Row */}
        <View style={styles.actionBtnRow}>
          {/* SOS Button */}
          <TouchableOpacity
            style={styles.sosBtn}
            onPress={handleManualSOS}
            activeOpacity={0.8}
          >
            <Text style={styles.sosBtnText}>🚨 SOS</Text>
          </TouchableOpacity>

          {/* End Vihar Button */}
          <TouchableOpacity
            style={[styles.endBtn, isEnding && { opacity: 0.6 }]}
            onPress={handleEndVihar}
            disabled={isEnding}
            activeOpacity={0.85}
          >
            <Text style={styles.endBtnText}>End Vihar</Text>
          </TouchableOpacity>
        </View>
      </View>

      <EndViharDialog
        visible={endDialogVisible}
        vihar={vihar}
        totalDistanceKm={endDialogVisible ? walkedKmForEnd() : undefined}
        onCancel={() => setEndDialogVisible(false)}
        onEnded={handleViharEnded}
        onSubmitting={(v) => { selfEndingRef.current = v; }}
      />
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.background,
  },
  topHud: {
    position: 'absolute',
    top: Platform.OS === 'ios' ? 44 : 16,
    left: 16,
    right: 16,
    zIndex: 10,
  },
  deviationBanner: {
    padding: spacing.sm,
    borderRadius: borderRadius.sm,
    marginBottom: 8,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  deviationBannerWarning: {
    backgroundColor: '#FFF8E1',
    borderColor: colors.statusWarning,
    borderWidth: 1,
  },
  deviationBannerHigh: {
    backgroundColor: '#FFEBEE',
    borderColor: colors.statusEmergency,
    borderWidth: 1.5,
  },
  deviationBannerText: {
    fontSize: 11,
    fontWeight: '800',
    color: colors.statusEmergency,
    flex: 1,
  },
  changeRouteBtn: {
    backgroundColor: colors.deepMaroon,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: borderRadius.sm,
  },
  changeRouteBtnText: {
    fontSize: 10,
    fontWeight: '700',
    color: colors.warmIvory,
  },
  navBanner: {
    backgroundColor: '#FFFFFF',
    borderRadius: borderRadius.md,
    borderColor: colors.cardBorder,
    borderWidth: 1,
    padding: spacing.md,
    flexDirection: 'row',
    alignItems: 'center',
  },
  hudBackBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: colors.softCream,
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: spacing.sm,
  },
  navManeuverIcon: {
    fontSize: 22,
    color: colors.deepMaroon,
    marginRight: spacing.sm,
  },
  navTextCol: {
    flex: 1,
  },
  navInstruction: {
    ...typography.bodyMedium,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  navDist: {
    ...typography.caption,
    color: colors.saffronDark,
    fontWeight: '800',
    marginTop: 2,
  },
  statusChipsCol: {
    alignItems: 'flex-end',
    gap: 4,
    marginLeft: spacing.sm,
  },
  batteryChip: {
    backgroundColor: colors.surfaceSecondary,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
  },
  networkChip: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
  },
  chipOnline: {
    backgroundColor: '#E8F5E9',
  },
  chipOffline: {
    backgroundColor: '#FFEBEE',
  },
  chipSmallText: {
    fontSize: 9,
    fontWeight: '800',
    color: colors.textPrimary,
  },
  puckOuter: {
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: 'rgba(217, 138, 43, 0.3)',
    justifyContent: 'center',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: colors.saffron,
  },
  puckInner: {
    width: 12,
    height: 12,
    borderRadius: 6,
    backgroundColor: colors.saffron,
  },
  bottomSheet: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    backgroundColor: '#FFFFFF',
    borderTopLeftRadius: borderRadius.xl,
    borderTopRightRadius: borderRadius.xl,
    paddingHorizontal: spacing.md,
    paddingTop: 10,
    borderTopWidth: 1,
    borderTopColor: colors.cardBorder,
    maxHeight: '50%',
  },
  sheetHandle: {
    width: 38,
    height: 4,
    borderRadius: 2,
    backgroundColor: colors.cardBorder,
    alignSelf: 'center',
    marginBottom: 8,
  },
  sheetScroll: {
    flexShrink: 1,
  },
  statsRow: {
    flexDirection: 'row',
    justifyContent: 'space-around',
    alignItems: 'center',
    paddingVertical: spacing.xs,
  },
  statCol: {
    alignItems: 'center',
  },
  statVal: {
    ...typography.h3,
    color: colors.deepMaroon,
  },
  statLbl: {
    ...typography.caption,
    color: colors.textSecondary,
    fontSize: 10,
  },
  statDivider: {
    width: 1,
    height: 24,
    backgroundColor: colors.surfaceBorder,
  },
  actionBtnRow: {
    flexDirection: 'row',
    gap: spacing.sm,
    marginTop: spacing.sm,
  },
  sosBtn: {
    backgroundColor: colors.statusEmergency,
    borderRadius: borderRadius.md,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.lg,
    justifyContent: 'center',
    alignItems: 'center',
  },
  sosBtnText: {
    ...typography.button,
    color: '#FFFFFF',
    fontWeight: '900',
  },
  endBtn: {
    flex: 1,
    backgroundColor: colors.deepMaroon,
    borderRadius: borderRadius.md,
    paddingVertical: spacing.md,
    alignItems: 'center',
  },
  endBtnText: {
    ...typography.button,
    color: colors.warmIvory,
    fontWeight: '800',
  },
  emergencyOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(184, 50, 50, 0.92)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: spacing.xl,
    zIndex: 100,
  },
  emergencyModalCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: borderRadius.lg,
    padding: spacing.xl,
    width: '100%',
    alignItems: 'center',
  },
  emergencyTitle: {
    ...typography.h2,
    color: colors.statusEmergency,
    marginBottom: spacing.xs,
  },
  emergencySub: {
    ...typography.bodyMedium,
    color: colors.textSecondary,
    textAlign: 'center',
    marginBottom: spacing.md,
  },
  countdownNumber: {
    fontSize: 56,
    fontWeight: '900',
    color: colors.statusEmergency,
  },
  secondsText: {
    ...typography.caption,
    color: colors.textMuted,
    marginBottom: spacing.lg,
  },
  callNowBtn: {
    backgroundColor: colors.statusEmergency,
    borderRadius: borderRadius.md,
    paddingVertical: spacing.md,
    width: '100%',
    alignItems: 'center',
    marginBottom: spacing.sm,
  },
  callNowText: {
    ...typography.button,
    color: '#FFFFFF',
    fontWeight: '800',
  },
  cancelEmergencyBtn: {
    paddingVertical: spacing.sm,
  },
  cancelEmergencyText: {
    ...typography.caption,
    color: colors.textMuted,
    fontWeight: '700',
  },
});
