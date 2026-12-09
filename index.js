import 'react-native-url-polyfill/auto';
import { AppRegistry } from 'react-native';
import notifee from '@notifee/react-native';
import App from './App';
import { viharAlarmService } from './src/features/vihar/services/viharAlarmService';
import { name as appName } from './app.json';

// Keeps the Android foreground service alive while a vihar is being tracked.
// The promise resolves only when locationTelemetryService calls notifee.stopForegroundService().
notifee.registerForegroundService(() => new Promise(() => {}));

// Alarm notifications (deviation / halt / wake-up) can be acted on while the app is in background.
notifee.onBackgroundEvent(async (event) => {
  await viharAlarmService.handleEvent(event);
});

AppRegistry.registerComponent(appName, () => App);
