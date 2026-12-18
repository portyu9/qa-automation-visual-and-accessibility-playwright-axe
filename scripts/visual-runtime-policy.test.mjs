import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyVisualRuntimeTransition } from './visual-runtime-policy.mjs';
import {
  isolatedEnvironment,
  prepareVisualRuntimeBaseline,
  snapshotInventory,
} from './prepare-visual-runtime-baseline.mjs';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jNQAAAABJRU5ErkJggg==',
  'base64',
);

function graph(version) {
  const manifest = {
    name: 'fixture',
    private: true,
    type: 'module',
    scripts: {
      'visual:update': 'playwright test --update-snapshots',
      'test:visual': 'playwright test',
    },
    devDependencies: {
      '@playwright/test': version,
      'playwright-core': version,
      other: '2.0.0',
    },
  };
  const packages = {
    '': globalThis.structuredClone(manifest),
    'node_modules/other': { version: '2.0.0' },
  };
  for (const name of ['@playwright/test', 'playwright', 'playwright-core']) {
    packages['node_modules/' + name] = {
      version,
      resolved:
        'https://registry.npmjs.org/' +
        name +
        '/-/' +
        name.split('/').at(-1) +
        '-' +
        version +
        '.tgz',
      integrity: 'sha512-' + 'a'.repeat(86) + '==',
      dev: true,
    };
  }
  packages['node_modules/@playwright/test'].dependencies = { playwright: version };
  packages['node_modules/playwright'].dependencies = { 'playwright-core': version };
  return { manifest, lock: { name: 'fixture', lockfileVersion: 3, packages } };
}

function transition(from = '1.2.3', to = '1.3.0') {
  const base = graph(from);
  const candidate = graph(to);
  return {
    baseManifest: base.manifest,
    baseLock: base.lock,
    candidateManifest: candidate.manifest,
    candidateLock: candidate.lock,
    changedFiles: ['package.json', 'package-lock.json'],
  };
}

test('pure same-major renderer upgrades calibrate accepted base without mutating inputs', () => {
  for (const [from, to] of [
    ['1.2.3', '1.3.0'],
    ['1.2.3', '1.2.4'],
  ]) {
    const input = transition(from, to);
    const before = globalThis.structuredClone(input);
    assert.equal(
      classifyVisualRuntimeTransition(input).mode,
      'accepted-base-with-candidate-runtime',
    );
    assert.deepEqual(input, before);
  }
});

test('unchanged runtime, major and downgrade retain canonical comparison and review', () => {
  for (const to of ['1.2.3', '1.2.2', '1.1.9', '2.0.0']) {
    assert.equal(classifyVisualRuntimeTransition(transition('1.2.3', to)).mode, 'canonical');
  }
});

test('mixed application, assertion, workflow, script and unrelated dependency edits never calibrate', () => {
  for (const path of [
    'test-site/app.js',
    'framework/visual/assertions.ts',
    'playwright.config.ts',
    '.github/workflows/ci.yml',
    'docs/visual-regression.md',
  ]) {
    const input = transition();
    input.changedFiles.push(path);
    assert.equal(classifyVisualRuntimeTransition(input).mode, 'canonical', path);
  }
  for (const mutate of [
    (input) => {
      input.candidateManifest.scripts['test:visual'] = 'echo pretend';
    },
    (input) => {
      input.candidateManifest.devDependencies.other = '2.0.1';
    },
    (input) => {
      input.candidateLock.packages['node_modules/other'].version = '2.0.1';
    },
    (input) => {
      input.candidateLock.packages['node_modules/new-package'] = { version: '1.0.0' };
    },
    (input) => {
      input.candidateLock.packages['node_modules/playwright-core'].dependencies = {
        unexpected: '1.0.0',
      };
    },
    (input) => {
      input.candidateLock.packages['node_modules/playwright-core'].license = 'changed';
    },
    (input) => {
      input.changedFiles.push('package.json');
    },
    (input) => {
      input.changedFiles = [];
    },
  ]) {
    const input = transition();
    mutate(input);
    assert.equal(classifyVisualRuntimeTransition(input).mode, 'canonical');
  }
});

