import { AppState, PermissionsAndroid, Platform } from 'react-native';
import Geolocation from 'react-native-geolocation-service';
import notifee, { AndroidImportance, AndroidForegroundServiceType } from '@notifee/react-native';
import { supabase } from '../../../core/config/supabase';
import { routeDeviationEngine } from './routeDeviationEngine';
import { stationaryWatchdogService } from './stationaryWatchdogService';
import { offlineSyncService } from './offlineSyncService';
import { olaMapsService } from './olaMapsService';
import { batteryService } from '../../../core/services/batteryService';
import { viharKeepAliveService } from './viharKeepAliveService';
import { GpsFixFilter, GPS_LIMITS } from './gpsFixFilter';

export const GPS_STATUS = {
  ACTIVE: 'ACTIVE',
  WEAK: 'WEAK',
  DISABLED: 'DISABLED',
  SEARCHING: 'SEARCHING',
};

const BATCH_INTERVAL_MS = 15000;
const KEEPALIVE_MS = 60000; // send a point at least once a minute even when standing still
const MAX_PATH_POINTS = 3000;

const uuidv4 = () =>
  'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });

/**
 * Live GPS telemetry for the active vihar.
 *  - watches the device position (foreground service so it keeps running with the screen off)
 *  - runs the route deviation engine (50 / 100 / 500 m) and the 5-minute halt watchdog
 *  - batches points to the ingest_locations_batch RPC every 15 s (offline queue as fallback),
 *    which stores vihar_locations and updates vihar_live_state that admins watch in realtime.
 *
 * Only one place should start/stop it: useViharTrackingLifecycle (mounted in SevakNavigator),
 * driven by useViharStore.activeVihar. Screens just subscribe.
 */
class LocationTelemetryService {
  constructor() {
    this.activeViharId = null;
    this.activeSubViharId = null;
    this.isTracking = false;
    this.watchId = null;
    this.batchTimerId = null;
    this.holdActive = false;

    this.gpsStatus = GPS_STATUS.SEARCHING;
    this.lastPosition = null;
    this.lastSentAt = 0;
    this.traveledPath = [];
    this.pendingBatch = [];
    this.batteryPercentage = 100;
    this.isCharging = false;
    this.appState = AppState.currentState || 'active';

    this.fixFilter = new GpsFixFilter();
    this.rejectedFixes = 0;

    this.listeners = new Set();
    this.appStateSubscription = null;
    this.startPromise = null;

    this.batteryUnsubscribe = batteryService.subscribe((status) => {
      if (typeof status?.level === 'number') {
        this.batteryPercentage = status.level;
        this.isCharging = Boolean(status.isCharging);
      }
    });
  }

  get networkStatus() {
    return offlineSyncService.isOnline ? 'ONLINE' : 'OFFLINE';
  }

