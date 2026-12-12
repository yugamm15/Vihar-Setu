import { ENV } from '../../../core/config/env';

/** Codes are 8 characters from A-Z / 2-9 (no 0, O, 1, I, L), e.g. "K7QMX2PA". */
export const INVITE_CODE_LENGTH = 8;
const CODE_RE = /^[A-Z2-9]{8}$/;

/** Upper-case and strip spaces / dashes: "k7qm-x2pa" → "K7QMX2PA". */
export const normalizeInviteCode = (value) =>
  String(value ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');

/** For the code box while typing: keeps only valid characters, max 8. */
export const sanitizeInviteCodeInput = (value) =>
  normalizeInviteCode(value)
    .replace(/[01IOL]/g, '')
    .slice(0, INVITE_CODE_LENGTH);

export const isValidInviteCode = (value) => CODE_RE.test(normalizeInviteCode(value));

/** The https link shared on WhatsApp (opens the app through the `join` Edge Function). */
export const buildInviteUrl = (code) =>
  `${String(ENV.SUPABASE_URL || '').replace(/\/+$/, '')}/functions/v1/join?c=${normalizeInviteCode(code)}`;

/**
 * Code inside a link that opened the app, or null. Accepts
 *   viharsetu://join/K7QMX2PA
 *   https://<project>.supabase.co/functions/v1/join?c=K7QMX2PA
 * Links to anything else are ignored.
 */
export const parseInviteCodeFromUrl = (url) => {
  if (!url || typeof url !== 'string') return null;
  const deep = /^viharsetu:\/\/join\/([A-Za-z0-9-]+)\/?(?:[?#].*)?$/i.exec(url.trim());
  if (deep) {
    const code = normalizeInviteCode(deep[1]);
    return CODE_RE.test(code) ? code : null;
  }
  const base = String(ENV.SUPABASE_URL || '').replace(/\/+$/, '');
  if (base && url.startsWith(`${base}/functions/v1/join`)) {
    const match = /[?&]c=([A-Za-z0-9-]+)/.exec(url);
    const code = match ? normalizeInviteCode(match[1]) : '';
    return CODE_RE.test(code) ? code : null;
  }
  return null;
};

const pick = (notes, label) => {
  const m = new RegExp(`${label}:\\s*([^|]+)`).exec(notes || '');
  return m ? m[1].trim() : '';
};

/** WhatsApp-ready invite text. */
export const buildInviteMessage = ({ code, vihar, label }) => {
  const route =
    vihar?.source_name || vihar?.dest_name
      ? `${vihar?.source_name || 'Start'} → ${vihar?.dest_name || 'Destination'}`
      : label || 'Vihar Seva';
  const when = [pick(vihar?.notes, 'Date'), pick(vihar?.notes, 'Time')].filter(Boolean).join(', ');
  return [
    '🙏 Jai Jinendra! Join our Vihar Seva',
    `🚶 ${route}${when ? `\n📅 ${when}` : ''}`,
    '',
    `Tap to join: ${buildInviteUrl(code)}`,
    `Or open Vihar Setu → Vihar → "Join with code" → ${code}`,
    '',
    'For registered Vihar Setu sevikas. A sevika of the Vihar approves each request.',
  ].join('\n');
};
