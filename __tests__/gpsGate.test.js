jest.mock('react-native-geolocation-service', () => ({ getCurrentPosition: jest.fn() }));
const { checkGate, cleanServerError, GATE_RADIUS_M } = require('../src/features/vihar/services/gpsGate');

// ~0.0009 degrees latitude ≈ 100 m
const target = { lat: 21.1959, lng: 72.7933 };
const fixAt = (dLatMeters, extra = {}) => ({
  latitude: target.lat + dLatMeters / 111195,
  longitude: target.lng,
  accuracy: 10,
  isMock: false,
  ...extra,
});

describe('gpsGate 100 m rule', () => {
  it('passes within 100 m', () => {
    const g = checkGate(fixAt(60), target.lat, target.lng);
    expect(g.within).toBe(true);
    expect(g.distanceMeters).toBeLessThanOrEqual(GATE_RADIUS_M);
  });
  it('fails beyond 100 m even with loose GPS accuracy', () => {
    const g = checkGate(fixAt(130, { accuracy: 45 }), target.lat, target.lng);
    expect(g.within).toBe(false);
    expect(g.reason).toBe('TOO_FAR');
  });
  it('fails when GPS accuracy is worse than 50 m', () => {
    expect(checkGate(fixAt(10, { accuracy: 80 }), target.lat, target.lng).reason).toBe('POOR_ACCURACY');
  });
  it('fails for mock locations and missing target', () => {
    expect(checkGate(fixAt(10, { isMock: true }), target.lat, target.lng).reason).toBe('MOCK');
    expect(checkGate(fixAt(10), null, null).reason).toBe('NO_TARGET');
  });
  it('strips server error codes', () => {
    expect(cleanServerError({ message: 'REASON_REQUIRED: Write the reason' })).toBe('Write the reason');
  });
});