  async ensurePermissions() {
    if (Platform.OS !== 'android') {
      const res = await Geolocation.requestAuthorization('always');
      return res === 'granted';
    }
    try {
      const fine = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION);
      if (fine !== PermissionsAndroid.RESULTS.GRANTED) return false;
      if (Platform.Version >= 33 && PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS) {
        await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
      }
      return true;
    } catch (e) {
      console.warn('[LocationTelemetry] permission error:', e?.message);
      return false;
    }
  }

  /**
   * Start tracking.
   * Accepts either (viharId, subViharId, options) or ({ viharId, subViharId, vihar, route, approximateRoute }).
   *   route: encoded polyline or coordinate array of the chosen walking route (optional – loaded
   *          from vihars.planned_route_polyline, or fetched from Ola Maps when missing).
   */
  async startTracking(viharIdOrOptions, subViharId = null, options = {}) {
    const opts =
      viharIdOrOptions && typeof viharIdOrOptions === 'object'
        ? viharIdOrOptions
        : { viharId: viharIdOrOptions, subViharId, ...options };
    const viharId = opts.viharId || opts.vihar?.id;
    if (!viharId) return false;

    if (this.isTracking && this.activeViharId === viharId) {
      if (opts.route) routeDeviationEngine.setRoute(opts.route, { approximate: opts.approximateRoute });
      return true;
    }
    if (this.isTracking) await this.stopTracking();

    this.activeViharId = viharId;
    this.activeSubViharId = opts.subViharId || opts.vihar?.current_subvihar_id || null;
    this.isTracking = true;
    this.traveledPath = [];
    this.pendingBatch = [];
    this.lastSentAt = 0;
    this.lastPosition = null;
    this.fixFilter.reset();
    this.rejectedFixes = 0;
    this.gpsStatus = GPS_STATUS.SEARCHING;
    routeDeviationEngine.reset();

    const hasPermission = await this.ensurePermissions();
    if (!hasPermission) {
      this.gpsStatus = GPS_STATUS.DISABLED;
      this._notifyListeners();
    }

    // Route for deviation checks
    if (opts.route) {
      routeDeviationEngine.setRoute(opts.route, { approximate: opts.approximateRoute });
    } else {
      this._loadRoute(viharId, opts.vihar).catch((e) =>
        console.warn('[LocationTelemetry] route load failed:', e?.message)
      );
    }

    stationaryWatchdogService.start(viharId);

    try {
      const bat = await batteryService.getBatteryLevel();
      if (typeof bat === 'number') this.batteryPercentage = bat;
      batteryService.startPeriodicSync(viharId, 30000);
    } catch {
      // battery module optional
    }

    await this._startForegroundNotification();
    // Wake lock + battery exemption + dead-man alarm: keeps tracking alive with the screen off.
    await viharKeepAliveService.start(viharId);

    if (hasPermission) {
      this.watchId = Geolocation.watchPosition(
        (pos) => this._onPositionUpdate(pos),
        (err) => {
          console.warn('[LocationTelemetry] Watch error:', err?.message);
          this.gpsStatus = GPS_STATUS.DISABLED;
          this._notifyListeners();
        },
        {
          enableHighAccuracy: true,
          distanceFilter: 0,
          interval: 5000,
          fastestInterval: 2000,
          forceRequestLocation: true,
          showLocationDialog: true,
          showsBackgroundLocationIndicator: true,
        }
      );
    }

    this.batchTimerId = setInterval(() => this._onBatchTick(), BATCH_INTERVAL_MS);

    if (!this.appStateSubscription) {
      this.appStateSubscription = AppState.addEventListener('change', (nextState) => {
        this.appState = nextState;
        if (nextState === 'active') this._flushPendingBatch();
      });
    }

    this._notifyListeners();
    return true;
  }

  async _loadRoute(viharId, vihar) {
    let record = vihar;
    if (!record?.planned_route_polyline || record.source_lat == null) {
      const { data } = await supabase
        .from('vihars')
        .select('id, planned_route_polyline, source_lat, source_lng, dest_lat, dest_lng')
        .eq('id', viharId)
        .maybeSingle();
      record = { ...(record || {}), ...(data || {}) };
    }
    if (this.activeViharId !== viharId) return;

    if (record?.planned_route_polyline) {
      routeDeviationEngine.setRoute(record.planned_route_polyline);
      return;
    }

    const origin = { latitude: Number(record?.source_lat), longitude: Number(record?.source_lng) };
    const destination = { latitude: Number(record?.dest_lat), longitude: Number(record?.dest_lng) };
    if (![origin.latitude, origin.longitude, destination.latitude, destination.longitude].every(Number.isFinite)) {
      return;
    }
    const { data: routes } = await olaMapsService.getWalkingRoute(origin, destination);
    const best = routes?.[0];
    if (!best || this.activeViharId !== viharId) return;
    routeDeviationEngine.setRoute(best.overviewPolyline || best.geojsonCoords, { approximate: best.isApproximate });

    // Persist so admins (and the next app start) use the same route.
    if (best.overviewPolyline && !best.isApproximate) {
      supabase
        .from('vihars')
        .update({ planned_route_polyline: best.overviewPolyline })
        .eq('id', viharId)
        .then(({ error }) => error && console.warn('[LocationTelemetry] save route failed:', error.message));
    }
  }

  async stopTracking() {
    const wasTracking = this.isTracking;
    this.isTracking = false;
    try {
      batteryService.stopPeriodicSync();
    } catch {
      // ignore
    }
    if (this.watchId !== null) {
      Geolocation.clearWatch(this.watchId);
      this.watchId = null;
    }
    if (this.batchTimerId) {
      clearInterval(this.batchTimerId);
      this.batchTimerId = null;
    }
    if (this.appStateSubscription) {
      this.appStateSubscription.remove();
      this.appStateSubscription = null;
    }

    stationaryWatchdogService.stop();
    routeDeviationEngine.clearRoute();

    if (wasTracking) await this._flushPendingBatch();

    await viharKeepAliveService.stop();

    try {
      await notifee.stopForegroundService();
      await notifee.cancelNotification('vihar-foreground');
    } catch {
      // ignore
    }

    this.activeViharId = null;
    this.activeSubViharId = null;
    this.holdActive = false;
    this.gpsStatus = GPS_STATUS.SEARCHING;
    this._notifyListeners();
  }

  /** Called when a hold starts / ends: pauses deviation + halt alarms. */
  setHoldActive(active) {
    this.holdActive = Boolean(active);
    stationaryWatchdogService.setHoldActive(this.holdActive);
    this._notifyListeners();
  }

  async _startForegroundNotification() {
    try {
      const channelId = await notifee.createChannel({
        id: 'vihar-tracking',
        name: 'Vihar Live Tracking',
        importance: AndroidImportance.LOW,
      });

      await notifee.displayNotification({
        id: 'vihar-foreground',
        title: 'Jinaarya Vihar Setu',
        body: 'Vihar in progress · GPS safety tracking active',
        android: {
          channelId,
          asForegroundService: true,
          foregroundServiceTypes: AndroidForegroundServiceType
            ? [AndroidForegroundServiceType.FOREGROUND_SERVICE_TYPE_LOCATION]
            : undefined,
          ongoing: true,
          smallIcon: 'ic_launcher',
          pressAction: { id: 'default', launchActivity: 'default' },
        },
      });
    } catch (e) {
      console.warn('[LocationTelemetry] Notifee setup warning:', e?.message);
    }
  }

  _onPositionUpdate(pos) {
    if (!this.isTracking || !pos?.coords) return;

    const { latitude, longitude, accuracy, speed, heading, altitude } = pos.coords;
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return;

    const nowMs = Date.now();
    const timeMs = Number.isFinite(pos.timestamp) && pos.timestamp > 0 ? pos.timestamp : nowMs;
    const acc = Number.isFinite(accuracy) && accuracy >= 0 ? accuracy : null; // unknown stays unknown

    // Only trustworthy fixes go to admins, the route check and the halt check.
    const verdict = this.fixFilter.consider({ latitude, longitude, accuracy: acc, timeMs }, nowMs);
    if (!verdict.accept) {
      this.rejectedFixes += 1;
      if (verdict.reason === 'inaccurate' && !this.lastPosition) {
        this.gpsStatus = GPS_STATUS.WEAK;
        this._notifyListeners();
      }
      return;
    }

    const point = {
      latitude,
      longitude,
      accuracy: acc,
      speedKmh: Number.isFinite(speed) && speed >= 0 ? speed * 3.6 : 0,
      heading: Number.isFinite(heading) && heading >= 0 ? heading : 0,
      altitude: Number.isFinite(altitude) ? altitude : null,
      recordedAt: new Date(timeMs).toISOString(),
    };

    this.lastPosition = point;
    this.gpsStatus =
      acc != null && acc <= GPS_LIMITS.MAX_ACCURACY_M && verdict.reason === 'good'
        ? (acc <= 20 ? GPS_STATUS.ACTIVE : GPS_STATUS.WEAK)
        : GPS_STATUS.WEAK;

    const curBat = batteryService.getSnapshot?.();
    if (typeof curBat?.level === 'number') {
      this.batteryPercentage = curBat.level;
      this.isCharging = Boolean(curBat.isCharging);
    }

    const prev = this.traveledPath[this.traveledPath.length - 1];
    if (!prev || prev.latitude !== latitude || prev.longitude !== longitude) {
      this.traveledPath.push({ latitude, longitude });
      if (this.traveledPath.length > MAX_PATH_POINTS) this.traveledPath.splice(0, this.traveledPath.length - MAX_PATH_POINTS);
    }

    // Safety checks
    routeDeviationEngine.evaluateLocation(point, this.activeViharId, this.holdActive);
    stationaryWatchdogService.updatePosition(point);

    this._queuePoint(point);
    this._notifyListeners();
  }

  _queuePoint(point, recordedAt = point.recordedAt) {
    const dev = routeDeviationEngine.getSnapshot();
    const halt = stationaryWatchdogService.getSnapshot();

    this.pendingBatch.push({
      client_uuid: uuidv4(),
      vihar_id: this.activeViharId,
      subvihar_id: this.activeSubViharId,
      lat: point.latitude,
      lng: point.longitude,
      speed: point.speedKmh,
      heading: point.heading,
      accuracy: point.accuracy,
      altitude: point.altitude,
      battery: this.batteryPercentage,
      is_charging: this.isCharging,
      network: this.networkStatus,
      app_state: this.appState,
      recorded_at: recordedAt,
      deviation_distance_m: dev.hasRoute ? dev.deviationMeters : null,
      deviation_level: dev.level,
      stationary_since: halt.stationarySince,
      hold_active: this.holdActive,
    });
  }

  _onBatchTick() {
    if (!this.isTracking) return;
    // Tell admins the phone is alive while no new fix arrives (standing still / under a roof).
    // The point keeps the time its fix was really taken, so the position is never shown as
    // fresher than it is.
    if (this.pendingBatch.length === 0 && this.lastPosition && Date.now() - this.lastSentAt >= KEEPALIVE_MS) {
      this._queuePoint(this.lastPosition);
    }
    this._flushPendingBatch();
    viharKeepAliveService.heartbeat();
    this._notifyListeners();
  }

  async _flushPendingBatch() {
    if (this.pendingBatch.length === 0) return;

    const toSend = this.pendingBatch;
    this.pendingBatch = [];
    this.lastSentAt = Date.now();

    if (!offlineSyncService.isOnline) {
      for (const pt of toSend) await offlineSyncService.enqueue('LOCATION_PING', pt);
      return;
    }

    try {
      const { error } = await supabase.rpc('ingest_locations_batch', { p_batch: toSend });
      if (error) {
        console.warn('[LocationTelemetry] ingest failed, queued:', error.message);
        for (const pt of toSend) await offlineSyncService.enqueue('LOCATION_PING', pt);
      }
    } catch {
      for (const pt of toSend) await offlineSyncService.enqueue('LOCATION_PING', pt);
    }
  }

  getTelemetrySnapshot() {
    return {
      isTracking: this.isTracking,
      viharId: this.activeViharId,
      gpsStatus: this.gpsStatus,
      lastPosition: this.lastPosition,
      traveledPath: this.traveledPath.slice(),
      batteryPercentage: this.batteryPercentage,
      isCharging: this.isCharging,
      networkStatus: this.networkStatus,
      holdActive: this.holdActive,
    };
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  _notifyListeners() {
    const snap = this.getTelemetrySnapshot();
    this.listeners.forEach((fn) => {
      try {
        fn(snap);
      } catch (e) {
        console.warn('[LocationTelemetry] listener error:', e?.message);
      }
    });
  }
}

export const locationTelemetryService = new LocationTelemetryService();
