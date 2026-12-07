import { NativeModules, DeviceEventEmitter, Platform } from 'react-native';
import { supabase } from '../config/supabase';

const { BatteryModule } = NativeModules;

class BatteryService {
  constructor() {
    this.currentLevel = 100;
    this.isCharging = false;
    this.isFull = false;
    this.listeners = new Set();
    this.subscription = null;
    this.syncIntervalId = null;

    this.init();
  }

  async init() {
    if (Platform.OS === 'android' && BatteryModule) {
      try {
        const status = await BatteryModule.getBatteryStatus();
        if (status && typeof status.level === 'number' && status.level >= 0) {
          this.currentLevel = status.level;
          this.isCharging = !!status.isCharging;
          this.isFull = !!status.isFull;
        }
      } catch (e) {
        console.warn('[BatteryService] Failed to read initial battery status:', e?.message);
      }

      try {
        BatteryModule.startBatteryListener();
        this.subscription = DeviceEventEmitter.addListener('BatteryStatusUpdate', (status) => {
          if (status && typeof status.level === 'number' && status.level >= 0) {
            this.currentLevel = status.level;
            this.isCharging = !!status.isCharging;
            this.isFull = !!status.isFull;
            this._notifyListeners();
          }
        });
      } catch (e) {
        console.warn('[BatteryService] Failed to register battery listener:', e?.message);
      }
    }
  }

  /**
   * Return the latest real-time battery percentage (0 - 100)
   */
  async getBatteryLevel() {
    if (Platform.OS === 'android' && BatteryModule) {
      try {
        const status = await BatteryModule.getBatteryStatus();
        if (status && typeof status.level === 'number' && status.level >= 0) {
          this.currentLevel = status.level;
          this.isCharging = !!status.isCharging;
          this.isFull = !!status.isFull;
          return this.currentLevel;
        }
      } catch (e) {
        console.warn('[BatteryService] getBatteryLevel read error:', e?.message);
      }
    }
    return this.currentLevel;
  }

  getSnapshot() {
    return {
      level: this.currentLevel,
      isCharging: this.isCharging,
      isFull: this.isFull,
    };
  }

  subscribe(listener) {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => this.listeners.delete(listener);
  }

  _notifyListeners() {
    const snap = this.getSnapshot();
    this.listeners.forEach((fn) => {
      try {
        fn(snap);
      } catch (err) {
        console.warn('[BatteryService] Listener callback error:', err);
      }
    });
  }

  /**
   * Sync device status into public.device_status for Super Admin monitoring
   */
  async syncDeviceStatus(viharId = null) {
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return;

      const level = await this.getBatteryLevel();
      const payload = {
        user_id: user.id,
        battery_percentage: level,
        is_charging: this.isCharging,
        network_status: 'ONLINE',
        network_type: 'CELLULAR',
        gps_enabled: true,
        gps_accuracy_meters: 5.0,
        app_state: 'FOREGROUND',
        last_heartbeat: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      if (viharId) {
        payload.vihar_id = viharId;
      }

      await supabase.from('device_status').upsert(payload, { onConflict: 'user_id' });
    } catch (e) {
      console.warn('[BatteryService] syncDeviceStatus error:', e?.message);
    }
  }

  startPeriodicSync(viharId = null, intervalMs = 30000) {
    if (this.syncIntervalId) clearInterval(this.syncIntervalId);
    this.syncDeviceStatus(viharId);
    this.syncIntervalId = setInterval(() => {
      this.syncDeviceStatus(viharId);
    }, intervalMs);
  }

  stopPeriodicSync() {
    if (this.syncIntervalId) {
      clearInterval(this.syncIntervalId);
      this.syncIntervalId = null;
    }
  }

  destroy() {
    this.stopPeriodicSync();
    if (this.subscription) {
      this.subscription.remove();
      this.subscription = null;
    }
    if (Platform.OS === 'android' && BatteryModule) {
      try {
        BatteryModule.stopBatteryListener();
      } catch (e) {}
    }
    this.listeners.clear();
  }
}

export const batteryService = new BatteryService();
