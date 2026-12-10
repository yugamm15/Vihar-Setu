package com.viharsetu;

import android.annotation.SuppressLint;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;

import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;

/**
 * ViharKeepAlive — keeps live Vihar tracking running with the screen off / app closed.
 *
 *  - A PARTIAL wake lock (CPU only, screen may sleep) while a Vihar is tracked, so JS timers
 *    (GPS batch upload, deviation + halt checks, offline sync) keep firing in Doze.
 *  - Battery-optimisation exemption so Android does not freeze or kill the app mid-Vihar.
 *
 * Exposed to JS as NativeModules.ViharKeepAlive.
 */
public class ViharKeepAliveModule extends ReactContextBaseJavaModule {

    private static final String WAKE_TAG = "ViharSetu:ViharTracking";
    // Safety cap: a forgotten lock can never drain the battery for more than 16 hours.
    private static final long MAX_HOLD_MS = 16L * 60L * 60L * 1000L;

    private final ReactApplicationContext reactContext;
    private PowerManager.WakeLock wakeLock;

    public ViharKeepAliveModule(ReactApplicationContext context) {
        super(context);
        this.reactContext = context;
    }

    @Override
    public String getName() {
        return "ViharKeepAlive";
    }

    @ReactMethod
    public void acquire(Promise promise) {
        try {
            if (wakeLock == null) {
                PowerManager pm = (PowerManager) reactContext.getSystemService(Context.POWER_SERVICE);
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, WAKE_TAG);
                wakeLock.setReferenceCounted(false);
            }
            if (!wakeLock.isHeld()) wakeLock.acquire(MAX_HOLD_MS);
            promise.resolve(true);
        } catch (Exception e) {
            promise.reject("WAKE_LOCK_ERROR", e.getMessage());
        }
    }

    @ReactMethod
    public void release(Promise promise) {
        try {
            if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
            promise.resolve(true);
        } catch (Exception e) {
            promise.reject("WAKE_LOCK_ERROR", e.getMessage());
        }
    }

    @ReactMethod
    public void isIgnoringBatteryOptimizations(Promise promise) {
        try {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
                promise.resolve(true);
                return;
            }
            PowerManager pm = (PowerManager) reactContext.getSystemService(Context.POWER_SERVICE);
            promise.resolve(pm.isIgnoringBatteryOptimizations(reactContext.getPackageName()));
        } catch (Exception e) {
            promise.resolve(false);
        }
    }

    /** Shows Android's own "Allow app to always run in background?" dialog. */
    @SuppressLint("BatteryLife")
    @ReactMethod
    public void requestIgnoreBatteryOptimizations(Promise promise) {
        try {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
                promise.resolve(true);
                return;
            }
            Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
            intent.setData(Uri.parse("package:" + reactContext.getPackageName()));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            reactContext.startActivity(intent);
            promise.resolve(true);
        } catch (Exception e) {
            // Some OEM builds block the direct dialog: fall back to the settings list.
            try {
                Intent fallback = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
                fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                reactContext.startActivity(fallback);
                promise.resolve(true);
            } catch (Exception inner) {
                promise.reject("BATTERY_SETTINGS_ERROR", inner.getMessage());
            }
        }
    }

    @Override
    public void invalidate() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        } catch (Exception ignored) {
            // ignore
        }
        super.invalidate();
    }
}
