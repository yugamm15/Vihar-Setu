/**
 * Scheduled Vihar helpers: date/time formatting and the details stored in `vihars.notes`.
 *
 * A scheduled Vihar keeps its details in notes as:
 *   "Sadhviji: <name> (<count>) | Date: YYYY-MM-DD | Time: hh:mm AM | Arrival: hh:mm AM | Notes: <text>"
 * Older rows use "Sadhviji: <name> | Date: … | Time: … | <text>", which parseViharNotes also reads.
 */

export const WAKEUP_ALARM_MINUTES = 30;

const pad = (n) => String(n).padStart(2, '0');

/** "2026-12-10" in local time. */
export const toDateKey = (date = new Date()) =>
  `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

/** "05:30 AM" */
export const formatTime12 = (date) => {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
  let hours = date.getHours();
  const ampm = hours >= 12 ? 'PM' : 'AM';
  hours %= 12;
  if (hours === 0) hours = 12;
  return `${pad(hours)}:${pad(date.getMinutes())} ${ampm}`;
};

/** "Thu, 10 Dec 2026" (with "Today"/"Tomorrow" when close). */
export const formatDateLabel = (date) => {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
  const today = toDateKey();
  const tomorrow = toDateKey(new Date(Date.now() + 24 * 60 * 60 * 1000));
  const key = toDateKey(date);
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const full = `${days[date.getDay()]}, ${date.getDate()} ${months[date.getMonth()]} ${date.getFullYear()}`;
  if (key === today) return `Today · ${full}`;
  if (key === tomorrow) return `Tomorrow · ${full}`;
  return full;
};

/** Parses "05:30 AM" / "5:30 pm" / "17:30" into {hours, minutes} or null. */
export const parseTime = (text) => {
  const match = String(text || '').trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
  if (!match) return null;
  let hours = Number(match[1]);
  const minutes = Number(match[2]);
  const meridiem = match[3]?.toUpperCase();
  if (meridiem === 'PM' && hours < 12) hours += 12;
  if (meridiem === 'AM' && hours === 12) hours = 0;
  if (hours > 23 || minutes > 59) return null;
  return { hours, minutes };
};

/** Combines a "YYYY-MM-DD" (or Today/Tomorrow) and a time string into a local Date, or null. */
export const combineDateTime = (dateText, timeText) => {
  const time = parseTime(timeText);
  if (!time) return null;
  let base;
  const text = String(dateText || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    base = new Date(`${text}T00:00:00`);
  } else if (/^today$/i.test(text)) {
    base = new Date();
  } else if (/^tomorrow$/i.test(text)) {
    base = new Date(Date.now() + 24 * 60 * 60 * 1000);
  } else {
    return null;
  }
  if (Number.isNaN(base.getTime())) return null;
  base.setHours(time.hours, time.minutes, 0, 0);
  return base;
};

/** Builds the notes string for a scheduled Vihar. */
export const buildScheduleNotes = ({ sadhvijiName, sadhvijiCount, departure, arrivalTime, notes }) => {
  const count = String(sadhvijiCount || '').trim();
  const parts = [`Sadhviji: ${String(sadhvijiName || '').trim()}${count ? ` (${count})` : ''}`];
  if (departure instanceof Date) {
    parts.push(`Date: ${toDateKey(departure)}`, `Time: ${formatTime12(departure)}`);
  }
  if (arrivalTime) parts.push(`Arrival: ${arrivalTime}`);
  parts.push(`Notes: ${String(notes || '').replace(/\|/g, '/').trim()}`);
  return parts.join(' | ');
};

/** Reads the details back out of a Vihar's notes. */
export const parseViharNotes = (notesText = '') => {
  const parts = String(notesText || '').split('|').map((p) => p.trim()).filter(Boolean);
  const out = { sadhvijiName: '', sadhvijiCount: '', date: '', time: '', arrival: '', notes: '' };
  const extra = [];
  parts.forEach((part) => {
    const m = part.match(/^(Sadhviji|Date|Time|Arrival|Notes):\s*(.*)$/i);
    if (!m) {
      extra.push(part);
      return;
    }
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (key === 'sadhviji') {
      const c = value.match(/^(.*?)\s*\((\d+)\)\s*$/);
      out.sadhvijiName = c ? c[1].trim() : value;
      out.sadhvijiCount = c ? c[2] : '';
    } else if (key === 'notes') {
      if (value) extra.push(value);
    } else {
      out[key] = value;
    }
  });
  out.notes = extra.join(' / ');
  return out;
};

/** Departure Date of a scheduled Vihar (from its notes), or null. */
export const getViharDeparture = (vihar) => {
  const { date, time } = parseViharNotes(vihar?.notes);
  return combineDateTime(date, time);
};

/** When the wake-up alarm rings for a departure. */
export const getWakeupAlarmDate = (departure) =>
  departure instanceof Date ? new Date(departure.getTime() - WAKEUP_ALARM_MINUTES * 60 * 1000) : null;
