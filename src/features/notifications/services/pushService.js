import { Platform } from 'react-native';
import notifee, { AndroidImportance, AndroidVisibility } from '@notifee/react-native';
import { supabase } from '../../../core/config/supabase';
import { notificationService } from './notificationService';

/**
 * Push notifications (Firebase Cloud Messaging).
 *
 * Realtime (Supabase) only reaches a phone while the app is running. FCM reaches it
 * when the app is closed or the phone is locked: the server sends a push for every
 * row inserted into public.notifications (SOS, deviation, halt, approvals, invites…).
 *
 * Until android/app/google-services.json is added, Firebase is not configured and
 * every method here is a silent no-op, so the app keeps working without push.
 */

// Must match the channel_id the send-push Edge Function uses.
export const PUSH_CHANNEL_ID = 'admin-safety-alerts';

let messagingModule = null;
const getMessaging = () => {
  if (messagingModule !== null) return messagingModule || null;
  try {
    const firebase = require('@react-native-firebase/app').default;
    if (!firebase.apps.length) {
      messagingModule = false; // google-services.json not added yet
      return null;
    }
    messagingModule = require('@react-native-firebase/messaging').default;
  } catch {
    messagingModule = false;
  }
  return messagingModule || null;
};

/** Channel the system uses to show pushes while the app is closed. */
export const ensurePushChannel = async () => {
  if (Platform.OS !== 'android') return;
  try {
    await notifee.createChannel({
      id: PUSH_CHANNEL_ID,
      name: 'Vihar Safety Alerts',
      importance: AndroidImportance.HIGH,
      visibility: AndroidVisibility.PUBLIC,
      vibration: true,
      sound: 'default',
    });
  } catch {
    // ignore
  }
};

/** Convert an FCM message into the shape notificationService.showSystemNotification expects. */
const toLocalNotification = (remoteMessage) => {
  const data = remoteMessage?.data || {};
  let metadata = {};
  try {
    metadata = data.metadata ? JSON.parse(data.metadata) : {};
  } catch {
    metadata = {};
  }
  return {
    // Same id as the notifications row → a push and a realtime event never show twice.
    id: data.notification_id || remoteMessage?.messageId,
    title: remoteMessage?.notification?.title || data.title,
    body: remoteMessage?.notification?.body || data.body,
    severity: data.severity === 'CRITICAL' ? 'EMERGENCY' : data.severity || 'INFO',
    metadata,
  };
};

class PushService {
  constructor() {
    this.userId = null;
    this.token = null;
    this.unsubscribers = [];
  }

  get isAvailable() {
    return Boolean(getMessaging());
  }

  async register(userId) {
    const messaging = getMessaging();
    if (!messaging || !userId) return false;
    if (this.userId === userId && this.token) return true;
    this.userId = userId;

    try {
      await ensurePushChannel();
      await messaging().requestPermission(); // Android 13+ POST_NOTIFICATIONS
      const token = await messaging().getToken();
      await this._saveToken(token);

      this._cleanupListeners();
      this.unsubscribers.push(
        messaging().onTokenRefresh((next) => this._saveToken(next)),
        // App open: show it ourselves (FCM does not auto-display in the foreground).
        messaging().onMessage(async (remoteMessage) => {
          await notificationService.showSystemNotification(toLocalNotification(remoteMessage));
        })
      );
      return true;
    } catch (e) {
      console.warn('[Push] register failed:', e?.message);
      return false;
    }
  }

  async _saveToken(token) {
    if (!token || !this.userId) return;
    this.token = token;
    const { error } = await supabase.rpc('register_push_token', {
      p_token: token,
      p_platform: Platform.OS,
    });
    if (error) console.warn('[Push] token save failed:', error.message);
  }

  /** On logout: this phone must stop receiving the previous user's alerts. */
  async unregister() {
    const messaging = getMessaging();
    const token = this.token;
    this._cleanupListeners();
    this.userId = null;
    this.token = null;
    if (!messaging) return;
    try {
      if (token) await supabase.rpc('unregister_push_token', { p_token: token });
      await messaging().deleteToken();
    } catch (e) {
      console.warn('[Push] unregister failed:', e?.message);
    }
  }

  _cleanupListeners() {
    this.unsubscribers.forEach((fn) => {
      try {
        fn?.();
      } catch {
        // ignore
      }
    });
    this.unsubscribers = [];
  }
}

export const pushService = new PushService();

/**
 * Register in index.js. With the app closed, FCM itself shows pushes that carry a
 * `notification` block; this handler only has to exist so data messages wake the app.
 */
export const registerPushBackgroundHandler = () => {
  const messaging = getMessaging();
  if (!messaging) return;
  try {
    messaging().setBackgroundMessageHandler(async () => {});
  } catch {
    // ignore
  }
};
