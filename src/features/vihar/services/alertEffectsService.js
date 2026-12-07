import { Vibration } from 'react-native';
import notifee, { AndroidImportance, AndroidCategory, AndroidVisibility } from '@notifee/react-native';
import { voiceAlertService } from '../../../core/services/voiceAlertService';

/**
 * Local "alarm" effects for the sevak device:
 *  - a high-importance notification (heads-up, works when screen is off / app in background)
 *  - a vibration pattern matching severity
 *  - a trilingual voice prompt (react-native-tts)
 *
 * Server-side fan-out to admins is done by report_vihar_alert(); this file is purely local.
 */

const CHANNELS = {
  ALARM: { id: 'vihar-alarm', name: 'Vihar Safety Alarms' },
  INFO: { id: 'vihar-info', name: 'Vihar Route Updates' },
};

const VIBRATION = {
  1: [0, 400, 200, 400],
  2: [0, 700, 250, 700, 250, 700],
  3: [0, 1000, 300, 1000, 300, 1000, 300, 1000],
};

const NOTIFICATION_IDS = {
  DEVIATION: 'vihar-deviation-alert',
  HALT: 'vihar-halt-alert',
};

class AlertEffectsService {
  constructor() {
    this.channelsReady = null;
  }

  _ensureChannels() {
    if (!this.channelsReady) {
      this.channelsReady = (async () => {
        try {
          await notifee.createChannel({
            id: CHANNELS.ALARM.id,
            name: CHANNELS.ALARM.name,
            importance: AndroidImportance.HIGH,
            vibration: true,
            vibrationPattern: [300, 700, 300, 700],
            sound: 'default',
            bypassDnd: true,
            visibility: AndroidVisibility.PUBLIC,
          });
          await notifee.createChannel({
            id: CHANNELS.INFO.id,
            name: CHANNELS.INFO.name,
            importance: AndroidImportance.DEFAULT,
          });
        } catch (e) {
          console.warn('[AlertEffects] channel setup failed:', e?.message);
        }
      })();
    }
    return this.channelsReady;
  }

  async requestPermission() {
    try {
      await notifee.requestPermission();
    } catch {
      // ignore
    }
  }

  async _show(id, { title, body, critical = false, info = false }) {
    await this._ensureChannels();
    try {
      await notifee.displayNotification({
        id,
        title,
        body,
        android: {
          channelId: info ? CHANNELS.INFO.id : CHANNELS.ALARM.id,
          importance: info ? AndroidImportance.DEFAULT : AndroidImportance.HIGH,
          category: critical ? AndroidCategory.ALARM : AndroidCategory.NAVIGATION,
          smallIcon: 'ic_launcher',
          color: critical ? '#B91C1C' : '#D97706',
          autoCancel: true,
          onlyAlertOnce: false,
          pressAction: { id: 'default', launchActivity: 'default' },
          ...(critical ? { fullScreenAction: { id: 'default', launchActivity: 'default' } } : {}),
        },
      });
    } catch (e) {
      console.warn('[AlertEffects] notification failed:', e?.message);
    }
  }

  _vibrate(level) {
    try {
      Vibration.vibrate(VIBRATION[level] || VIBRATION[1]);
    } catch {
      // ignore
    }
  }

  /** Deviation alarm for level 1 (50 m), 2 (100 m) or 3 (500 m). */
  deviationAlarm(level, distanceMeters, { approximateRoute = false } = {}) {
    const meters = Math.round(distanceMeters || 0);
    const titles = {
      1: 'Wrong direction – you are off route',
      2: 'Warning: 100 m away from the route',
      3: 'CRITICAL: 500 m away from the route',
    };
    const bodies = {
      1: `You are ${meters} m away from the planned vihar route. Please turn back to the route.`,
      2: `You are ${meters} m away from the planned route. Please return immediately.`,
      3: `You are ${meters} m away from the planned route. Your area Vihar Admin and Super Admin have been informed.`,
    };
    const body = approximateRoute
      ? `${bodies[level] || bodies[1]} (Route is approximate – road route unavailable.)`
      : bodies[level] || bodies[1];

    this._vibrate(level);
    voiceAlertService.announce(level >= 3 ? 'ROUTE_DEVIATION_TIER3' : level === 2 ? 'ROUTE_DEVIATION_TIER2' : 'ROUTE_DEVIATION_TIER1');
    this._show(NOTIFICATION_IDS.DEVIATION, {
      title: titles[level] || titles[1],
      body,
      critical: level >= 3,
    });
  }

  backOnRoute() {
    try {
      Vibration.vibrate(150);
    } catch {
      // ignore
    }
    voiceAlertService.announce('BACK_ON_ROUTE');
    this._show(NOTIFICATION_IDS.DEVIATION, {
      title: 'Back on route',
      body: 'You are back on the planned vihar route.',
      info: true,
    });
  }

  haltAlarm(minutes) {
    this._vibrate(2);
    voiceAlertService.announce('SAFETY_CHECK');
    this._show(NOTIFICATION_IDS.HALT, {
      title: `Halted for ${minutes} minutes – are you safe?`,
      body: 'You have not moved for a while. Open the app and confirm you are safe, or start a hold.',
      critical: true,
    });
  }

  haltEscalated() {
    this._vibrate(3);
    voiceAlertService.announce('EMERGENCY_ADMIN_INFORMED');
    this._show(NOTIFICATION_IDS.HALT, {
      title: 'No response – admins informed',
      body: 'Your Vihar Admin and Super Admin have been informed that you are halted and not responding.',
      critical: true,
    });
  }

  async clearDeviation() {
    try {
      await notifee.cancelNotification(NOTIFICATION_IDS.DEVIATION);
    } catch {
      // ignore
    }
  }

  async clearHalt() {
    try {
      await notifee.cancelNotification(NOTIFICATION_IDS.HALT);
    } catch {
      // ignore
    }
  }

  stopVibration() {
    try {
      Vibration.cancel();
    } catch {
      // ignore
    }
  }
}

export const alertEffectsService = new AlertEffectsService();