test('unsafe registries, missing integrity, install scripts, links and inconsistent locks fail', () => {
  for (const mutate of [
    (input) => {
      input.candidateLock.packages['node_modules/playwright-core'].resolved =
        'https://attacker.invalid/pkg.tgz';
    },
    (input) => {
      delete input.candidateLock.packages['node_modules/playwright-core'].integrity;
    },
    (input) => {
      input.candidateLock.packages['node_modules/playwright-core'].hasInstallScript = true;
    },
    (input) => {
      input.candidateLock.packages['node_modules/playwright-core'].link = true;
    },
    (input) => {
      input.candidateLock.packages['node_modules/playwright-core'].version = '1.4.0';
    },
    (input) => {
      input.candidateLock.lockfileVersion = 2;
    },
    (input) => {
      input.candidateManifest.devDependencies['@playwright/test'] = 'latest';
    },
  ]) {
    const input = transition();
    mutate(input);
    assert.throws(() => classifyVisualRuntimeTransition(input));
  }
});

function repositoryFixture() {
  const root = mkdtempSync(join(tmpdir(), 'visual-policy-fixture-'));
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  git('init');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  writeFileSync(
    join(root, '.gitignore'),
    'node_modules/\ntests/__screenshots__/\nvisual-runtime-evidence/\n',
  );
  writeFileSync(join(root, 'accepted-application.txt'), 'accepted application source');
  const writeGraph = (version) => {
    const { manifest, lock } = graph(version);
    writeFileSync(join(root, 'package.json'), JSON.stringify(manifest));
    writeFileSync(join(root, 'package-lock.json'), JSON.stringify(lock));
  };
  writeGraph('1.2.3');
  git('add', '.');
  git('commit', '-m', 'accepted base');
  const baseSha = git('rev-parse', 'HEAD');
  writeGraph('1.3.0');
  git('add', 'package.json', 'package-lock.json');
  git('commit', '-m', 'renderer upgrade');
  mkdirSync(join(root, 'node_modules/@playwright/test'), { recursive: true });
  writeFileSync(
    join(root, 'node_modules/@playwright/test/package.json'),
    JSON.stringify({ version: '1.3.0' }),
  );
  const snapshots = join(root, 'tests/__screenshots__');
  mkdirSync(snapshots, { recursive: true });
  writeFileSync(join(snapshots, 'page.png'), PNG);
  return {
    root,
    baseSha,
    snapshots,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function fakeAcceptedBaseRun(calls, { failAt, rename = false } = {}) {
  return (command, args, options) => {
    calls.push({ command, args, cwd: options.cwd });
    assert.equal(command, 'npm');
    assert.match(options.cwd, /accepted-visual-base-/u);
    assert.equal(
      readFileSync(join(options.cwd, 'accepted-application.txt'), 'utf8'),
      'accepted application source',
    );
    assert.equal(
      JSON.parse(readFileSync(join(options.cwd, 'package.json'))).devDependencies[
        '@playwright/test'
      ],
      '1.3.0',
    );
    assert.equal(options.env.CI, 'true');
    assert.equal(options.env.GITHUB_WORKSPACE, options.cwd);
    if (args[1] === failAt) throw new Error('injected base verification failure');
    if (args[1] === 'visual:update') {
      const output = join(options.cwd, 'tests/__screenshots__');
      mkdirSync(output, { recursive: true });
      writeFileSync(
        join(output, rename ? 'renamed.png' : 'page.png'),
        Buffer.concat([PNG, Buffer.from('new-runtime')]),
      );
      for (const name of ['test-results', 'playwright-report']) {
        mkdirSync(join(options.cwd, name));
        writeFileSync(join(options.cwd, name, 'evidence.txt'), 'accepted-base run');
      }
    }
  };
}

test('orchestrator archives accepted code and overlays only approved renderer manifests', () => {
  const fixture = repositoryFixture();
  const calls = [];
  try {
    const proof = prepareVisualRuntimeBaseline({ ...fixture, run: fakeAcceptedBaseRun(calls) });
    assert.equal(proof.acceptedBase, fixture.baseSha);
    assert.equal(proof.baseVersion, '1.2.3');
    assert.equal(proof.candidateVersion, '1.3.0');
    assert.deepEqual(
      calls.map((call) => call.args),
      [
        ['ci', '--ignore-scripts'],
        ['run', 'visual:update'],
        ['run', 'test:visual'],
      ],
    );
    assert.deepEqual(
      readFileSync(
        join(fixture.root, 'visual-runtime-evidence/original-canonical-baseline/page.png'),
      ),
      PNG,
    );
    assert.notDeepEqual(readFileSync(join(fixture.snapshots, 'page.png')), PNG);
    assert.ok(
      readFileSync(join(fixture.root, 'visual-runtime-evidence/provenance.json'), 'utf8').includes(
        fixture.baseSha,
      ),
    );
  } finally {
    fixture.cleanup();
  }
});

test('failed generation, replay or snapshot identity cannot replace canonical evidence', () => {
  for (const options of [
    { failAt: 'visual:update' },
    { failAt: 'test:visual' },
    { rename: true },
  ]) {
    const fixture = repositoryFixture();
    try {
      assert.throws(() =>
        prepareVisualRuntimeBaseline({ ...fixture, run: fakeAcceptedBaseRun([], options) }),
      );
      assert.deepEqual(readFileSync(join(fixture.snapshots, 'page.png')), PNG);
    } finally {
      fixture.cleanup();
    }
  }
});

test('installed mismatch and malformed base identity fail before any package command', () => {
  const fixture = repositoryFixture();
  const calls = [];
  try {
    assert.throws(() =>
      prepareVisualRuntimeBaseline({
        ...fixture,
        baseSha: 'main; echo injected',
        run: fakeAcceptedBaseRun(calls),
      }),
    );
    writeFileSync(
      join(fixture.root, 'node_modules/@playwright/test/package.json'),
      JSON.stringify({ version: '1.4.0' }),
    );
    assert.throws(
      () => prepareVisualRuntimeBaseline({ ...fixture, run: fakeAcceptedBaseRun(calls) }),
      /Installed renderer/u,
    );
    assert.equal(calls.length, 0);
  } finally {
    fixture.cleanup();
  }
});

test('snapshot inventories reject empty, non-PNG and symlink evidence', () => {
  const root = mkdtempSync(join(tmpdir(), 'snapshot-inventory-'));
  try {
    assert.throws(() => snapshotInventory(root));
    writeFileSync(join(root, 'pretend.png'), 'not PNG');
    assert.throws(() => snapshotInventory(root), /not a PNG/u);
    rmSync(join(root, 'pretend.png'));
    symlinkSync('/etc/hosts', join(root, 'image.png'));
    assert.throws(() => snapshotInventory(root), /symbolic links/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('accepted-source execution strips credentials, remote targets and workflow command files', () => {
  const env = isolatedEnvironment({
    PATH: '/bin',
    CI: 'false',
    GH_TOKEN: 'secret',
    GITHUB_TOKEN: 'secret',
    NPM_TOKEN: 'secret',
    SOME_PASSWORD: 'secret',
    BASE_URL: 'https://remote.invalid',
    GITHUB_OUTPUT: '/output',
    GITHUB_ENV: '/env',
    NODE_OPTIONS: '--require attacker',
  });
  assert.deepEqual(env, { PATH: '/bin', CI: 'true' });
});

test('snapshot traversal refuses symlink directories and keeps nested image identities', () => {
  const root = mkdtempSync(join(tmpdir(), 'snapshot-descriptor-'));
  try {
    mkdirSync(join(root, 'mobile'));
    writeFileSync(join(root, 'mobile', 'page.png'), PNG);
    assert.deepEqual(Object.keys(snapshotInventory(root)), ['mobile/page.png']);
    symlinkSync(join(root, 'mobile'), join(root, 'linked-directory'));
    assert.throws(() => snapshotInventory(root), /symbolic links/u);
    rmSync(join(root, 'linked-directory'));
    symlinkSync(root, join(root, 'cycle'));
    assert.throws(() => snapshotInventory(root), /symbolic links/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
