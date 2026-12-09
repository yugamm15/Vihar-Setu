/**
 * Autolinking overrides.
 *
 * @react-native-community/datetimepicker 8.x declares its Android package as
 * `extends BaseReactPackage`, which @react-native-community/cli 15.0.1 does not detect,
 * so it was silently left out of the app ("RNCDatePicker could not be found").
 * Point autolinking at the package class explicitly.
 */
const path = require('path');

module.exports = {
  dependencies: {
    '@react-native-community/datetimepicker': {
      platforms: {
        android: {
          sourceDir: path.join(
            __dirname,
            'node_modules',
            '@react-native-community',
            'datetimepicker',
            'android'
          ),
          packageImportPath: 'import com.reactcommunity.rndatetimepicker.RNDateTimePickerPackage;',
          packageInstance: 'new RNDateTimePickerPackage()',
          buildTypes: [],
          componentDescriptors: [],
          cmakeListsPath: null,
        },
      },
    },
  },
};
