import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  closeSync,
  constants,
  cpSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { classifyVisualRuntimeTransition } from './visual-runtime-policy.mjs';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const parse = (bytes) => JSON.parse(bytes.toString('utf8'));

export function snapshotInventory(root) {
  if (process.platform !== 'linux') {
    throw new Error('Canonical snapshot evidence requires the governed Linux environment');
  }
  const files = {};
  let count = 0;
  function visit(path, parts = []) {
    if (parts.length > 32) throw new Error('Snapshot evidence exceeds the directory-depth bound');
    let descriptor;
    try {
      descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (error.code === 'ELOOP') {
        throw new Error('Snapshot evidence must not contain symbolic links', { cause: error });
      }
      throw error;
    }
    try {
      // All checks and reads refer to the same opened object. Directory traversal
      // stays anchored to its descriptor, not a path that could be swapped.
      const info = fstatSync(descriptor);
      if (info.isDirectory()) {
        const anchoredDirectory = '/proc/self/fd/' + descriptor;
        for (const name of readdirSync(anchoredDirectory).sort()) {
          visit(join(anchoredDirectory, name), [...parts, name]);
        }
      } else if (
        info.isFile() &&
        parts.at(-1)?.endsWith('.png') &&
        info.size > 0 &&
        info.size <= 10 * 1024 * 1024
      ) {
        count += 1;
        if (count > 1000) throw new Error('Snapshot evidence has an invalid file count');
        const bytes = readFileSync(descriptor);
        const after = fstatSync(descriptor);
        if (
          bytes.length !== info.size ||
          after.size !== info.size ||
          after.mtimeMs !== info.mtimeMs
        ) {
          throw new Error('Snapshot evidence changed during descriptor-bound read');
        }
        if (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
          throw new Error('Snapshot evidence is not a PNG image');
        }
        files[parts.join('/')] = sha256(bytes);
      } else {
        throw new Error('Snapshot evidence must contain only bounded, regular PNG files');
      }
    } finally {
      closeSync(descriptor);
    }
  }
  visit(root);
  if (count === 0) throw new Error('Snapshot evidence has an invalid file count');
  return files;
}

export function isolatedEnvironment(original) {
  const env = { ...original, CI: 'true' };
  for (const key of Object.keys(env)) {
    if (
      /TOKEN|SECRET|PASSWORD|CREDENTIAL/iu.test(key) ||
      ['BASE_URL', 'GITHUB_ENV', 'GITHUB_OUTPUT', 'GITHUB_STEP_SUMMARY', 'NODE_OPTIONS'].includes(
        key,
      )
    ) {
      delete env[key];
    }
  }
  return env;
}

/** Expected pixels come from accepted base application/tests, never candidate source. */
export function prepareVisualRuntimeBaseline({
  root = process.cwd(),
  baseSha = process.env.BASE_SHA,
  run = (command, args, options) => execFileSync(command, args, { ...options, stdio: 'inherit' }),
} = {}) {
  if (!/^[a-f0-9]{40}$/u.test(baseSha ?? '')) {
    throw new Error('An exact accepted base SHA is required');
  }
  const git = (args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
  git(['merge-base', '--is-ancestor', baseSha, 'HEAD']);
  const comparisonCommit = git(['rev-parse', 'HEAD']).trim();
  const changedFiles = git(['diff', '--name-only', '-z', baseSha, 'HEAD'])
    .split('\0')
    .filter(Boolean);
  const readBase = (name) => Buffer.from(git(['show', baseSha + ':' + name]));
  const basePackage = readBase('package.json');
  const baseLock = readBase('package-lock.json');
  const candidatePackage = readFileSync(join(root, 'package.json'));
  const candidateLock = readFileSync(join(root, 'package-lock.json'));
  const transition = classifyVisualRuntimeTransition({
    baseManifest: parse(basePackage),
    baseLock: parse(baseLock),
    candidateManifest: parse(candidatePackage),
    candidateLock: parse(candidateLock),
    changedFiles,
  });
  if (transition.mode === 'canonical') {
    console.log('Canonical visual baseline retained: ' + transition.reason);
    return transition;
  }
  for (const ref of [baseSha, 'HEAD']) {
    const entries = git(['ls-tree', ref, '--', 'package.json', 'package-lock.json'])
      .trim()
      .split('\n');
    if (entries.length !== 2 || entries.some((line) => !line.startsWith('100644 blob '))) {
      throw new Error('Renderer manifests must remain regular tracked files');
    }
  }
  const installed = parse(
    readFileSync(join(root, 'node_modules/@playwright/test/package.json')),
  ).version;
  if (installed !== transition.candidateVersion) {
    throw new Error('Installed renderer does not match candidate lock');
  }
  const snapshots = join(root, 'tests/__screenshots__');
  const canonical = snapshotInventory(snapshots);
  const evidence = join(root, 'visual-runtime-evidence');
  mkdirSync(evidence, { recursive: true });
  cpSync(snapshots, join(evidence, 'original-canonical-baseline'), { recursive: true });
  const temporary = mkdtempSync(join(tmpdir(), 'accepted-visual-base-'));
  const source = join(temporary, 'source');
  try {
    const archive = join(temporary, 'base.tar');
    mkdirSync(source);
    git(['archive', '--format=tar', '--output', archive, baseSha]);
    execFileSync('tar', ['-xf', archive, '-C', source]);
    // Policy proved these manifests contain only the approved renderer transition.
    writeFileSync(join(source, 'package.json'), candidatePackage);
    writeFileSync(join(source, 'package-lock.json'), candidateLock);
    const options = {
      cwd: source,
      env: { ...isolatedEnvironment(process.env), GITHUB_WORKSPACE: source },
      timeout: 8 * 60 * 1000,
    };
    run('npm', ['ci', '--ignore-scripts'], options);
    run('npm', ['run', 'visual:update'], options);
    run('npm', ['run', 'test:visual'], options);
    const generated = join(source, 'tests/__screenshots__');
    const calibrated = snapshotInventory(generated);
    if (!isDeepStrictEqual(Object.keys(canonical), Object.keys(calibrated))) {
      throw new Error('Runtime calibration changed the canonical snapshot identity set');
    }
    const proof = {
      schemaVersion: 1,
      ...transition,
      acceptedBase: baseSha,
      comparisonCommit,
      baseManifestSha256: sha256(basePackage),
      candidateLockSha256: sha256(candidateLock),
      canonicalSnapshots: canonical,
      runtimeMatchedBaseSnapshots: calibrated,
      expectedSource: 'exact accepted base application and tests; candidate renderer packages only',
      verification: 'base visual suite generated and independently replayed successfully',
    };
    cpSync(generated, join(evidence, 'runtime-matched-base'), { recursive: true });
    writeFileSync(join(evidence, 'provenance.json'), JSON.stringify(proof, null, 2) + '\n');
    // Never replace canonical expectations before every source/identity/replay proof succeeds.
    rmSync(snapshots, { recursive: true });
    cpSync(generated, snapshots, { recursive: true });
    console.log(JSON.stringify(proof, null, 2));
    return proof;
  } finally {
    for (const directory of ['test-results', 'playwright-report']) {
      const path = join(source, directory);
      if (existsSync(path)) {
        cpSync(path, join(evidence, 'base-' + directory), { recursive: true });
      }
    }
    rmSync(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  prepareVisualRuntimeBaseline();
}
