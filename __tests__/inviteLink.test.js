import {
  buildInviteMessage,
  buildInviteUrl,
  isValidInviteCode,
  normalizeInviteCode,
  parseInviteCodeFromUrl,
  sanitizeInviteCodeInput,
} from '../src/features/vihar/services/inviteLink';
import { digitsOnly, isValidIndianMobile, sanitizePhoneInput } from '../src/shared/utils/numberInput';

jest.mock('../src/core/config/env', () => ({
  ENV: { SUPABASE_URL: 'https://abc123.supabase.co' },
}));

describe('invite links', () => {
  test('normalises and validates codes', () => {
    expect(normalizeInviteCode(' k7qm-x2pa ')).toBe('K7QMX2PA');
    expect(isValidInviteCode('K7QMX2PA')).toBe(true);
    expect(isValidInviteCode('K7QMX2P')).toBe(false);
    expect(isValidInviteCode('K7QMX2P0')).toBe(false); // 0 is never used
    expect(sanitizeInviteCodeInput('k7q!m x2pa99')).toBe('K7QMX2PA');
  });

  test('builds the https link', () => {
    expect(buildInviteUrl('k7qmx2pa')).toBe('https://abc123.supabase.co/functions/v1/join?c=K7QMX2PA');
  });

  test('reads codes only from our own links', () => {
    expect(parseInviteCodeFromUrl('viharsetu://join/K7QMX2PA')).toBe('K7QMX2PA');
    expect(parseInviteCodeFromUrl('viharsetu://join/k7qmx2pa/')).toBe('K7QMX2PA');
    expect(parseInviteCodeFromUrl('https://abc123.supabase.co/functions/v1/join?c=K7QMX2PA')).toBe('K7QMX2PA');
    expect(parseInviteCodeFromUrl('https://evil.example.com/functions/v1/join?c=K7QMX2PA')).toBeNull();
    expect(parseInviteCodeFromUrl('viharsetu://join/BAD')).toBeNull();
    expect(parseInviteCodeFromUrl('viharsetu://other/K7QMX2PA')).toBeNull();
    expect(parseInviteCodeFromUrl(null)).toBeNull();
  });

  test('message contains route, link and code', () => {
    const msg = buildInviteMessage({
      code: 'K7QMX2PA',
      vihar: { source_name: 'Adajan', dest_name: 'Pal', notes: 'Date: 12 Dec | Time: 6:30 AM' },
    });
    expect(msg).toContain('Adajan → Pal');
    expect(msg).toContain('12 Dec, 6:30 AM');
    expect(msg).toContain('https://abc123.supabase.co/functions/v1/join?c=K7QMX2PA');
    expect(msg).toContain('K7QMX2PA');
  });
});

describe('number inputs', () => {
  test('phone numbers keep 10 digits', () => {
    expect(sanitizePhoneInput('abc98250x12345')).toBe('9825012345');
    expect(sanitizePhoneInput('+91 98250 12345')).toBe('9825012345');
    expect(sanitizePhoneInput('098250 12345')).toBe('9825012345');
    expect(isValidIndianMobile('9825012345')).toBe(true);
    expect(isValidIndianMobile('1234567890')).toBe(false);
    expect(digitsOnly('a1b2c3', 2)).toBe('12');
  });
});

describe('start and destination', () => {
  const { checkRouteEndpoints, checkViharPayloadEndpoints, MIN_VIHAR_DISTANCE_M } = require('../src/features/vihar/services/routeRules');
  const adajan = { latitude: 21.1959, longitude: 72.7933 };

  test('same place is refused', () => {
    const r = checkRouteEndpoints(adajan, { ...adajan });
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/same place/);
  });

  test('closer than the minimum is refused', () => {
    const near = { latitude: adajan.latitude + 0.0009, longitude: adajan.longitude }; // ~100 m
    const r = checkRouteEndpoints(adajan, near);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/apart/);
  });

  test('a real route is allowed', () => {
    const pal = { latitude: 21.2049, longitude: 72.7633 }; // ~3 km
    expect(checkRouteEndpoints(adajan, pal).ok).toBe(true);
    expect(MIN_VIHAR_DISTANCE_M).toBe(200);
  });

  test('payload form and missing places', () => {
    expect(checkViharPayloadEndpoints({ source_lat: 21.1959, source_lng: 72.7933, dest_lat: 21.1959, dest_lng: 72.7933 }).ok).toBe(false);
    expect(checkRouteEndpoints(null, adajan).ok).toBe(false);
  });
});
