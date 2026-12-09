import React, { useEffect, useMemo, useRef, useState } from 'react';
import { View, Text, StyleSheet, UIManager } from 'react-native';

/**
 * ViharMap – one map component for the whole app, rendered with MapLibre.
 *
 * Why MapLibre: the Google Maps key in AndroidManifest is a placeholder, so react-native-maps
 * renders a blank grey map. MapLibre needs no Google key; tiles are OpenStreetMap raster tiles.
 * (Search + walking routes come from Ola Maps via olaMapsService.)
 * If the MapLibre native view is not linked in the current build we show a clear fallback card
 * instead of crashing.
 *
 * Props
 *   routes        [{ id, coordinates:[{latitude,longitude}] }]  alternatives (drawn grey)
 *   selectedRouteId                                           highlighted route (saffron)
 *   traveledPath  [{latitude,longitude}]                      path walked so far (maroon)
 *   livePosition  {latitude,longitude,accuracy}               blue puck
 *   source, destination {latitude,longitude,name}
 *   pin           {latitude,longitude}                        dropped pin (search / pick on map)
 *   followUser    boolean  keep camera on livePosition
 *   onPress       ({latitude,longitude}) => void
 *   onRegionChange({latitude,longitude}) => void   centre after pan
 *   style, height
 */

let MapLibre = null;
let nativeAvailable = false;
try {
  // eslint-disable-next-line global-require
  MapLibre = require('@maplibre/maplibre-react-native');
  nativeAvailable = Boolean(
    UIManager.getViewManagerConfig?.('MLRNMapView') || UIManager.hasViewManagerConfig?.('MLRNMapView')
  );
} catch {
  nativeAvailable = false;
}

// Tile requests are cancelled whenever the map moves or closes; MapLibre logs each one as a
// warning. Hide that noise and keep every other map message.
try {
  MapLibre?.Logger?.setLogCallback?.((log) =>
    /permanent error: .*cancel/i.test(String(log?.message || ''))
  );
} catch {
  // logger not available in this build
}

const OSM_STYLE = {
  version: 8,
  sources: {
    osm: {
      type: 'raster',
      tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
      tileSize: 256,
      maxzoom: 19,
      attribution: '© OpenStreetMap contributors',
    },
  },
  layers: [{ id: 'osm', type: 'raster', source: 'osm' }],
};

const COLORS = {
  route: '#D98A2B',
  routeAlt: '#9CA3AF',
  traveled: '#641C2D',
  live: '#2563EB',
  source: '#15803D',
  destination: '#B83232',
  pin: '#7C3AED',
};

const toLngLat = (p) => [Number(p.longitude), Number(p.latitude)];
const valid = (p) => p && Number.isFinite(Number(p.latitude)) && Number.isFinite(Number(p.longitude));

const lineFeature = (coords, props = {}) => ({
  type: 'Feature',
  properties: props,
  geometry: { type: 'LineString', coordinates: coords.filter(valid).map(toLngLat) },
});

export const isViharMapAvailable = () => nativeAvailable;

