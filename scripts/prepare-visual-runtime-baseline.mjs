import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { classifyVisualRuntimeTransition } from './visual-runtime-policy.mjs';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const parse = (bytes) => JSON.parse(bytes.toString('utf8'));

export function snapshotInventory(root) {
  const files = {};
  function visit(path) {
    const info = lstatSync(path);
    if (info.isSymbolicLink()) throw new Error('Snapshot evidence must not contain symbolic links');
    if (info.isDirectory()) {
      for (const name of readdirSync(path).sort()) visit(join(path, name));
    } else if (
      info.isFile() &&
      path.endsWith('.png') &&
      info.size > 0 &&
      info.size <= 10 * 1024 * 1024
    ) {
      const bytes = readFileSync(path);
      if (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
        throw new Error('Snapshot evidence is not a PNG image');
      }
      files[relative(root, path)] = sha256(bytes);
    } else {
      throw new Error('Snapshot evidence must contain only bounded, regular PNG files');
    }
  }
  visit(root);
  if (Object.keys(files).length === 0 || Object.keys(files).length > 1000) {
    throw new Error('Snapshot evidence has an invalid file count');
  }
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
