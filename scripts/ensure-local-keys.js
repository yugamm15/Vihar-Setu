// Creates src/core/config/localKeys.js from the example on fresh clones so the app bundles.
const fs = require('fs');
const path = require('path');

const dir = path.join(__dirname, '..', 'src', 'core', 'config');
const target = path.join(dir, 'localKeys.js');
const example = path.join(dir, 'localKeys.example.js');

if (!fs.existsSync(target) && fs.existsSync(example)) {
  fs.copyFileSync(example, target);
  console.log('[setup] Created src/core/config/localKeys.js – paste your Ola Maps API key there.');
}