export const ViharMap = ({
  routes = [],
  selectedRouteId = null,
  traveledPath = [],
  livePosition = null,
  source = null,
  destination = null,
  pin = null,
  followUser = false,
  onPress,
  onRegionChange,
  style,
  height = 260,
  children,
}) => {
  const cameraRef = useRef(null);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const lastFitKey = useRef('');

  const mapStyle = OSM_STYLE;

  const validRoutes = useMemo(
    () => (routes || []).filter((r) => r && Array.isArray(r.coordinates) && r.coordinates.filter(valid).length > 1),
    [routes]
  );
  const selectedId = selectedRouteId ?? validRoutes[0]?.id;

  const altShape = useMemo(
    () => ({
      type: 'FeatureCollection',
      features: validRoutes.filter((r) => r.id !== selectedId).map((r) => lineFeature(r.coordinates, { id: String(r.id) })),
    }),
    [validRoutes, selectedId]
  );
  const selectedRoute = validRoutes.find((r) => r.id === selectedId);
  const selectedShape = useMemo(
    () => (selectedRoute ? lineFeature(selectedRoute.coordinates) : null),
    [selectedRoute]
  );
  const traveledShape = useMemo(
    () => (traveledPath && traveledPath.filter(valid).length > 1 ? lineFeature(traveledPath) : null),
    [traveledPath]
  );

  // Fit camera to route / endpoints once per distinct route set.
  useEffect(() => {
    if (!loaded || !cameraRef.current || followUser) return;
    const pts = [];
    if (selectedRoute) pts.push(...selectedRoute.coordinates.filter(valid));
    if (valid(source)) pts.push(source);
    if (valid(destination)) pts.push(destination);
    if (pts.length === 0) return;
    const key = `${selectedId}|${pts.length}|${pts[0].latitude}|${pts[pts.length - 1].latitude}`;
    if (key === lastFitKey.current) return;
    lastFitKey.current = key;

    if (pts.length === 1) {
      cameraRef.current.setCamera({ centerCoordinate: toLngLat(pts[0]), zoomLevel: 15, animationDuration: 600 });
      return;
    }
    const lats = pts.map((p) => Number(p.latitude));
    const lngs = pts.map((p) => Number(p.longitude));
    cameraRef.current.fitBounds(
      [Math.max(...lngs), Math.max(...lats)],
      [Math.min(...lngs), Math.min(...lats)],
      [50, 40, 50, 40],
      700
    );
  }, [loaded, selectedRoute, source, destination, followUser, selectedId]);

  // Follow live position.
  useEffect(() => {
    if (!loaded || !followUser || !valid(livePosition) || !cameraRef.current) return;
    cameraRef.current.setCamera({ centerCoordinate: toLngLat(livePosition), zoomLevel: 16.5, animationDuration: 800 });
  }, [loaded, followUser, livePosition?.latitude, livePosition?.longitude]);

  if (!nativeAvailable || !MapLibre || failed) {
    return (
      <View style={[styles.fallback, { height }, style]}>
        <Text style={styles.fallbackTitle}>Map preview unavailable</Text>
        <Text style={styles.fallbackText}>
          {failed
            ? 'Map tiles could not be loaded (check internet). Live tracking and route alerts keep working.'
            : 'Rebuild the Android app (npx react-native run-android) to enable the map. Tracking and alerts keep working.'}
        </Text>
        {valid(livePosition) ? (
          <Text style={styles.fallbackCoords}>
            You: {Number(livePosition.latitude).toFixed(5)}, {Number(livePosition.longitude).toFixed(5)}
          </Text>
        ) : null}
      </View>
    );
  }

  const { MapView, Camera, ShapeSource, LineLayer, MarkerView } = MapLibre;
  const initialCenter = valid(livePosition)
    ? toLngLat(livePosition)
    : valid(source)
      ? toLngLat(source)
      : [72.8311, 21.1702]; // Surat

  return (
    <View style={[styles.wrap, { height }, style]}>
      <MapView
        style={StyleSheet.absoluteFill}
        mapStyle={mapStyle}
        logoEnabled={false}
        attributionEnabled
        attributionPosition={{ bottom: 4, right: 4 }}
        compassEnabled={false}
        onDidFinishLoadingMap={() => setLoaded(true)}
        onDidFailLoadingMap={() => setFailed(true)}
        onPress={(feature) => {
          const c = feature?.geometry?.coordinates;
          if (onPress && Array.isArray(c)) onPress({ latitude: c[1], longitude: c[0] });
        }}
        onRegionDidChange={(feature) => {
          const c = feature?.geometry?.coordinates;
          if (onRegionChange && Array.isArray(c)) onRegionChange({ latitude: c[1], longitude: c[0] });
        }}
      >
        <Camera ref={cameraRef} defaultSettings={{ centerCoordinate: initialCenter, zoomLevel: 14 }} />

        {altShape.features.length > 0 ? (
          <ShapeSource id="vm-alt-routes" shape={altShape}>
            <LineLayer
              id="vm-alt-routes-line"
              style={{ lineColor: COLORS.routeAlt, lineWidth: 5, lineOpacity: 0.8, lineCap: 'round', lineJoin: 'round' }}
            />
          </ShapeSource>
        ) : null}

        {selectedShape ? (
          <ShapeSource id="vm-route" shape={selectedShape}>
            <LineLayer
              id="vm-route-casing"
              style={{ lineColor: '#FFFFFF', lineWidth: 9, lineCap: 'round', lineJoin: 'round' }}
            />
            <LineLayer
              id="vm-route-line"
              style={{ lineColor: COLORS.route, lineWidth: 6, lineCap: 'round', lineJoin: 'round' }}
            />
          </ShapeSource>
        ) : null}

        {traveledShape ? (
          <ShapeSource id="vm-traveled" shape={traveledShape}>
            <LineLayer
              id="vm-traveled-line"
              style={{ lineColor: COLORS.traveled, lineWidth: 4, lineCap: 'round', lineJoin: 'round' }}
            />
          </ShapeSource>
        ) : null}

        {valid(source) ? (
          <MarkerView coordinate={toLngLat(source)} anchor={{ x: 0.5, y: 0.5 }}>
            <View style={[styles.dot, { backgroundColor: COLORS.source }]} />
          </MarkerView>
        ) : null}
        {valid(destination) ? (
          <MarkerView coordinate={toLngLat(destination)} anchor={{ x: 0.5, y: 1 }}>
            <View style={styles.pinWrap}>
              <View style={[styles.pinHead, { backgroundColor: COLORS.destination }]} />
              <View style={[styles.pinTail, { borderTopColor: COLORS.destination }]} />
            </View>
          </MarkerView>
        ) : null}
        {valid(pin) ? (
          <MarkerView coordinate={toLngLat(pin)} anchor={{ x: 0.5, y: 1 }}>
            <View style={styles.pinWrap}>
              <View style={[styles.pinHead, { backgroundColor: COLORS.pin }]} />
              <View style={[styles.pinTail, { borderTopColor: COLORS.pin }]} />
            </View>
          </MarkerView>
        ) : null}
        {valid(livePosition) ? (
          <MarkerView coordinate={toLngLat(livePosition)} anchor={{ x: 0.5, y: 0.5 }}>
            <View style={styles.puckOuter}>
              <View style={styles.puckInner} />
            </View>
          </MarkerView>
        ) : null}
        {children}
      </MapView>
    </View>
  );
};

