#!/usr/bin/env node
/**
 * Link this checkout into a DSH profile, the way `dsh plugin add .` would.
 *
 * The reason this exists: the profile keeps plugins as `link:` dependencies plus
 * an entry in `dsh.profile.bundles`, and a package-manager round-trip can drop
 * one of them. Doing it by hand is easy to get wrong and easy to forget the
 * restart; doing it here is one command and it tells you what it changed.
 *
 * Usage:
 *   node scripts/dev-link.mjs                    # profile from $DSH_PROFILE, else desktop
 *   node scripts/dev-link.mjs --profile web
 *   node scripts/dev-link.mjs --dry-run
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const options = { profile: process.env.DSH_PROFILE ?? 'desktop', dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--profile') {
      options.profile = argv[index + 1];
      index += 1;
    } else if (arg.startsWith('--profile=')) options.profile = arg.slice('--profile='.length);
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (options.profile === undefined || options.profile === '') throw new Error('--profile needs a name');
  return options;
}

function fail(message, hint) {
  console.error(`error: ${message}`);
  if (hint !== undefined) console.error(hint);
  process.exit(1);
}

const options = parseArgs(process.argv.slice(2));

const packageJson = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
if (packageJson.private === true) fail('this package is private; a profile cannot depend on it');
const pluginName = packageJson.name;

const home = process.env.DSH_HOME ?? join(homedir(), '.dsh');
const profilesDir = join(home, 'profiles');
const profileDir = join(profilesDir, options.profile);
const manifestPath = join(profileDir, 'package.json');

if (!existsSync(manifestPath)) {
  const available = existsSync(profilesDir)
    ? readdirSync(profilesDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
    : [];
  fail(
    `no DSH profile at ${profileDir}`,
    available.length > 0 ? `available profiles: ${available.join(', ')}` : `expected ${profilesDir} to exist`,
  );
}

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
manifest.dependencies ??= {};
manifest.dsh ??= {};
manifest.dsh.profile ??= {};
manifest.dsh.profile.bundles ??= [];

// Forward slashes so the spec is valid in both pnpm and npm on Windows.
const linkSpec = `link:${ROOT.replace(/\\/g, '/')}`;
const changes = [];

if (manifest.dependencies[pluginName] !== linkSpec) {
  changes.push(`dependencies["${pluginName}"]: ${manifest.dependencies[pluginName] ?? '(absent)'} -> ${linkSpec}`);
  manifest.dependencies[pluginName] = linkSpec;
}
if (!manifest.dsh.profile.bundles.includes(pluginName)) {
  changes.push(`bundles: append "${pluginName}"`);
  manifest.dsh.profile.bundles.push(pluginName);
}

console.log(`profile : ${profileDir}`);
console.log(`plugin  : ${pluginName}@${packageJson.version}`);
console.log(`link    : ${linkSpec}`);

if (changes.length === 0) {
  console.log('\nalready linked, nothing to write');
} else {
  console.log('\nchanges:');
  for (const change of changes) console.log(`  ${change}`);
  if (options.dryRun) {
    console.log('\ndry run: not writing');
    process.exit(0);
  }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(`\nwrote ${manifestPath}`);
}

if (options.dryRun) {
  console.log('dry run: skipping the package manager');
  process.exit(0);
}

// The profile is a pnpm workspace with `nodeLinker: hoisted`; npm would produce a
// different tree, so require pnpm instead of silently doing something else.
try {
  execFileSync('pnpm', ['install'], {
    cwd: profileDir,
    stdio: 'inherit',
    // pnpm is a .cmd shim on Windows, which execFile cannot spawn without a shell.
    shell: process.platform === 'win32',
  });
} catch (error) {
  const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT';
  fail(
    'pnpm install failed in the profile',
    missing ? 'pnpm is required: https://pnpm.io/installation' : undefined,
  );
}

console.log(`
next:
  1. restart the DSH profile (the composition tree is composed at startup)
  2. hard-refresh the web page (Ctrl+Shift+R) to pick up the client bundle
  3. in a session: /gateway
`);
