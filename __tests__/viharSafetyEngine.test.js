/* Simulated walk through the deviation (50/100/500 m) and 5-minute halt logic. */
jest.mock('../src/features/vihar/services/alertEffectsService', () => ({
  alertEffectsService: {
    deviationAlarm: jest.fn(), backOnRoute: jest.fn(), clearDeviation: jest.fn(),
    haltAlarm: jest.fn(), haltEscalated: jest.fn(), clearHalt: jest.fn(), stopVibration: jest.fn(),
  },
}));
jest.mock('../src/features/vihar/services/viharAlertReporter', () => ({
  reportViharAlert: jest.fn(() => Promise.resolve({})),
  newEpisodeId: (p) => `${p}-test`,
}));

const { routeDeviationEngine } = require('../src/features/vihar/services/routeDeviationEngine');
const { stationaryWatchdogService } = require('../src/features/vihar/services/stationaryWatchdogService');
const { reportViharAlert } = require('../src/features/vihar/services/viharAlertReporter');
const { alertEffectsService } = require('../src/features/vihar/services/alertEffectsService');

// Route: bent path (not a straight line) going north then east, Surat.
const route = [
  [72.8000, 21.1700],
  [72.8000, 21.1750],
  [72.8001, 21.1800],
  [72.8050, 21.1801],
];
const METER_LNG = 1 / (111320 * Math.cos((21.175 * Math.PI) / 180));
const at = (metersEast) => ({ latitude: 21.1750, longitude: 72.8000 + metersEast * METER_LNG, accuracy: 8 });

describe('route deviation engine', () => {
  let now = 1_000_000;
  beforeEach(() => {
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    routeDeviationEngine.setRoute(route);
    routeDeviationEngine.reset();
    jest.clearAllMocks();
  });
  afterEach(() => jest.restoreAllMocks());

  const walk = (m, steps = 3) => {
    for (let i = 0; i < steps; i++) {
      routeDeviationEngine.evaluateLocation(at(m), 'v1', false);
      now += 5000;
    }
  };

  test('raises 50, 100, 500 m levels; only 500 m informs admins; resolves on return', () => {
    expect(routeDeviationEngine.approximateRoute).toBe(false);
    walk(20);
    expect(routeDeviationEngine.level).toBe(0);
    walk(60);
    expect(routeDeviationEngine.level).toBe(1);
    walk(130);
    expect(routeDeviationEngine.level).toBe(2);
    walk(520);
    expect(routeDeviationEngine.level).toBe(3);
    const levels = reportViharAlert.mock.calls.map(([a]) => [a.type, a.level]);
    expect(levels).toEqual([['DEVIATION', 1], ['DEVIATION', 2], ['DEVIATION', 3]]);
    walk(10);
    expect(routeDeviationEngine.level).toBe(0);
    expect(reportViharAlert.mock.calls.at(-1)[0].type).toBe('DEVIATION_RESOLVED');
    expect(alertEffectsService.backOnRoute).toHaveBeenCalled();
  });

  test('single GPS spike does not alarm; hold pauses checks; poor accuracy ignored', () => {
    routeDeviationEngine.evaluateLocation(at(200), 'v1', false);
    now += 5000;
    walk(10, 1);
    expect(routeDeviationEngine.level).toBe(0);
    for (let i = 0; i < 4; i++) { routeDeviationEngine.evaluateLocation(at(200), 'v1', true); now += 5000; }
    expect(routeDeviationEngine.level).toBe(0);
    for (let i = 0; i < 4; i++) { routeDeviationEngine.evaluateLocation({ ...at(200), accuracy: 80 }, 'v1', false); now += 5000; }
    expect(routeDeviationEngine.level).toBe(0);
    expect(reportViharAlert).not.toHaveBeenCalled();
  });

  test('straight-line fallback route only uses the 500 m level', () => {
    routeDeviationEngine.setRoute([[72.80, 21.17], [72.80, 21.18]]);
    expect(routeDeviationEngine.approximateRoute).toBe(true);
    walk(150);
    expect(routeDeviationEngine.level).toBe(0);
    walk(600);
    expect(routeDeviationEngine.level).toBe(3);
  });
});

describe('stationary watchdog', () => {
  let now = 5_000_000;
  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    jest.clearAllMocks();
  });
  afterEach(() => {
    stationaryWatchdogService.stop();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });
  const advance = (ms) => { now += ms; jest.advanceTimersByTime(ms); };

  test('5 minutes halted → alert, +2 min no answer → escalation to admins', () => {
    stationaryWatchdogService.start('v1');
    stationaryWatchdogService.updatePosition(at(0));
    advance(4 * 60000);
    expect(reportViharAlert).not.toHaveBeenCalled();
    advance(60000 + 15000);
    expect(reportViharAlert.mock.calls[0][0].type).toBe('STATIONARY');
    expect(alertEffectsService.haltAlarm).toHaveBeenCalled();
    advance(120000 + 15000);
    expect(reportViharAlert.mock.calls[1][0].type).toBe('STATIONARY_UNRESPONSIVE');
  });

  test('"I am safe" resolves and restarts the 5 minute window; hold suppresses', () => {
    stationaryWatchdogService.start('v1');
    stationaryWatchdogService.updatePosition(at(0));
    advance(5 * 60000 + 15000);
    stationaryWatchdogService.acknowledgeSafe();
    expect(reportViharAlert.mock.calls.at(-1)[0].type).toBe('STATIONARY_RESOLVED');
    jest.clearAllMocks();
    stationaryWatchdogService.setHoldActive(true);
    advance(20 * 60000);
    expect(reportViharAlert).not.toHaveBeenCalled();
    stationaryWatchdogService.setHoldActive(false);
  });

  test('walking more than 30 m resets the timer', () => {
    stationaryWatchdogService.start('v1');
    stationaryWatchdogService.updatePosition(at(0));
    advance(4 * 60000);
    stationaryWatchdogService.updatePosition(at(50));
    advance(4 * 60000);
    expect(reportViharAlert).not.toHaveBeenCalled();
  });
});
