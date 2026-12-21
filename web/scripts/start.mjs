#!/usr/bin/env node
// Shared starter used by the double-click launchers.
//
// It checks the Node version, installs the web dependencies on first run, then
// starts Vite with --open so the default browser opens the app. The launcher
// window stays open on errors so there is something to read.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MIN_MAJOR = 22;
const MIN_MINOR = 12;

// The launchers only promise Node.js, so npm is the guaranteed package
// manager. Bun is used when it is installed: it is the project's package
// manager and honours bun.lock, while npm has no lockfile to read here.
const hasBun =
  spawnSync('bun', ['--version'], { stdio: 'ignore', shell: process.platform === 'win32' })
    .status === 0;
const packageManager = hasBun ? 'bun' : 'npm';

console.log('');
console.log('  GenPed - pedigree workbench');
console.log('  ---------------------------');
console.log('');

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < MIN_MAJOR || (major === MIN_MAJOR && minor < MIN_MINOR)) {
  console.error(`This computer has Node.js ${process.versions.node}, which is too old.`);
  console.error(`GenPed needs Node.js ${MIN_MAJOR}.${MIN_MINOR} or newer.`);
  console.error('Install the current LTS version from https://nodejs.org/ and try again.');
  process.exit(1);
}

if (!existsSync(resolve(webRoot, 'node_modules'))) {
  console.log('First run: installing the web dependencies. This needs the internet once.');
  console.log('');
  const install = spawnSync(packageManager, ['install'], {
    cwd: webRoot,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (install.status !== 0) {
    console.error('');
    console.error('The dependency install failed. Read the messages above, then try again.');
    process.exit(install.status ?? 1);
  }
  console.log('');
}

if (!existsSync(resolve(webRoot, 'dist', 'index.html'))) {
  console.log('Building the app for first use. This can take a moment.');
  console.log('');
  const build = spawnSync(packageManager, ['run', 'build'], {
    cwd: webRoot,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (build.status !== 0) {
    console.error('');
    console.error('The build failed. Read the messages above, then try again.');
    process.exit(build.status ?? 1);
  }
  console.log('');
}

console.log('Starting GenPed. Your browser should open in a moment.');
console.log('Keep this window open while you use the app; close it to stop the server.');
console.log('');

const server = spawnSync(packageManager, ['run', 'start'], {
  cwd: webRoot,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
process.exit(server.status ?? 0);
