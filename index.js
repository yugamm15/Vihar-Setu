import 'react-native-url-polyfill/auto';
import { AppRegistry } from 'react-native';
import notifee from '@notifee/react-native';
import App from './App';
import { name as appName } from './app.json';

// Keeps the Android foreground service alive while a vihar is being tracked.
// The promise resolves only when locationTelemetryService calls notifee.stopForegroundService().
notifee.registerForegroundService(() => new Promise(() => {}));

// Alarm notifications (deviation / halt) can be acted on while the app is in background.
notifee.onBackgroundEvent(async () => {});

AppRegistry.registerComponent(appName, () => App);
