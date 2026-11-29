#!/usr/bin/env node
/**
 * Cut a release: verify, bump, publish, and only then push the tag.
 *
 * Every step here exists because it already went wrong once by hand:
 *
 *   - the tree had uncommitted edits, so the tag pointed at a commit the tests
 *     had never seen;
 *   - `npm publish` ran against the configured mirror (registry.npmmirror.com is
 *     read-only) after the tag was already on GitHub, leaving a tag with no
 *     published package;
 *   - `npm publish` ran without being logged in, same result.
 *
 * So publish happens *before* the push: a failed publish rolls the local bump
 * back and the remote never learns about it.
 *
 * Usage:
 *   node scripts/release.mjs 0.2.0            # explicit version
 *   node scripts/release.mjs --bump minor     # let this script compute it
 *   node scripts/release.mjs 0.2.0 --dry-run  # print the plan, change nothing
 *   node scripts/release.mjs 0.2.0 --registry https://registry.npmjs.org/
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_REGISTRY = 'https://registry.npmjs.org/';
const IS_WINDOWS = process.platform === 'win32';

/** npm and pnpm are `.cmd` shims on Windows, which execFile cannot spawn directly. */
function tool(command, args, options = {}) {
  const { capture = false, shell = IS_WINDOWS, ...rest } = options;
  return execFileSync(command, args, {
    cwd: ROOT,
    shell,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
    ...rest,
  });
}

const npm = (args, options) => tool('npm', args, options);
const git = (args, options) => tool('git', args, options);

function parseArgs(argv) {
  const options = { version: undefined, bump: undefined, registry: DEFAULT_REGISTRY, dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--registry') {
      options.registry = argv[index + 1];
      index += 1;
    } else if (arg === '--bump') {
      options.bump = argv[index + 1];
      index += 1;
    } else if (!arg.startsWith('-')) options.version = arg;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (options.version === undefined && options.bump === undefined) {
    throw new Error('pass a version (0.2.0) or --bump patch|minor|major');
  }
  if (options.version !== undefined && options.bump !== undefined) {
    throw new Error('pass a version or --bump, not both');
  }
  if (options.bump !== undefined && !['patch', 'minor', 'major'].includes(options.bump)) {
    throw new Error('--bump must be patch, minor or major');
  }
  if (options.version !== undefined && !/^\d+\.\d+\.\d+$/.test(options.version)) {
    throw new Error(`version "${options.version}" is not x.y.z`);
  }
  return options;
}

function bumpOf(version, kind) {
  const [major, minor, patch] = version.split('.').map(Number);
  if (kind === 'major') return `${major + 1}.0.0`;
  if (kind === 'minor') return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

function fail(message, hint) {
  console.error(`\nerror: ${message}`);
  if (hint !== undefined) console.error(hint);
  process.exit(1);
}

let options;
try {
  options = parseArgs(process.argv.slice(2));
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const nextVersion = options.version ?? bumpOf(pkg.version, options.bump);
const tag = `v${nextVersion}`;

console.log(`package : ${pkg.name}`);
console.log(`version : ${pkg.version} -> ${nextVersion}`);
console.log(`registry: ${options.registry}`);

/* 1. the tree the tag will point at ------------------------------------- */

const status = git(['status', '--porcelain'], { capture: true }).trim();
if (status !== '') fail('working tree is not clean', `commit or stash first:\n${status}`);

const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], { capture: true }).trim();
if (branch !== 'main') fail(`on branch "${branch}", expected main`);

try {
  git(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`], { capture: true });
  fail(`tag ${tag} already exists locally`);
} catch (error) {
  if (error instanceof Error && 'status' in error && error.status === 0) throw error;
}

console.log('\n1/5 tree is clean and on main');

/* 2. the gate ------------------------------------------------------------ */

console.log('2/5 npm run verify');
npm(['run', 'verify']);
console.log('    gate passed');

/* 3. can we actually publish? -------------------------------------------- */

let who;
try {
  who = npm(['whoami', `--registry=${options.registry}`], { capture: true }).trim();
} catch {
  fail(`not logged in to ${options.registry}`, `run: npm login --registry=${options.registry}`);
}

try {
  const seen = npm(['view', `${pkg.name}@${nextVersion}`, 'version', `--registry=${options.registry}`], { capture: true }).trim();
  if (seen !== '') fail(`${pkg.name}@${nextVersion} is already published`);
} catch (error) {
  // npm exits non-zero when the version is absent, which is what we want.
  if (error instanceof Error && 'status' in error && error.status !== 1) {
    fail(`could not query the registry: ${error.message}`);
  }
}

console.log(`3/5 logged in as ${who}; ${nextVersion} is not published yet`);

if (options.dryRun) {
  console.log(`
dry run, nothing changed. On a real run:
  npm version ${nextVersion} -m "release: ${tag}"
  npm publish --registry=${options.registry}
  git push origin main --follow-tags`);
  process.exit(0);
}

/* 4. bump + publish (reversible) ----------------------------------------- */

console.log(`4/5 bumping to ${nextVersion} and publishing`);
npm(['version', nextVersion, '-m', `release: ${tag}`]);

try {
  npm(['publish', `--registry=${options.registry}`]);
} catch (error) {
  console.error('\npublish failed; rolling the local commit and tag back');
  try {
    git(['tag', '-d', tag]);
    git(['reset', '--hard', 'HEAD~1']);
    console.error(`rolled back: ${tag} deleted, package.json restored`);
  } catch {
    console.error(`could not roll back cleanly — remove ${tag} and restore package.json by hand`);
  }
  fail(error instanceof Error ? error.message : String(error));
}

/* 5. publish the tag only once the package exists ------------------------ */

console.log('5/5 pushing main and the tag');
git(['push', 'origin', 'main', '--follow-tags']);

console.log(`
done: ${pkg.name}@${nextVersion}
  tag : ${tag}
  npm : ${options.registry.replace(/\/$/, '')}/${pkg.name}

package.json already says ${nextVersion}; do not bump it again.
`);