const styles = StyleSheet.create({
  wrap: { overflow: 'hidden', borderRadius: 14, backgroundColor: '#E5E7EB' },
  fallback: {
    borderRadius: 14,
    backgroundColor: '#F3F4F6',
    borderWidth: 1,
    borderColor: '#E5E7EB',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 16,
  },
  fallbackTitle: { fontSize: 15, fontWeight: '800', color: '#374151' },
  fallbackText: { marginTop: 6, fontSize: 12, color: '#6B7280', textAlign: 'center' },
  fallbackCoords: { marginTop: 8, fontSize: 12, fontWeight: '700', color: '#2563EB' },
  dot: { width: 16, height: 16, borderRadius: 8, borderWidth: 3, borderColor: '#FFFFFF' },
  pinWrap: { alignItems: 'center' },
  pinHead: { width: 20, height: 20, borderRadius: 10, borderWidth: 3, borderColor: '#FFFFFF' },
  pinTail: {
    width: 0,
    height: 0,
    borderLeftWidth: 6,
    borderRightWidth: 6,
    borderTopWidth: 9,
    borderLeftColor: 'transparent',
    borderRightColor: 'transparent',
    marginTop: -2,
  },
  puckOuter: {
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: 'rgba(37,99,235,0.25)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  puckInner: {
    width: 14,
    height: 14,
    borderRadius: 7,
    backgroundColor: COLORS.live,
    borderWidth: 2,
    borderColor: '#FFFFFF',
  },
});
