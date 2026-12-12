import React, { useState, useEffect, useRef } from 'react';
import {
  StyleSheet,
  View,
  Text,
  TextInput,
  TouchableOpacity,
  ScrollView,
  ActivityIndicator,
  Platform,
  PermissionsAndroid,
  Alert,
  StatusBar,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ViharMap } from '../../../shared/components/ViharMap';
import Geolocation from 'react-native-geolocation-service';
import { colors } from '../../../core/theme/colors';
import { typography } from '../../../core/theme/typography';
import { borderRadius, spacing, shadows } from '../../../core/theme/spacing';
import { ArrowLeftIcon } from '../../../shared/components/CustomSvgIcons';
import { t } from '../../../core/localization/i18n';
import { olaMapsService } from '../services/olaMapsService';
import { AiOrchestrator } from '../../ai/AiOrchestrator';
import { BriefingCard } from '../components/BriefingCard';
import { JAIN_UPASHRAYS } from '../../../core/constants/jainUpashrays';
import { batteryService } from '../../../core/services/batteryService';
import { checkRouteEndpoints } from '../services/routeRules';

// Default map center (Surat central)
const DEFAULT_CENTER = {
  latitude: 21.1959,
  longitude: 72.8302,
  latitudeDelta: 0.04,
  longitudeDelta: 0.04,
};

