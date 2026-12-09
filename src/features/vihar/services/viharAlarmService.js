import notifee, {
  AlarmType,
  AndroidCategory,
  AndroidImportance,
  AndroidNotificationSetting,
  AndroidVisibility,
  AuthorizationStatus,
  EventType,
  TriggerType,
} from '@notifee/react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import { formatTime12, getViharDeparture, getWakeupAlarmDate } from './viharSchedule';

/**
 * Pre-Vihar wake-up alarm: rings 30 minutes before every scheduled Vihar the sevika is part of
 * (created or accepted). Uses Android's alarm clock (exact, fires in Doze and after reboot),
 * loops a chime until stopped, and shows full-screen on the lock screen.
 */

const CHANNEL_ID = 'vihar-wakeup-alarm-v1';
const ID_PREFIX = 'vihar-wakeup-';
const STOP_ACTION = 'vihar-alarm-stop';
const DISABLED_KEY = 'vihar_wakeup_alarm_disabled_ids';

const alarmIdFor = (viharId) => `${ID_PREFIX}${viharId}`;

let channelReady = null;
const ensureChannel = () => {
  if (Platform.OS !== 'android') return Promise.resolve(CHANNEL_ID);
  if (!channelReady) {
    channelReady = notifee
      .createChannel({
        id: CHANNEL_ID,
        name: 'Vihar Wake-up Alarm',
        description: 'Rings 30 minutes before a scheduled Vihar',
        importance: AndroidImportance.HIGH,
        sound: 'vihar_wakeup_alarm',
        vibration: true,
        vibrationPattern: [500, 800, 400, 800],
        bypassDnd: true,
        visibility: AndroidVisibility.PUBLIC,
        lights: true,
      })
      .catch((e) => {
        channelReady = null;
        throw e;
      });
  }
  return channelReady;
};

const readDisabled = async () => {
  try {
    return new Set(JSON.parse((await AsyncStorage.getItem(DISABLED_KEY)) || '[]'));
  } catch {
    return new Set();
  }
};

const writeDisabled = (set) => AsyncStorage.setItem(DISABLED_KEY, JSON.stringify([...set]));

let lastSyncKey = null;

export const viharAlarmService = {
  /** Asks for notification permission and checks that exact alarms are allowed. */
  async ensurePermissions() {
    try {
      const settings = await notifee.requestPermission();
      const notificationsOk = settings.authorizationStatus >= AuthorizationStatus.AUTHORIZED;
      const exactAlarmsOk =
        Platform.OS !== 'android' ||
        settings.android?.alarm === AndroidNotificationSetting.ENABLED ||
        settings.android?.alarm === AndroidNotificationSetting.NOT_SUPPORTED;
      return { notificationsOk, exactAlarmsOk };
    } catch {
      return { notificationsOk: true, exactAlarmsOk: true };
    }
  },

  /** Opens Android's "Alarms & reminders" setting for this app. */
  openExactAlarmSettings() {
    return notifee.openAlarmPermissionSettings().catch(() => {});
  },

  async isEnabled(viharId) {
    return !(await readDisabled()).has(viharId);
  },

  /** Turns the alarm on/off for one Vihar (stored on this phone) and reschedules. */
  async setEnabled(vihar, enabled) {
    if (!vihar?.id) return;
    const disabled = await readDisabled();
    if (enabled) disabled.delete(vihar.id);
    else disabled.add(vihar.id);
    await writeDisabled(disabled);
    lastSyncKey = null;
    if (enabled) await this.schedule(vihar);
    else await this.cancel(vihar.id);
  },

  /** Schedules (or replaces) the alarm for one Vihar. Returns the alarm Date, or null. */
  async schedule(vihar) {
    const departure = getViharDeparture(vihar);
    const alarmAt = getWakeupAlarmDate(departure);
    if (!vihar?.id || !alarmAt || alarmAt.getTime() <= Date.now() + 5000) {
      if (vihar?.id) await this.cancel(vihar.id);
      return null;
    }
    if ((await readDisabled()).has(vihar.id)) return null;

    const channelId = await ensureChannel();
    const id = alarmIdFor(vihar.id);
    const { exactAlarmsOk } = await this.ensurePermissions();

    await notifee.createTriggerNotification(
      {
        id,
        title: 'Vihar in 30 minutes - time to get ready',
        body: `Departure at ${formatTime12(departure)}: ${vihar.source_name || 'Start'} → ${vihar.dest_name || 'Destination'}`,
        data: { kind: 'VIHAR_WAKEUP', viharId: String(vihar.id) },
        android: {
          channelId,
          category: AndroidCategory.ALARM,
          importance: AndroidImportance.HIGH,
          visibility: AndroidVisibility.PUBLIC,
          sound: 'vihar_wakeup_alarm',
          loopSound: true,
          ongoing: true,
          autoCancel: false,
          color: '#7A1F1F',
          smallIcon: 'ic_launcher',
          showTimestamp: true,
          timestamp: alarmAt.getTime(),
          pressAction: { id: 'default', launchActivity: 'default' },
          fullScreenAction: { id: 'default', launchActivity: 'default' },
          actions: [{ title: "I'm awake - stop alarm", pressAction: { id: STOP_ACTION } }],
        },
      },
      {
        type: TriggerType.TIMESTAMP,
        timestamp: alarmAt.getTime(),
        alarmManager: exactAlarmsOk
          ? { type: AlarmType.SET_ALARM_CLOCK }
          : { allowWhileIdle: true },
      }
    );
    return alarmAt;
  },

  async cancel(viharId) {
    if (!viharId) return;
    await notifee.cancelNotification(alarmIdFor(viharId)).catch(() => {});
  },

  /**
   * Makes the scheduled alarms match the sevika's scheduled Vihars: adds missing ones,
   * moves changed ones, removes alarms of Vihars that were cancelled, started or left.
   */
  async sync(scheduledVihars = []) {
    const key = scheduledVihars
      .map((v) => `${v.id}:${v.notes || ''}:${v.status}:${v.source_name}:${v.dest_name}`)
      .sort()
      .join('|');
    if (key === lastSyncKey) return;
    lastSyncKey = key;

    try {
      const planned = scheduledVihars.filter((v) => v?.id && v.status === 'PLANNED');
      const wanted = new Set(planned.map((v) => alarmIdFor(v.id)));
      const existing = await notifee.getTriggerNotificationIds().catch(() => []);
      await Promise.all(
        existing
          .filter((id) => id.startsWith(ID_PREFIX) && !wanted.has(id))
          .map((id) => notifee.cancelNotification(id).catch(() => {}))
      );
      for (const vihar of planned) {
        await this.schedule(vihar);
      }
    } catch (e) {
      lastSyncKey = null;
      console.warn('[ViharAlarm] sync failed:', e?.message || e);
    }
  },

  /** Removes every wake-up alarm on this phone (logout). */
  async cancelAll() {
    lastSyncKey = null;
    const ids = await notifee.getTriggerNotificationIds().catch(() => []);
    await Promise.all(
      ids.filter((id) => id.startsWith(ID_PREFIX)).map((id) => notifee.cancelNotification(id).catch(() => {}))
    );
  },

  /** Handles notifee events (foreground and background) for the alarm's "stop" button. */
  async handleEvent({ type, detail }) {
    const id = detail?.notification?.id || '';
    if (!id.startsWith(ID_PREFIX)) return false;
    if (
      (type === EventType.ACTION_PRESS && detail?.pressAction?.id === STOP_ACTION) ||
      type === EventType.PRESS
    ) {
      await notifee.cancelNotification(id).catch(() => {});
      return true;
    }
    return false;
  },
};
