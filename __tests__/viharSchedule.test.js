import {
  buildScheduleNotes,
  combineDateTime,
  formatTime12,
  getViharDeparture,
  getWakeupAlarmDate,
  parseTime,
  parseViharNotes,
} from '../src/features/vihar/services/viharSchedule';

describe('viharSchedule', () => {
  it('formats and parses 12-hour times', () => {
    const d = new Date(2026, 11, 10, 5, 7);
    expect(formatTime12(d)).toBe('05:07 AM');
    expect(formatTime12(new Date(2026, 11, 10, 0, 0))).toBe('12:00 AM');
    expect(formatTime12(new Date(2026, 11, 10, 13, 30))).toBe('01:30 PM');
    expect(parseTime('05:30 AM')).toEqual({ hours: 5, minutes: 30 });
    expect(parseTime('12:15 am')).toEqual({ hours: 0, minutes: 15 });
    expect(parseTime('12:15 PM')).toEqual({ hours: 12, minutes: 15 });
    expect(parseTime('nonsense')).toBeNull();
  });

  it('round-trips the scheduled Vihar notes', () => {
    const departure = new Date(2026, 11, 10, 5, 30);
    const notes = buildScheduleNotes({
      sadhvijiName: ' Pujya Sadhviji Mayurashriji ',
      sadhvijiCount: 3,
      departure,
      arrivalTime: '07:10 AM',
      notes: 'Water break at Adajan | carry umbrella',
    });
    expect(notes).toBe(
      'Sadhviji: Pujya Sadhviji Mayurashriji (3) | Date: 2026-12-10 | Time: 05:30 AM | Arrival: 07:10 AM | Notes: Water break at Adajan / carry umbrella'
    );
    const parsed = parseViharNotes(notes);
    expect(parsed).toMatchObject({
      sadhvijiName: 'Pujya Sadhviji Mayurashriji',
      sadhvijiCount: '3',
      date: '2026-12-10',
      time: '05:30 AM',
      arrival: '07:10 AM',
      notes: 'Water break at Adajan / carry umbrella',
    });
    expect(getViharDeparture({ notes }).getTime()).toBe(departure.getTime());
  });

  it('reads the older notes format', () => {
    const parsed = parseViharNotes('Sadhviji: Pujya X | Date: 2026-12-11 | Time: 06:00 AM | carry water');
    expect(parsed.sadhvijiName).toBe('Pujya X');
    expect(parsed.notes).toBe('carry water');
    expect(combineDateTime(parsed.date, parsed.time)).toEqual(new Date(2026, 11, 11, 6, 0));
  });

  it('rings the wake-up alarm 30 minutes before departure', () => {
    const departure = new Date(2026, 11, 10, 5, 0);
    expect(getWakeupAlarmDate(departure)).toEqual(new Date(2026, 11, 10, 4, 30));
    expect(getWakeupAlarmDate(null)).toBeNull();
  });
});