export const ChooseRouteScreen = ({ navigation, route: navRoute }) => {
  // mode: 'START' (default) | 'SCHEDULE' | 'EDIT' (change the route of a scheduled Vihar)
  const flowMode = navRoute?.params?.mode || 'START';
  const editVihar = navRoute?.params?.editVihar || null;
  const mapRef = useRef(null);
  const insets = useSafeAreaInsets();
  const [bottomSheetHeight, setBottomSheetHeight] = useState(0);

  // GPS State
  const [currentPosition, setCurrentPosition] = useState(null);
  const [isLocating, setIsLocating] = useState(true);
  const [permissionGranted, setPermissionGranted] = useState(false);

  // Origin & Destination State
  const [origin, setOrigin] = useState(navRoute?.params?.initialOrigin || null); // { name, latitude, longitude }
  const [destination, setDestination] = useState(navRoute?.params?.initialDestination || null);
  const [activePicker, setActivePicker] = useState(null); // 'origin' | 'destination' | null
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState([]);
  const [isSearching, setIsSearching] = useState(false);

  // Pin Drop Mode
  const [isPinDropMode, setIsPinDropMode] = useState(false);
  const [pinDropTarget, setPinDropTarget] = useState('destination');
  const [centerCoords, setCenterCoords] = useState(DEFAULT_CENTER);

  // Routes & Advice State
  const [routes, setRoutes] = useState([]);
  const [selectedRouteIndex, setSelectedRouteIndex] = useState(0);
  const [isRouting, setIsRouting] = useState(false);
  const [weatherData, setWeatherData] = useState(null);
  const [briefing, setBriefing] = useState(null);

  // 1. Check & Request Permissions on Mount
  useEffect(() => {
    requestLocationPermission();
  }, []);

  const requestLocationPermission = async () => {
    setIsLocating(true);
    if (Platform.OS === 'android') {
      try {
        const granted = await PermissionsAndroid.request(
          PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION,
          {
            title: 'Location Permission Required',
            message:
              'Jinaarya Vihar Setu requires your precise location to verify the Vihar starting point and ensure safety.',
            buttonPositive: 'Grant Permission',
          }
        );
        if (granted === PermissionsAndroid.RESULTS.GRANTED) {
          setPermissionGranted(true);
          getFreshLocation();
        } else {
          setIsLocating(false);
          Alert.alert(
            'Permission Denied',
            'GPS location is required to verify the starting point of Vihar seva.'
          );
        }
      } catch (err) {
        console.warn(err);
        setIsLocating(false);
      }
    } else {
      setPermissionGranted(true);
      getFreshLocation();
    }
  };

  const getFreshLocation = () => {
    Geolocation.getCurrentPosition(
      (pos) => {
        const userLoc = {
          latitude: pos.coords.latitude,
          longitude: pos.coords.longitude,
          accuracy: pos.coords.accuracy,
          speed: pos.coords.speed,
          heading: pos.coords.heading,
          // ISO text, not a Date: this object is passed in navigation params (must be serializable).
          fixTime: new Date(pos.timestamp).toISOString(),
          isMock: Boolean(pos.mocked),
        };
        setCurrentPosition(userLoc);
        setIsLocating(false);

        // Auto-center map on user
        if (mapRef.current) {
          mapRef.current.animateToRegion({
            latitude: userLoc.latitude,
            longitude: userLoc.longitude,
            latitudeDelta: 0.015,
            longitudeDelta: 0.015,
          });
        }

        // Default origin to current location if not set
        if (!origin) {
          olaMapsService.reverseGeocode(userLoc.latitude, userLoc.longitude).then((res) => {
            setOrigin({
              name: res.name || 'My Current Location',
              address: res.address,
              latitude: userLoc.latitude,
              longitude: userLoc.longitude,
              isCurrentLocation: true,
            });
          });
        }
      },
      (err) => {
        console.warn('[ChooseRouteScreen] GPS Error:', err);
        setIsLocating(false);
        // Fallback to Surat Central
        if (!origin) {
          const defaultUpashray = JAIN_UPASHRAYS[0];
          setOrigin({
            name: defaultUpashray.name,
            address: defaultUpashray.area,
            latitude: defaultUpashray.lat,
            longitude: defaultUpashray.lng,
          });
        }
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 10000 }
    );
  };

  // 2. Search Places Handler (debounced, ignores out-of-order responses)
  const searchTimerRef = useRef(null);
  const searchSeqRef = useRef(0);
  const routeSeqRef = useRef(0);
  const [routeNotice, setRouteNotice] = useState(null);

  useEffect(() => () => searchTimerRef.current && clearTimeout(searchTimerRef.current), []);

  const handleSearch = (text) => {
    setSearchQuery(text);
    if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    if (!text.trim()) {
      searchSeqRef.current += 1;
      setSearchResults([]);
      setIsSearching(false);
      return;
    }
    setIsSearching(true);
    searchTimerRef.current = setTimeout(async () => {
      const seq = ++searchSeqRef.current;
      const { data } = await olaMapsService.searchPlaces(
        text,
        currentPosition?.latitude,
        currentPosition?.longitude
      );
      if (seq !== searchSeqRef.current) return;
      setSearchResults(data || []);
      setIsSearching(false);
    }, 350);
  };

  const selectPlace = async (place) => {
    const picker = activePicker;
    let latitude = place.latitude;
    let longitude = place.longitude;
    let address = place.description;

    // Ola autocomplete results may only carry a placeId – resolve coordinates first.
    if (latitude == null || longitude == null) {
      setIsSearching(true);
      const details = await olaMapsService.getPlaceDetails(place);
      setIsSearching(false);
      if (!details || details.latitude == null) {
        Alert.alert('Location unavailable', 'Could not get coordinates for this place. Please choose another result or drop a pin.');
        return;
      }
      latitude = details.latitude;
      longitude = details.longitude;
      address = details.address || address;
    }

    const selected = { name: place.name, address, latitude: Number(latitude), longitude: Number(longitude) };
    if (picker === 'origin') {
      setOrigin(selected);
    } else {
      setDestination(selected);
    }

    setActivePicker(null);
    setSearchQuery('');
    setSearchResults([]);
  };

  // 3. Fetch Walking Route when Origin & Destination are set
  useEffect(() => {
    if (origin && destination) {
      fetchRoute();
    }
  }, [origin?.latitude, origin?.longitude, destination?.latitude, destination?.longitude]);

  const fetchRoute = async () => {
    if (!origin || !destination) return;
    const seq = ++routeSeqRef.current;
    // Same (or almost the same) place for start and destination: no route, tell her why.
    const endpoints = checkRouteEndpoints(origin, destination);
    if (!endpoints.ok) {
      setIsRouting(false);
      setRoutes([]);
      setRouteNotice(null);
      Alert.alert('Choose a different destination', endpoints.message);
      return;
    }
    setIsRouting(true);
    setRouteNotice(null);

    const { data, error, source } = await olaMapsService.getWalkingRoute(origin, destination);
    if (seq !== routeSeqRef.current) return;
    setIsRouting(false);

    if (!data || data.length === 0) {
      setRoutes([]);
      Alert.alert('Route not found', error?.message || 'Could not find a walking route. Try different places.');
      return;
    }

    setRoutes(data);
    setSelectedRouteIndex(0);
    setRouteNotice(
      source === 'FALLBACK' || data[0].isApproximate
        ? 'Ola Maps route unavailable (no internet or API key) – showing an approximate straight-line route. Only the 500 m deviation alert will be used.'
        : null
    );

    const selected = data[0];
    const midIdx = Math.floor(selected.coordinates.length / 2);
    const midPoint = selected.coordinates[midIdx] || origin;
    olaMapsService
      .getWeatherSummary(midPoint.latitude, midPoint.longitude)
      .then((weather) => {
        if (!weather || seq !== routeSeqRef.current) return;
        setWeatherData(weather);
        const briefingOutput = AiOrchestrator.generateBriefing({
          navContext: {
            routeProgressMeters: 0,
            totalDistanceMeters: selected.distanceMeters,
            currentSpeedKmph: 4.5,
            sunsetTime: weather.sunset,
          },
          weatherData: weather,
          safetyContext: {
            batteryPercentage: batteryService.getSnapshot().level,
            networkStatus: 'ONLINE',
            gpsAccuracyMeters: currentPosition?.accuracy || 5,
          },
        });
        setBriefing(briefingOutput);
      })
      .catch((e) => console.warn('[ChooseRoute] weather failed:', e?.message));
  };

  const handleUseMyLocation = () => {
    if (currentPosition) {
      setOrigin({
        name: 'My Current Location',
        latitude: currentPosition.latitude,
        longitude: currentPosition.longitude,
        isCurrentLocation: true,
      });
      setActivePicker(null);
    } else {
      getFreshLocation();
    }
  };

  const handleConfirmPinDrop = async () => {
    const { latitude, longitude } = centerCoords;
    const target = pinDropTarget;
    setIsPinDropMode(false);
    let name = `Pinned Location (${latitude.toFixed(4)}, ${longitude.toFixed(4)})`;
    let address;
    try {
      const res = await olaMapsService.reverseGeocode(latitude, longitude);
      if (res?.name) name = res.name;
      address = res?.address;
    } catch {
      // keep coordinate label
    }
    const selected = { name, address, latitude, longitude };
    if (target === 'origin') {
      setOrigin(selected);
    } else {
      setDestination(selected);
    }
  };

  const handleNextToDetails = () => {
    if (!origin || !destination) {
      Alert.alert('Incomplete Route', 'Please select both Starting Point and Destination.');
      return;
    }
    const endpoints = checkRouteEndpoints(origin, destination);
    if (!endpoints.ok) {
      Alert.alert('Choose a different destination', endpoints.message);
      return;
    }
    if (!routes.length) {
      Alert.alert('No route yet', 'Please wait for the walking route, or choose different places.');
      return;
    }
    const activeRoute = routes[selectedRouteIndex] || routes[0];
    navigation.navigate({
      name: 'ViharDetails',
      params: {
        origin,
        destination,
        route: activeRoute,
        weatherData,
        currentPosition,
        mode: flowMode,
        editVihar,
      },
      // EDIT: go back to the open details screen with the new route instead of stacking a new one.
      merge: true,
    });
  };

  const currentRoute = routes[selectedRouteIndex] || null;
  const topOffset = Math.max(insets.top, 28) + 8;
  const bottomOffset = Math.max(insets.bottom, 16);

  const handleSwapEndpoints = () => {
    if (!origin || !destination) return;
    const prevOrigin = origin;
    setOrigin(destination);
    setDestination(prevOrigin);
  };

  const defaultUpashrayResults = !searchQuery.trim()
    ? JAIN_UPASHRAYS.slice(0, 6).map((u) => ({
        id: `preset_${u.id}`,
        name: u.name,
        description: `${u.area}, ${u.city}`,
        latitude: u.lat,
        longitude: u.lng,
        isUpashray: true,
      }))
    : [];
  const visibleResults = searchQuery.trim() ? searchResults : defaultUpashrayResults;

  return (
    <View style={styles.container}>
      <StatusBar barStyle="dark-content" translucent backgroundColor="transparent" />

      {/* Full-Screen Interactive Map (MapLibre; Ola Maps data for search & routes) */}
      <ViharMap
        style={[StyleSheet.absoluteFillObject, { borderRadius: 0 }]}
        height="100%"
        routes={routes.map((r, idx) => ({ ...r, id: r.id || `r${idx}` }))}
        selectedRouteId={routes[selectedRouteIndex] ? routes[selectedRouteIndex].id || `r${selectedRouteIndex}` : null}
        livePosition={currentPosition}
        source={origin}
        destination={destination}
        onRegionChange={(center) => setCenterCoords((prev) => ({ ...prev, ...center }))}
        onPress={(coord) => {
          if (isPinDropMode) setCenterCoords((prev) => ({ ...prev, ...coord }));
        }}
      />

      {/* Crosshair for Pin Drop Mode */}
      {isPinDropMode && (
        <View pointerEvents="none" style={styles.crosshairContainer}>
          <Text style={styles.crosshairPin}>📍</Text>
        </View>
      )}

      {/* Top Floating Controls */}
      <View style={[styles.topContainer, { top: topOffset }]}>
        {isRouting && (
          <View style={[styles.locatingBanner, shadows.subtle]}>
            <ActivityIndicator size="small" color={colors.saffron} />
            <Text style={styles.locatingText}>Finding best walking routes (Ola Maps)...</Text>
          </View>
        )}

        {/* Finding GPS Banner */}
        {isLocating && (
          <View style={[styles.locatingBanner, shadows.subtle]}>
            <ActivityIndicator size="small" color={colors.saffron} />
            <Text style={styles.locatingText}>Finding your precise location...</Text>
          </View>
        )}

        {/* Origin & Destination Card */}
        {!isPinDropMode && (
          <View style={[styles.routeCard, shadows.elevated]}>
            {/* Back Button */}
            <TouchableOpacity
              style={styles.cardBackBtn}
              onPress={() => navigation.goBack()}
              activeOpacity={0.7}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            >
              <ArrowLeftIcon size={20} color={colors.deepMaroon} />
            </TouchableOpacity>

            {/* Timeline Dots + Connector */}
            <View style={styles.connectorCol}>
              <View style={[styles.dot, { backgroundColor: colors.statusSafe }]} />
              <View style={styles.connectorLine} />
              <View style={[styles.dot, { backgroundColor: colors.deepMaroon }]} />
            </View>

            {/* Inputs Column */}
            <View style={styles.inputsCol}>
              <TouchableOpacity
                style={styles.locationRow}
                activeOpacity={0.7}
                onPress={() => {
                  setActivePicker('origin');
                  setSearchQuery('');
                }}
              >
                <Text style={styles.locationLabel}>START POINT</Text>
                <Text
                  style={[styles.locationValue, !origin && styles.locationPlaceholder]}
                  numberOfLines={1}
                >
                  {origin ? origin.name : 'Select starting upashray or place...'}
                </Text>
              </TouchableOpacity>

              <View style={styles.divider} />

              <TouchableOpacity
                style={styles.locationRow}
                activeOpacity={0.7}
                onPress={() => {
                  setActivePicker('destination');
                  setSearchQuery('');
                }}
              >
                <Text style={styles.locationLabel}>DESTINATION</Text>
                <Text
                  style={[styles.locationValue, !destination && styles.locationPlaceholder]}
                  numberOfLines={1}
                >
                  {destination ? destination.name : 'Tap to choose destination upashray...'}
                </Text>
              </TouchableOpacity>
            </View>

            {/* Swap Origin/Destination Button */}
            {origin && destination ? (
              <TouchableOpacity
                style={styles.swapBtn}
                onPress={handleSwapEndpoints}
                activeOpacity={0.7}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              >
                <Text style={styles.swapIcon}>⇅</Text>
              </TouchableOpacity>
            ) : null}
          </View>
        )}

        {/* Pin Drop Mode Banner */}
        {isPinDropMode && (
          <View style={[styles.pinDropBanner, shadows.elevated]}>
            <Text style={styles.pinDropTitle}>Drag map to position pin</Text>
            <View style={styles.pinDropBtnRow}>
              <TouchableOpacity
                style={styles.pinDropCancelBtn}
                onPress={() => setIsPinDropMode(false)}
              >
                <Text style={styles.pinDropCancelText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.pinDropConfirmBtn}
                onPress={handleConfirmPinDrop}
              >
                <Text style={styles.pinDropConfirmText}>Confirm Pin</Text>
              </TouchableOpacity>
            </View>
          </View>
        )}
      </View>

      {/* Floating My-Location Button */}
      {!activePicker && (
        <TouchableOpacity
          style={[
            styles.myLocationBtn,
            shadows.card,
            {
              bottom:
                !isPinDropMode && currentRoute
                  ? Math.max(bottomSheetHeight, 260) + 14
                  : bottomOffset + 74,
            },
          ]}
          onPress={getFreshLocation}
          activeOpacity={0.8}
        >
          <Text style={styles.myLocationIcon}>🎯</Text>
        </TouchableOpacity>
      )}

      {/* Helpful Prompt Pill when Destination not yet picked */}
      {!activePicker && !isPinDropMode && !currentRoute && !isRouting && (
        <TouchableOpacity
          style={[styles.promptPill, shadows.elevated, { bottom: bottomOffset + 12 }]}
          activeOpacity={0.85}
          onPress={() => {
            setActivePicker('destination');
            setSearchQuery('');
          }}
        >
          <Text style={styles.promptPillText}>
            🏛️ Tap Destination above to choose Upashray or drop a pin
          </Text>
        </TouchableOpacity>
      )}

      {/* Place Search Modal / Sheet */}
      {activePicker && (
        <View style={[styles.searchSheet, { paddingTop: topOffset, paddingBottom: bottomOffset }]}>
          <View style={styles.searchHeader}>
            <TextInput
              style={styles.searchInput}
              placeholder={`Search ${activePicker === 'origin' ? 'starting place' : 'destination'}...`}
              placeholderTextColor={colors.textMuted}
              value={searchQuery}
              onChangeText={handleSearch}
              autoFocus
            />
            <TouchableOpacity onPress={() => setActivePicker(null)} style={styles.searchCloseBtn}>
              <Text style={styles.searchCloseText}>Cancel</Text>
            </TouchableOpacity>
          </View>

          {/* Shortcut: Use Current Location */}
          {activePicker === 'origin' && (
            <TouchableOpacity style={styles.shortcutItem} onPress={handleUseMyLocation}>
              <Text style={styles.shortcutIcon}>📍</Text>
              <Text style={styles.shortcutText}>Use my current location</Text>
            </TouchableOpacity>
          )}

          {/* Shortcut: Drop a pin on map */}
          <TouchableOpacity
            style={styles.shortcutItem}
            onPress={() => {
              setPinDropTarget(activePicker);
              setIsPinDropMode(true);
              setActivePicker(null);
            }}
          >
            <Text style={styles.shortcutIcon}>📌</Text>
            <Text style={styles.shortcutText}>Drop a pin on map</Text>
          </TouchableOpacity>

          {!searchQuery.trim() && (
            <Text style={styles.sectionHint}>POPULAR JAIN UPASHRAYS</Text>
          )}

          {/* Results List */}
          <ScrollView style={styles.resultsList} keyboardShouldPersistTaps="handled">
            {isSearching && <ActivityIndicator color={colors.saffron} style={{ margin: 16 }} />}
            {visibleResults.map((item) => (
              <TouchableOpacity
                key={item.id}
                style={styles.resultItem}
                onPress={() => selectPlace(item)}
              >
                <Text style={styles.resultIcon}>{item.isUpashray ? '🏛️' : '📍'}</Text>
                <View style={styles.resultTextCol}>
                  <Text style={styles.resultName}>{item.name}</Text>
                  <Text style={styles.resultDesc} numberOfLines={1}>
                    {item.description}
                  </Text>
                </View>
              </TouchableOpacity>
            ))}
          </ScrollView>
        </View>
      )}

      {/* Bottom Route Preview Sheet */}
      {!activePicker && !isPinDropMode && currentRoute && (
        <View
          style={[styles.bottomSheet, shadows.elevated, { paddingBottom: bottomOffset }]}
          onLayout={(e) => setBottomSheetHeight(e.nativeEvent.layout.height)}
        >
          <View style={styles.sheetHandle} />

          {/* Route Stats Summary */}
          <View style={styles.statsRow}>
            <View style={{ flex: 1, paddingRight: spacing.sm }}>
              <Text style={styles.routeDistance}>{currentRoute.distanceKm} km</Text>
              <Text style={styles.routeDuration} numberOfLines={1}>
                ~{currentRoute.durationMinutes} mins · ETA{' '}
                {new Date(currentRoute.etaDate).toLocaleTimeString([], {
                  hour: '2-digit',
                  minute: '2-digit',
                })}
              </Text>
            </View>

            {/* Alternatives Picker */}
            {routes.length > 1 && (
              <View style={styles.routesTabs}>
                {routes.map((r, idx) => (
                  <TouchableOpacity
                    key={r.id || idx}
                    onPress={() => setSelectedRouteIndex(idx)}
                    style={[
                      styles.routeTab,
                      selectedRouteIndex === idx && styles.routeTabActive,
                    ]}
                  >
                    <Text
                      style={[
                        styles.routeTabText,
                        selectedRouteIndex === idx && styles.routeTabTextActive,
                      ]}
                    >
                      {r.isBest ? 'Best' : `Alt ${idx}`}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>
            )}
          </View>

          {/* Scrollable Advisory Section so CTA button never overflows/clips */}
          <ScrollView
            style={styles.sheetScroll}
            contentContainerStyle={styles.sheetScrollContent}
            showsVerticalScrollIndicator={false}
            nestedScrollEnabled
          >
            {routeNotice ? (
              <View style={styles.highwayWarningBox}>
                <Text style={styles.highwayWarningText}>{routeNotice}</Text>
              </View>
            ) : null}

            {/* Mandatory Safety Note */}
            <View style={styles.highwayWarningBox}>
              <Text style={styles.highwayWarningText}>
                ⚠️ Route follows roads and may include highways. Check the road before starting.
              </Text>
            </View>

            {/* Advisory Briefing Card */}
            {briefing && <BriefingCard briefing={briefing} />}
          </ScrollView>

          {/* Pinned Next Button */}
          <TouchableOpacity
            style={styles.nextBtn}
            onPress={handleNextToDetails}
            activeOpacity={0.85}
          >
            <Text style={styles.nextBtnText}>
              {flowMode === 'START' ? 'Next: Vihar Details ➔' : 'Next: Schedule Details ➔'}
            </Text>
          </TouchableOpacity>
        </View>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.background,
  },
  topContainer: {
    position: 'absolute',
    top: 36,
    left: 14,
    right: 14,
    zIndex: 10,
  },
  locatingBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: borderRadius.sm,
    marginBottom: 8,
    alignSelf: 'center',
    gap: 8,
  },
  locatingText: {
    ...typography.caption,
    color: colors.textSecondary,
    fontWeight: '600',
  },
  routeCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderRadius: borderRadius.md,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.sm,
    borderColor: colors.cardBorder,
    borderWidth: 1,
  },
  cardBackBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: colors.softCream,
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: spacing.xs,
  },
  connectorCol: {
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: spacing.sm,
    paddingVertical: 6,
  },
  connectorLine: {
    width: 1.5,
    height: 24,
    backgroundColor: colors.cardBorder,
    marginVertical: 3,
  },
  inputsCol: {
    flex: 1,
  },
  locationRow: {
    paddingVertical: 4,
  },
  dot: {
    width: 9,
    height: 9,
    borderRadius: 4.5,
  },
  locationLabel: {
    fontSize: 9,
    fontWeight: '800',
    color: colors.textMuted,
    letterSpacing: 0.8,
  },
  locationValue: {
    ...typography.bodyMedium,
    fontSize: 13.5,
    color: colors.textPrimary,
    fontWeight: '600',
    marginTop: 1,
  },
  locationPlaceholder: {
    color: colors.textMuted,
    fontWeight: '500',
  },
  divider: {
    height: 1,
    backgroundColor: colors.surfaceBorder,
    marginVertical: 4,
  },
  swapBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: colors.softCream,
    justifyContent: 'center',
    alignItems: 'center',
    marginLeft: spacing.xs,
  },
  swapIcon: {
    fontSize: 16,
    fontWeight: '800',
    color: colors.deepMaroon,
  },
  myLocationBtn: {
    position: 'absolute',
    right: 16,
    bottom: 260,
    width: 46,
    height: 46,
    borderRadius: 23,
    backgroundColor: '#FFFFFF',
    justifyContent: 'center',
    alignItems: 'center',
    borderColor: colors.cardBorder,
    borderWidth: 1,
    zIndex: 10,
  },
  myLocationIcon: {
    fontSize: 21,
  },
  promptPill: {
    position: 'absolute',
    left: 16,
    right: 16,
    backgroundColor: '#FFFFFF',
    borderRadius: borderRadius.md,
    borderColor: colors.cardBorder,
    borderWidth: 1,
    paddingVertical: 12,
    paddingHorizontal: spacing.md,
    alignItems: 'center',
    zIndex: 10,
  },
  promptPillText: {
    ...typography.caption,
    color: colors.deepMaroon,
    fontWeight: '700',
    textAlign: 'center',
  },
  crosshairContainer: {
    position: 'absolute',
    top: '50%',
    left: '50%',
    marginLeft: -15,
    marginTop: -30,
    zIndex: 5,
  },
  crosshairPin: {
    fontSize: 32,
  },
  pinDropBanner: {
    backgroundColor: '#FFFFFF',
    borderRadius: borderRadius.md,
    padding: spacing.md,
    alignItems: 'center',
  },
  pinDropTitle: {
    ...typography.h4,
    color: colors.deepMaroon,
    marginBottom: spacing.sm,
  },
  pinDropBtnRow: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  pinDropCancelBtn: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: borderRadius.sm,
    backgroundColor: colors.surfaceSecondary,
  },
  pinDropCancelText: {
    ...typography.caption,
    color: colors.textPrimary,
    fontWeight: '700',
  },
  pinDropConfirmBtn: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: borderRadius.sm,
    backgroundColor: colors.saffron,
  },
  pinDropConfirmText: {
    ...typography.caption,
    color: colors.warmIvory,
    fontWeight: '800',
  },
  searchSheet: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: colors.background,
    zIndex: 20,
    paddingTop: 36,
  },
  sectionHint: {
    fontSize: 10,
    fontWeight: '800',
    color: colors.textMuted,
    letterSpacing: 0.9,
    paddingHorizontal: spacing.md,
    paddingTop: spacing.sm,
    paddingBottom: 4,
    backgroundColor: colors.background,
  },
  searchHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.md,
    paddingBottom: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: colors.surfaceBorder,
  },
  searchInput: {
    flex: 1,
    height: 44,
    backgroundColor: colors.surfaceSecondary,
    borderRadius: borderRadius.sm,
    paddingHorizontal: spacing.md,
    ...typography.bodyMedium,
    color: colors.textPrimary,
  },
  searchCloseBtn: {
    paddingLeft: spacing.md,
  },
  searchCloseText: {
    ...typography.caption,
    color: colors.deepMaroon,
    fontWeight: '700',
  },
  shortcutItem: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.surfaceBorder,
    backgroundColor: '#FFFDF7',
  },
  shortcutIcon: {
    fontSize: 18,
    marginRight: spacing.sm,
  },
  shortcutText: {
    ...typography.bodyMedium,
    color: colors.deepMaroon,
    fontWeight: '700',
  },
  resultsList: {
    flex: 1,
  },
  resultItem: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.surfaceBorder,
  },
  resultIcon: {
    fontSize: 20,
    marginRight: spacing.md,
  },
  resultTextCol: {
    flex: 1,
  },
  resultName: {
    ...typography.bodyMedium,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  resultDesc: {
    ...typography.caption,
    color: colors.textSecondary,
    marginTop: 2,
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
    maxHeight: '54%',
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
  sheetScrollContent: {
    paddingBottom: 4,
  },
  statsRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 6,
  },
  routeDistance: {
    ...typography.h3,
    fontSize: 20,
    color: colors.deepMaroon,
  },
  routeDuration: {
    ...typography.caption,
    color: colors.textSecondary,
    marginTop: 1,
  },
  routesTabs: {
    flexDirection: 'row',
    gap: 6,
  },
  routeTab: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: borderRadius.sm,
    backgroundColor: colors.surfaceSecondary,
    borderWidth: 1,
    borderColor: colors.cardBorder,
  },
  routeTabActive: {
    backgroundColor: colors.deepMaroon,
    borderColor: colors.deepMaroon,
  },
  routeTabText: {
    ...typography.caption,
    color: colors.textPrimary,
    fontWeight: '600',
  },
  routeTabTextActive: {
    color: colors.warmIvory,
    fontWeight: '800',
  },
  highwayWarningBox: {
    backgroundColor: '#FFF8E1',
    borderColor: colors.statusWarning,
    borderWidth: 1,
    borderRadius: borderRadius.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: 6,
    marginVertical: 4,
  },
  highwayWarningText: {
    fontSize: 10.5,
    color: '#795548',
    lineHeight: 14,
  },
  nextBtn: {
    backgroundColor: colors.saffron,
    borderRadius: borderRadius.md,
    paddingVertical: 14,
    alignItems: 'center',
    marginTop: spacing.xs,
    elevation: 2,
  },
  nextBtnText: {
    ...typography.button,
    color: colors.warmIvory,
    fontWeight: '800',
    fontSize: 15,
  },
});
