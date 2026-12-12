import { GpsFixFilter, distanceMeters } from '../src/features/vihar/services/gpsFixFilter';

const T0 = 1_800_000_000_000;
const fix = (lat, lng, accuracy, timeMs) => ({ latitude: lat, longitude: lng, accuracy, timeMs });
// ~11 m per 0.0001 degree of latitude
const north = (m) => 21.19 + m / 111_320;

describe('GpsFixFilter', () => {
  it('accepts a normal walking track', () => {
    const f = new GpsFixFilter();
    expect(f.consider(fix(north(0), 72.79, 8, T0), T0).accept).toBe(true);
    expect(f.consider(fix(north(7), 72.79, 8, T0 + 5000), T0 + 5000).accept).toBe(true);
    expect(f.consider(fix(north(14), 72.79, 6, T0 + 10000), T0 + 10000).accept).toBe(true);
  });

  it('rejects rough cell-tower fixes while good GPS is available', () => {
    const f = new GpsFixFilter();
    f.consider(fix(north(0), 72.79, 8, T0), T0);
    expect(f.consider(fix(north(600), 72.79, 900, T0 + 5000), T0 + 5000)).toMatchObject({ accept: false, reason: 'inaccurate' });
    expect(f.consider(fix(north(5), 72.79, null, T0 + 6000), T0 + 6000).accept).toBe(false);
  });

  it('uses a rough fix after a minute without any good fix', () => {
    const f = new GpsFixFilter();
    f.consider(fix(north(0), 72.79, 8, T0), T0);
    expect(f.consider(fix(north(40), 72.79, 150, T0 + 30000), T0 + 30000).accept).toBe(false);
    expect(f.consider(fix(north(50), 72.79, 150, T0 + 61000), T0 + 61000)).toMatchObject({ accept: true, reason: 'rough_fallback' });
    // but never a wildly wrong one
    const g = new GpsFixFilter();
    expect(g.consider(fix(north(0), 72.79, 2000, T0 + 90000), T0 + 90000).accept).toBe(false);
  });

  it('rejects stale cached fixes and out-of-order fixes', () => {
    const f = new GpsFixFilter();
    expect(f.consider(fix(north(0), 72.79, 5, T0 - 120000), T0)).toMatchObject({ accept: false, reason: 'stale' });
    f.consider(fix(north(0), 72.79, 5, T0), T0);
    expect(f.consider(fix(north(3), 72.79, 5, T0 - 1000), T0 + 1000)).toMatchObject({ accept: false, reason: 'out_of_order' });
  });

  it('rejects a single teleport glitch but follows a real new place', () => {
    const f = new GpsFixFilter();
    f.consider(fix(north(0), 72.79, 5, T0), T0);
    // 2 km in 5 s is impossible on foot
    expect(f.consider(fix(north(2000), 72.79, 10, T0 + 5000), T0 + 5000)).toMatchObject({ accept: false, reason: 'jump' });
    expect(f.consider(fix(north(10), 72.79, 5, T0 + 10000), T0 + 10000).accept).toBe(true);
    // if fixes keep agreeing on the far place, the old one was wrong: follow them
    const g = new GpsFixFilter();
    g.consider(fix(north(0), 72.79, 5, T0), T0);
    expect(g.consider(fix(north(3000), 72.79, 8, T0 + 2000), T0 + 2000).accept).toBe(false);
    expect(g.consider(fix(north(3005), 72.79, 8, T0 + 4000), T0 + 4000).accept).toBe(false);
    expect(g.consider(fix(north(3010), 72.79, 8, T0 + 6000), T0 + 6000).accept).toBe(true);
  });

  it('drops impossible coordinates', () => {
    const f = new GpsFixFilter();
    expect(f.consider(fix(0, 0, 5, T0), T0).accept).toBe(false);
    expect(f.consider(fix(95, 72, 5, T0), T0).accept).toBe(false);
    expect(f.consider(fix(NaN, 72, 5, T0), T0).accept).toBe(false);
  });

  it('measures distance correctly', () => {
    const d = distanceMeters({ latitude: 21.19, longitude: 72.79 }, { latitude: north(100), longitude: 72.79 });
    expect(Math.round(d)).toBe(100);
  });
});
