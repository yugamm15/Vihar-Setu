import { NativeModules, Platform } from 'react-native';
import notifee, {
  AlarmType,
  AndroidCategory,
  AndroidImportance,
  AndroidVisibility,
  TriggerType,
} from '@notifee/react-native';
import { useAlertStore } from '../../../shared/hooks/useAlertStore';

/**
 * Keeps a live Vihar alive while the phone is locked or the app is closed.
 *
 *  1. Partial wake lock (native ViharKeepAlive) → JS timers keep running in Doze.
 *  2. Asks once per Vihar to exclude the app from battery optimisation.
 *  3. Dead-man alarm: an exact alarm ~6 min ahead that is pushed forward every
 *     2 min while tracking is alive. If Android kills the app, nothing pushes it,
 *     so it rings and tells the sevika to reopen the app (tracking resumes then).
 */

const native = Platform.OS === 'android' ? NativeModules.ViharKeepAlive : null;

const DEADMAN_ID = 'vihar-tracking-stopped';
const DEADMAN_CHANNEL = 'vihar-tracking-watchdog-v1';
const DEADMAN_LEAD_MS = 6 * 60 * 1000;
const DEADMAN_REFRESH_MS = 2 * 60 * 1000;

class ViharKeepAliveService {
  constructor() {
    this.active = false;
    this.lastArmAt = 0;
    this.promptedForVihar = null;
  }

  async start(viharId) {
    this.active = true;
    try {
      await native?.acquire?.();
    } catch (e) {
      console.warn('[KeepAlive] wake lock failed:', e?.message);
    }
    this.lastArmAt = 0;
    await this.heartbeat(true);
    this._promptBatteryExemption(viharId);
  }

  async stop() {
    this.active = false;
    try {
      await native?.release?.();
    } catch {
      // ignore
    }
    try {
      await notifee.cancelTriggerNotification(DEADMAN_ID);
      await notifee.cancelNotification(DEADMAN_ID);
    } catch {
      // ignore
    }
  }

  /** Call regularly while tracking; re-arms the dead-man alarm at most every 2 min. */
  async heartbeat(force = false) {
    if (!this.active || Platform.OS !== 'android') return;
    const now = Date.now();
    if (!force && now - this.lastArmAt < DEADMAN_REFRESH_MS) return;
    this.lastArmAt = now;
    try {
      const channelId = await notifee.createChannel({
        id: DEADMAN_CHANNEL,
        name: 'Vihar tracking stopped',
        description: 'Rings if the phone stops Vihar tracking in the background.',
        importance: AndroidImportance.HIGH,
        sound: 'default',
        vibration: true,
        visibility: AndroidVisibility.PUBLIC,
      });
      const notification = {
        id: DEADMAN_ID,
        title: '⚠️ Vihar tracking stopped',
        body: 'The phone closed Jinaarya Vihar Setu. Tap to reopen so admins can see your location.',
        android: {
          channelId,
          category: AndroidCategory.ALARM,
          importance: AndroidImportance.HIGH,
          smallIcon: 'ic_launcher',
          color: '#B91C1C',
          pressAction: { id: 'default', launchActivity: 'default' },
          fullScreenAction: { id: 'default', launchActivity: 'default' },
        },
      };
      const timestamp = now + DEADMAN_LEAD_MS;
      try {
        await notifee.createTriggerNotification(notification, {
          type: TriggerType.TIMESTAMP,
          timestamp,
          alarmManager: { type: AlarmType.SET_EXACT_AND_ALLOW_WHILE_IDLE },
        });
      } catch {
        // Exact alarms not allowed: an inexact alarm is still better than nothing.
        await notifee.createTriggerNotification(notification, {
          type: TriggerType.TIMESTAMP,
          timestamp,
          alarmManager: { allowWhileIdle: true },
        });
      }
    } catch (e) {
      console.warn('[KeepAlive] dead-man alarm failed:', e?.message);
    }
  }

  async isExempt() {
    try {
      return native?.isIgnoringBatteryOptimizations ? await native.isIgnoringBatteryOptimizations() : true;
    } catch {
      return true;
    }
  }

  async _promptBatteryExemption(viharId) {
    if (!native || this.promptedForVihar === viharId) return;
    this.promptedForVihar = viharId;
    if (await this.isExempt()) return;
    useAlertStore.getState().showAlert({
      title: 'Keep tracking on during Vihar',
      message:
        'So admins can see you even when the phone is locked, allow Jinaarya Vihar Setu to run in the background.\n\nOn the next screen tap "Allow".',
      type: 'WARNING',
      confirmText: 'Allow',
      cancelText: 'Later',
      onConfirm: () => {
        native.requestIgnoreBatteryOptimizations().catch(() => {});
      },
    });
  }
}

export const viharKeepAliveService = new ViharKeepAliveService();
