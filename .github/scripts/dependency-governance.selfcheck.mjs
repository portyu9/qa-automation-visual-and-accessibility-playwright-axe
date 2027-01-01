/* global structuredClone */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  classifyEcosystem,
  compareSemver,
  ensureOwnerReviewAndApproval,
  GitHubApi,
  eventPullNumber,
  parseDependabotMetadata,
  parsePositiveInteger,
  parseSemverLike,
  reconcileIndependently,
  requestDependabotRefresh,
  resolveConcurrentMerge,
  isExactConcurrentMergeConflict,
  selectQualificationRun,
  validateActionsSemanticChange,
  validateConfig,
  validateDockerSemanticChange,
  validateNpmSemanticChange,
  validateProvenance,
  validateSignedMetadata,
  verifyScheduledOwnerReadiness,
  workflowIdentityMatches,
} from './dependency-governance.mjs';

import governanceConfig from '../dependency-governance.json' with { type: 'json' };

const config = structuredClone(governanceConfig);

const clone = (value) => JSON.parse(JSON.stringify(value));

test('required bot workflow identities exactly match trusted workflow declaration names', () => {
  assert.ok(Array.isArray(config.requiredWorkflows));
  assert.ok(config.requiredWorkflows.length > 0);
  for (const requirement of config.requiredWorkflows) {
    assert.match(requirement.file, /^[A-Za-z0-9._-]+\.ya?ml$/u);
    const source = readFileSync(`.github/workflows/${requirement.file}`, 'utf8');
    const names = [...source.matchAll(/^name: ([A-Za-z0-9._ -]+)\s*$/gmu)];
    assert.equal(names.length, 1, `must have one top-level name: ${requirement.file}`);
    assert.equal(
      requirement.workflow,
      names[0][1].trim(),
      `Dependabot workflow '${requirement.workflow}' must match '${requirement.file}' actual native Actions run name`,
    );
  }
});

const meta = (name, updateType = 'version-update:semver-patch') => [
  { name, version: '1.2.4', updateType },
];

test('semver parser rejects prereleases and classifies risk conservatively', () => {
  assert.deepEqual(parseSemverLike('^1.2.3'), { major: 1, minor: 2, patch: 3, raw: '^1.2.3' });
  assert.equal(parseSemverLike('1.2.3-beta.1'), null);
  assert.equal(compareSemver('1.2.3', '1.2.4').risk, 'patch');
  assert.equal(compareSemver('1.2.3', '1.3.0').risk, 'minor');
  assert.equal(compareSemver('1.2.3', '2.0.0').risk, 'major');
  assert.equal(compareSemver('0.2.3', '0.3.0').risk, 'major-risk');
  assert.equal(compareSemver('1.2.3', '1.2.2').risk, 'downgrade');
});

test('verified Dependabot metadata parser extracts structured update records', () => {
  const message = `deps(deps): update thing\n\n---\nupdated-dependencies:\n- dependency-name: express\n  dependency-version: 5.2.2\n  dependency-type: direct:production\n  update-type: version-update:semver-patch\n- dependency-name: jest\n  dependency-version: 30.5.0\n  dependency-type: direct:development\n  update-type: version-update:semver-minor\n...\n`;
  assert.deepEqual(parseDependabotMetadata(message), [
    {
      name: 'express',
      version: '5.2.2',
      dependencyType: 'direct:production',
      updateType: 'version-update:semver-patch',
    },
    {
      name: 'jest',
      version: '30.5.0',
      dependencyType: 'direct:development',
      updateType: 'version-update:semver-minor',
    },
  ]);
});

test('file scope maps to exactly one ecosystem', () => {
  assert.equal(
    classifyEcosystem([{ filename: 'package.json' }, { filename: 'package-lock.json' }], config),
    'npm',
  );
  assert.equal(classifyEcosystem([{ filename: 'Dockerfile' }], config), 'docker');
  assert.equal(
    classifyEcosystem([{ filename: '.github/workflows/docs.yml' }], config),
    'github-actions',
  );
  assert.equal(
    classifyEcosystem([{ filename: 'package.json' }, { filename: 'README.md' }], config),
    'unknown',
  );
});

function npmFixture(from = '^1.2.3', to = '^1.2.4') {
  const basePackage = {
    name: 'x',
    version: '1.0.0',
    scripts: { test: 'node --test' },
    dependencies: { express: from },
  };
  const headPackage = clone(basePackage);
  headPackage.dependencies = { express: to };
  const baseLock = {
    name: 'x',
    version: '1.0.0',
    lockfileVersion: 3,
    packages: {
      '': { name: 'x', version: '1.0.0', dependencies: { express: from } },
      'node_modules/express': { version: from.replace('^', ''), integrity: 'sha512-old' },
    },
  };
  const headLock = {
    name: 'x',
    version: '1.0.0',
    lockfileVersion: 3,
    packages: {
      '': { name: 'x', version: '1.0.0', dependencies: { express: to } },
      'node_modules/express': { version: to.replace('^', ''), integrity: 'sha512-new' },
    },
  };
  return { basePackage, headPackage, baseLock, headLock };
}

test('npm patch dependency-only update is eligible', () => {
  const f = npmFixture();
  const result = validateNpmSemanticChange(
    f.basePackage,
    f.headPackage,
    f.baseLock,
    f.headLock,
    meta('express'),
  );
  assert.equal(result.eligible, true, result.reasons.join('; '));
  assert.equal(result.changes[0].risk, 'patch');
});

test('signed transitive security-only patch is eligible without package.json changes', () => {
  const f = npmFixture();
  f.headPackage = clone(f.basePackage);
  f.headLock = clone(f.baseLock);
  const before = {
    version: '7.0.6',
    resolved: 'https://registry.npmjs.org/cross-spawn/-/cross-spawn-7.0.6.tgz',
    integrity: 'sha512-old',
    dev: true,
    dependencies: { which: '^2.0.1' },
  };
  f.baseLock.packages['node_modules/cross-spawn'] = clone(before);
  f.headLock.packages['node_modules/cross-spawn'] = {
    ...before,
    version: '7.1.2',
    resolved: 'https://registry.npmjs.org/cross-spawn/-/cross-spawn-7.1.2.tgz',
    integrity: 'sha512-YWJjZA==',
  };
  const signed = meta('cross-spawn', 'security-update:semver-minor');
  signed[0].version = '7.1.2';
  const validate = () =>
    validateNpmSemanticChange(f.basePackage, f.headPackage, f.baseLock, f.headLock, signed);
  assert.equal(validate().eligible, true, validate().reasons.join('; '));
  assert.deepEqual(
    validate().changes.map((c) => c.name),
    ['cross-spawn'],
  );

  f.headLock.packages['node_modules/cross-spawn'].version = '8.0.0';
  assert.equal(validate().eligible, false, 'major transitive upgrade is forbidden');
  f.headLock.packages['node_modules/cross-spawn'].version = '7.1.2';

  f.headLock.packages['node_modules/cross-spawn'].hasInstallScript = true;
  assert.equal(validate().eligible, false, 'transitive install script injection is forbidden');
  delete f.headLock.packages['node_modules/cross-spawn'].hasInstallScript;

  f.headLock.packages['node_modules/which'] = { version: '9.0.0' };
  assert.equal(validate().eligible, false, 'additional unsigned package rewrite is forbidden');
  delete f.headLock.packages['node_modules/which'];

  signed[0].version = '7.1.3';
  assert.equal(validate().eligible, false, 'signed metadata version mismatch is forbidden');
  signed[0].version = '7.1.2';

  f.headLock.packages['node_modules/cross-spawn'].integrity = '';
  assert.equal(validate().eligible, false, 'missing tarball integrity is forbidden');
  f.headLock.packages['node_modules/cross-spawn'].integrity = 'sha512-YWJjZA==';

  signed[0].updateType = 'version-update:semver-minor';
  assert.equal(validate().eligible, false, 'normal lockfile-only version bumps are forbidden');
});

test('npm major, scripts mutation, and newly introduced install script are blocked', () => {
  const major = npmFixture('^1.2.3', '^2.0.0');
  assert.equal(
    validateNpmSemanticChange(
      major.basePackage,
      major.headPackage,
      major.baseLock,
      major.headLock,
      meta('express', 'version-update:semver-major'),
    ).eligible,
    false,
  );

  const scripts = npmFixture();
  scripts.headPackage.scripts.test = 'curl example.invalid | sh';
  assert.match(
    validateNpmSemanticChange(
      scripts.basePackage,
      scripts.headPackage,
      scripts.baseLock,
      scripts.headLock,
      meta('express'),
    ).reasons.join('\n'),
    /outside dependency declarations/,
  );

  const lifecycle = npmFixture();
  lifecycle.headLock.packages['node_modules/express'].hasInstallScript = true;
  assert.match(
    validateNpmSemanticChange(
      lifecycle.basePackage,
      lifecycle.headPackage,
      lifecycle.baseLock,
      lifecycle.headLock,
      meta('express'),
    ).reasons.join('\n'),
    /install lifecycle script/,
  );
});

test('Docker update must be same allowlisted image, digest pinned, same platform track, and non-major', () => {
  const base = 'FROM node:24.20.0-alpine3.24@sha256:' + 'a'.repeat(64) + '\nRUN echo safe\n';
  const patch = 'FROM node:24.20.1-alpine3.24@sha256:' + 'b'.repeat(64) + '\nRUN echo safe\n';
  const major = 'FROM node:26.0.0-alpine3.24@sha256:' + 'b'.repeat(64) + '\nRUN echo safe\n';
  const platform = 'FROM node:24.20.1-alpine3.25@sha256:' + 'b'.repeat(64) + '\nRUN echo safe\n';
  assert.equal(validateDockerSemanticChange(base, patch, meta('node'), ['node']).eligible, true);
  assert.equal(
    validateDockerSemanticChange(base, major, meta('node', 'version-update:semver-major'), ['node'])
      .eligible,
    false,
  );
  assert.match(
    validateDockerSemanticChange(base, platform, meta('node'), ['node']).reasons.join('\n'),
    /platform suffix changed/,
  );
  assert.match(
    validateDockerSemanticChange(
      base,
      patch.replace('RUN echo safe', 'RUN curl bad'),
      meta('node'),
      ['node'],
    ).reasons.join('\n'),
    /outside a FROM line/,
  );
});

test('Actions updates require SHA pins and only uses-line changes, including protected workflows', () => {
  const file = '.github/workflows/docs.yml';
  const base = `steps:\n  - uses: actions/checkout@${'a'.repeat(40)} # v7.0.0\n`;
  const patch = `steps:\n  - uses: actions/checkout@${'b'.repeat(40)} # v7.0.1\n`;
  const major = `steps:\n  - uses: actions/checkout@${'b'.repeat(40)} # v8.0.0\n`;
  const coarseBase = `steps:\n  - uses: actions/checkout@${'a'.repeat(40)} # v7\n`;
  const coarsePatch = `steps:\n  - uses: actions/checkout@${'b'.repeat(40)} # v7\n`;
  assert.equal(
    validateActionsSemanticChange(
      [{ filename: file }],
      { [file]: base },
      { [file]: patch },
      meta('actions/checkout'),
      config.manualReviewPaths,
    ).eligible,
    true,
  );
  assert.equal(
    validateActionsSemanticChange(
      [{ filename: file }],
      { [file]: coarseBase },
      { [file]: coarsePatch },
      meta('actions/checkout'),
      config.manualReviewPaths,
    ).eligible,
    true,
  );
  assert.equal(
    validateActionsSemanticChange(
      [{ filename: file }],
      { [file]: base },
      { [file]: major },
      meta('actions/checkout', 'version-update:semver-major'),
      config.manualReviewPaths,
    ).eligible,
    false,
  );
  const security = '.github/workflows/security.yml';
  assert.equal(
    validateActionsSemanticChange(
      [{ filename: security }],
      { [security]: base },
      { [security]: patch },
      meta('actions/checkout'),
      config.manualReviewPaths,
    ).eligible,
    true,
  );
});

test('governance config cannot silently enable major updates or unprotect control-plane workflows', () => {
  assert.deepEqual(validateConfig(config), []);
  assert.ok(
    validateConfig({
      ...config,
      allowedUpdateTypes: [...config.allowedUpdateTypes, 'version-update:semver-major'],
    }).length > 0,
  );
  assert.ok(validateConfig({ ...config, manualReviewPaths: [] }).length > 0);
  for (const invalid of [undefined, null, false, '30', 0, 29, 1441, 2.5]) {
    assert.ok(validateConfig({ ...config, nativeRefreshEscalationMinutes: invalid }).length > 0);
  }
  assert.ok(validateConfig({ ...config, ownerApprovalRequired: false }).length > 0);
  assert.ok(validateConfig({ ...config, ownerApprovalLogin: '' }).length > 0);
  assert.ok(validateConfig({ ...config, ownerApprovalUserId: 0 }).length > 0);
});

function canonicalFixture() {
  const baseSha = 'a'.repeat(40);
  const headSha = 'b'.repeat(40);
  const pull = {
    number: 41,
    user: { login: config.botLogin, id: config.botUserId },
    base: { ref: config.baseBranch, repo: { full_name: 'o/r' } },
    head: { ref: 'dependabot/npm_and_yarn/routine', repo: { full_name: 'o/r' }, sha: headSha },
    draft: false,
    labels: [],
    created_at: '2026-09-01T12:00:00Z',
    commits: 1,
  };
  const commit = {
    sha: headSha,
    author: { login: config.botLogin, id: config.botUserId },
    committer: { login: config.trustedCommitterLogin },
    commit: {
      author: { name: config.botLogin, email: config.botAuthorEmail },
      committer: { name: config.gitCommitterName, email: config.gitCommitterEmail },
      verification: { verified: true, reason: 'valid', signature: 'fixture-signature' },
      message: `x\nupdated-dependencies:\n- dependency-name: express\n  dependency-version: 5.2.2\n  dependency-type: direct:production\n  update-type: version-update:semver-patch\n...\n\n${config.signedOffBy}`,
    },
    parents: [{ sha: baseSha }],
  };
  return { baseSha, headSha, pull, commit };
}

test('provenance requires canonical GitHub-signed Dependabot identity and a fresh single commit', () => {
  const fixture = canonicalFixture();
  const now = new Date('2026-09-02T12:00:00Z');
  assert.equal(
    validateProvenance({
      pull: fixture.pull,
      commits: [fixture.commit],
      baseSha: fixture.baseSha,
      config,
      now,
    }).eligible,
    true,
  );

  const labeled = clone(fixture.pull);
  labeled.labels = [{ name: 'manual-review' }];
  assert.equal(
    validateProvenance({
      pull: labeled,
      commits: [fixture.commit],
      baseSha: fixture.baseSha,
      config,
      now,
    }).eligible,
    false,
  );
  assert.equal(
    validateProvenance({
      pull: fixture.pull,
      commits: [fixture.commit],
      baseSha: 'c'.repeat(40),
      config,
      now,
    }).eligible,
    false,
  );
  const old = clone(fixture.pull);
  old.created_at = '2026-08-01T12:00:00Z';
  assert.equal(
    validateProvenance({
      pull: old,
      commits: [fixture.commit],
      baseSha: fixture.baseSha,
      config,
      now,
    }).eligible,
    false,
  );
});

test('provenance refuses spoofed bot identity, non-GitHub committer, invalid signature, and missing signoff', () => {
  const fixture = canonicalFixture();
  const bad = clone(fixture.commit);
  bad.author.id = 123;
  bad.commit.author.email = 'dependabot[bot]@example.invalid';
  bad.committer.login = 'someone';
  bad.commit.verification.reason = 'unknown_key';
  bad.commit.message = bad.commit.message.replace(config.signedOffBy, '');
  const result = validateProvenance({
    pull: fixture.pull,
    commits: [bad],
    baseSha: fixture.baseSha,
    config,
    now: new Date('2026-09-02T12:00:00Z'),
  });
  assert.equal(result.eligible, false);
  assert.match(
    result.reasons.join('\n'),
    /numeric identity|author email|materialized|signature|Signed-off-by/,
  );
});

test('signed metadata independently refuses major update classes', () => {
  const patchCommit = {
    commit: {
      message: `x\nupdated-dependencies:\n- dependency-name: express\n  dependency-version: 5.2.2\n  dependency-type: direct:production\n  update-type: version-update:semver-patch\n...\n`,
    },
  };
  const majorCommit = {
    commit: {
      message: `x\nupdated-dependencies:\n- dependency-name: express\n  dependency-version: 6.0.0\n  dependency-type: direct:production\n  update-type: version-update:semver-major\n...\n`,
    },
  };
  assert.equal(validateSignedMetadata(patchCommit, config).eligible, true);
  assert.equal(validateSignedMetadata(majorCommit, config).eligible, false);
});

test('qualification proof binds exact workflow identity and tolerates unavailable empty PR association metadata', () => {
  const fixture = canonicalFixture();
  const requirement = config.requiredWorkflows[0];
  const run = {
    id: 10,
    name: requirement.workflow,
    path: `.github/workflows/${requirement.file}`,
    event: 'pull_request',
    head_sha: fixture.headSha,
    head_branch: fixture.pull.head.ref,
    pull_requests: [],
    updated_at: '2026-09-02T10:00:00Z',
  };
  assert.equal(workflowIdentityMatches(run, fixture.pull, requirement), true);
  assert.equal(
    workflowIdentityMatches(
      { ...run, pull_requests: [{ number: fixture.pull.number }] },
      fixture.pull,
      requirement,
    ),
    true,
  );
  for (const mutation of [
    { path: '.github/workflows/fake.yml' },
    { name: 'fake' },
    { event: 'push' },
    { head_sha: 'c'.repeat(40) },
    { head_branch: 'dependabot/npm_and_yarn/other' },
    { pull_requests: [{ number: 999 }] },
  ])
    assert.equal(
      workflowIdentityMatches({ ...run, ...mutation }, fixture.pull, requirement),
      false,
    );
  const newerWrongPath = {
    ...run,
    id: 11,
    path: '.github/workflows/fake.yml',
    updated_at: '2026-09-02T11:00:00Z',
  };
  assert.equal(selectQualificationRun([newerWrongPath, run], fixture.pull, requirement).id, 10);
});

function ownerApiFixture({ validIdentity = true } = {}) {
  const comments = [];
  const reviews = [];
  const posts = [];
  const owner = {
    login: validIdentity ? config.ownerApprovalLogin : 'not-owner',
    id: validIdentity ? config.ownerApprovalUserId : 999,
  };
  return {
    comments,
    reviews,
    posts,
    api: {
      async get(path) {
        if (path === 'https://api.github.com/user') return owner;
        throw new Error(`unexpected GET ${path}`);
      },
      async paginate(path) {
        if (/\/issues\/\d+\/comments$/u.test(path)) return comments;
        if (/\/pulls\/\d+\/reviews$/u.test(path)) return reviews;
        throw new Error(`unexpected paginate ${path}`);
      },
      async post(path, body) {
        posts.push({ path, body });
        if (/\/issues\/\d+\/comments$/u.test(path)) {
          comments.push({ body: body.body, user: owner });
          return comments.at(-1);
        }
        if (/\/pulls\/\d+\/reviews$/u.test(path)) {
          reviews.push({
            state: body.event === 'APPROVE' ? 'APPROVED' : body.event,
            commit_id: body.commit_id,
            user: owner,
            body: body.body,
          });
          return reviews.at(-1);
        }
        throw new Error(`unexpected POST ${path}`);
      },
    },
  };
}

test('stale Dependabot refresh is owner-authenticated, exact-subject bound, and idempotent', async () => {
  const fixture = canonicalFixture();
  const assessment = {
    pull: fixture.pull,
    baseSha: 'c'.repeat(40),
    provenance: {
      eligible: false,
      reasons: ['PR is not rebased directly on the current base branch head'],
    },
  };
  const owner = ownerApiFixture();
  assert.equal(await requestDependabotRefresh(owner.api, assessment, config), true);
  assert.equal(owner.posts.length, 1);
  assert.match(owner.posts[0].body.body, /^@dependabot rebase/mu);
  assert.match(owner.posts[0].body.body, new RegExp(fixture.headSha));
  assert.match(owner.posts[0].body.body, new RegExp(assessment.baseSha));
  assert.equal(await requestDependabotRefresh(owner.api, assessment, config), true);
  assert.equal(
    owner.posts.length,
    1,
    'same exact stale subject must not post duplicate refresh commands',
  );

  const impostor = ownerApiFixture({ validIdentity: false });
  await assert.rejects(
    () => requestDependabotRefresh(impostor.api, assessment, config),
    /configured repository owner identity/,
  );
});

test('stalled signed Dependabot refresh escalates once after configured lease; rejects invalid timing and spoofed owner', async () => {
  const fixture = canonicalFixture();
  const start = new Date('2026-11-17T00:00:00Z');
  const assessment = {
    pull: fixture.pull,
    baseSha: 'c'.repeat(40),
    provenance: {
      eligible: false,
      reasons: ['PR is not rebased directly on the current base branch head'],
    },
  };
  const owner = ownerApiFixture();
  assert.equal(
    await requestDependabotRefresh(owner.api, assessment, config, { observedAt: start }),
    true,
  );
  assert.match(owner.posts[0].body.body, /^@dependabot rebase\n/mu);
  owner.comments[0].created_at = start.toISOString();
  const justBefore = new Date(start.getTime() + config.nativeRefreshEscalationMinutes * 60_000 - 1);
  assert.equal(
    await requestDependabotRefresh(owner.api, assessment, config, { observedAt: justBefore }),
    true,
  );
  assert.equal(owner.posts.length, 1);
  const expired = new Date(start.getTime() + config.nativeRefreshEscalationMinutes * 60_000);
  assert.equal(
    await requestDependabotRefresh(owner.api, assessment, config, { observedAt: expired }),
    true,
  );
  assert.equal(owner.posts.length, 2);
  assert.match(owner.posts[1].body.body, /^@dependabot recreate\n/mu);
  assert.match(owner.posts[1].body.body, new RegExp(fixture.headSha));
  assert.match(owner.posts[1].body.body, new RegExp(assessment.baseSha));
  await requestDependabotRefresh(owner.api, assessment, config, {
    observedAt: new Date(expired.getTime() + 86_400_000),
  });
  assert.equal(owner.posts.length, 2, 'same signed head must never receive duplicate recreate');
  const newHead = {
    ...assessment,
    pull: { ...assessment.pull, head: { ...assessment.pull.head, sha: 'd'.repeat(40) } },
  };
  await requestDependabotRefresh(owner.api, newHead, config, { observedAt: expired });
  assert.equal(owner.posts.length, 3, 'new exact bot head gets a fresh native rebase');
  assert.match(owner.posts[2].body.body, /^@dependabot rebase\n/mu);

  for (const invalid of ['unverified', '2100-01-01T00:00:00Z']) {
    const held = ownerApiFixture();
    await requestDependabotRefresh(held.api, assessment, config, { observedAt: start });
    held.comments[0].created_at = invalid;
    await requestDependabotRefresh(held.api, assessment, config, { observedAt: expired });
    assert.equal(held.posts.length, 1, 'unknown/future rebase time must not authorize recreate');
  }
  const attacker = ownerApiFixture();
  attacker.comments.push({
    body: owner.posts[0].body.body,
    created_at: start.toISOString(),
    user: { login: 'impostor', id: 1 },
  });
  await requestDependabotRefresh(attacker.api, assessment, config, { observedAt: expired });
  assert.equal(attacker.posts.length, 1, 'spoofed rebase does not authorize recreate');
  assert.match(attacker.posts[0].body.body, /^@dependabot rebase\n/mu);
  await assert.rejects(
    () =>
      requestDependabotRefresh(owner.api, assessment, config, { observedAt: new Date('invalid') }),
    /observation clock/,
  );
  const unsafe = {
    ...assessment,
    provenance: {
      eligible: false,
      reasons: [
        'PR is not rebased directly on the current base branch head',
        'invalid signed source',
      ],
    },
  };
  assert.equal(
    await requestDependabotRefresh(owner.api, unsafe, config, { observedAt: expired }),
    false,
  );
});

test('owner review and approval bind the exact qualified head', async () => {
  const fixture = canonicalFixture();
  const assessment = { pull: fixture.pull };
  const owner = ownerApiFixture();
  await ensureOwnerReviewAndApproval(owner.api, assessment, config);
  assert.equal(owner.comments.length, 1);
  assert.equal(owner.reviews.length, 1);
  assert.equal(owner.reviews[0].state, 'APPROVED');
  assert.equal(owner.reviews[0].commit_id, fixture.headSha);
  assert.match(owner.comments[0].body, new RegExp(fixture.headSha));
  assert.match(owner.reviews[0].body, new RegExp(fixture.headSha));

  await ensureOwnerReviewAndApproval(owner.api, assessment, config);
  assert.equal(owner.comments.length, 1, 'owner review comment must be idempotent per exact head');
  assert.equal(owner.reviews.length, 1, 'owner approval must be idempotent per exact head');

  const fileDerivedConfig = {
    ...config,
    requiredWorkflows: [{ workflow: 'FILE-DERIVED-WORKFLOW', gate: 'file-gate', file: 'file.yml' }],
  };
  const isolatedOwner = ownerApiFixture();
  await ensureOwnerReviewAndApproval(isolatedOwner.api, assessment, fileDerivedConfig);
  assert.doesNotMatch(isolatedOwner.comments[0].body, /FILE-DERIVED-WORKFLOW/u);
  assert.match(
    isolatedOwner.comments[0].body,
    /All configured exact-head qualification gates: \*\*pass\*\*/u,
  );
});

test('manual dispatch PR input accepts only positive safe integers', () => {
  assert.equal(parsePositiveInteger('41'), 41);
  assert.equal(eventPullNumber({ inputs: { 'pr-number': '41' } }, 'workflow_dispatch'), 41);
  for (const value of ['0', '-1', '1.5', 'abc', '9007199254740992'])
    assert.throws(() => parsePositiveInteger(value, 'pr-number'));
});

test('scheduled zero-bot sweeps fail unless the exact configured owner authenticates', async () => {
  let checked = 0;
  const owner = {
    async get(path) {
      assert.equal(path, 'https://api.github.com/user');
      checked += 1;
      return { login: config.ownerApprovalLogin, id: config.ownerApprovalUserId };
    },
  };
  assert.deepEqual(
    await verifyScheduledOwnerReadiness({ eventName: 'schedule', ownerApi: owner, config }),
    { checked: true, identity: 'verified' },
  );
  assert.equal(checked, 1);
  await assert.rejects(
    () => verifyScheduledOwnerReadiness({ eventName: 'schedule', ownerApi: null, config }),
    /DEPENDABOT_OWNER_TOKEN is required/,
  );
  await assert.rejects(
    () =>
      verifyScheduledOwnerReadiness({
        eventName: 'schedule',
        ownerApi: {
          get: async () => {
            throw new Error('expired owner token');
          },
        },
        config,
      }),
    /expired owner token/,
  );
  await assert.rejects(
    () =>
      verifyScheduledOwnerReadiness({
        eventName: 'schedule',
        ownerApi: {
          get: async () => ({
            login: config.ownerApprovalLogin,
            id: config.ownerApprovalUserId + 1,
          }),
        },
        config,
      }),
    /configured repository owner identity/,
  );
});

test('scheduled preflight never changes pull_request, push, or workflow_run behavior', async () => {
  const poison = {
    get() {
      throw new Error('unexpected owner preflight on non-schedule event');
    },
  };
  for (const eventName of ['push', 'pull_request', 'pull_request_target', 'workflow_run']) {
    assert.deepEqual(await verifyScheduledOwnerReadiness({ eventName, ownerApi: poison, config }), {
      checked: false,
    });
  }
});

test('scheduled reconciliation isolates per-PR failures and reports all outcomes', async () => {
  const pulls = [{ number: 1 }, { number: 2 }, { number: 3 }];
  const visited = [];
  const result = await reconcileIndependently(pulls, async (pull) => {
    visited.push(pull.number);
    if (pull.number === 2) throw new Error('boom');
    return `ok-${pull.number}`;
  });
  assert.deepEqual(visited, [1, 2, 3]);
  assert.deepEqual(
    result.results.map((item) => item.number),
    [1, 3],
  );
  assert.deepEqual(result.failures, [{ number: 2, error: 'boom' }]);
});

test('privileged governance uses trusted events, not policy-blocked pull_request_target', () => {
  const workflow = readFileSync('.github/workflows/dependency-governance.yml', 'utf8');
  assert.match(workflow, /^ {2}push:/mu);
  assert.match(workflow, /^ {2}pull_request:/mu);
  assert.doesNotMatch(workflow, /^ {2}pull_request_target:/mu);
  assert.match(workflow, /^ {2}workflow_run:/mu);
  assert.match(workflow, /^ {2}schedule:/mu);
  assert.match(workflow, /^ {2}workflow_dispatch:/mu);
  assert.match(workflow, /if: github.event_name == 'pull_request'/u);
  assert.match(workflow, /github.event_name != 'pull_request' &&/u);
  assert.match(workflow, /github.ref == 'refs\/heads\/main' &&/u);
  const completionTriggers = workflow.match(/^ {4}workflows: \[([^\]\n]+)\]/mu)?.[1];
  assert.ok(completionTriggers, 'workflow_run must have explicit completion triggers');
  assert.deepEqual(
    completionTriggers.split(',').map((name) => name.trim()),
    config.requiredWorkflows.map(({ workflow: name }) => name),
    'the workflow_run trigger must use the exact canonical CI/security workflow names',
  );
  assert.match(workflow, /ref: \$\{\{ github\.event\.repository\.default_branch \}\}/);
  assert.match(workflow, /persist-credentials: false/);
  assert.match(workflow, /DEPENDABOT_OWNER_TOKEN/);
  assert.doesNotMatch(workflow, /ref:\s*\$\{\{\s*github\.event\.pull_request\.head/);
  assert.doesNotMatch(workflow, /ref:\s*\$\{\{\s*github\.event\.workflow_run\.head_sha/);
});

function mockGithubApiFetch(outcomes) {
  const originalFetch = globalThis.fetch;
  const requests = [];
  let index = 0;
  globalThis.fetch = async (url, options) => {
    requests.push([url, options.method, options.headers.Authorization]);
    const status = outcomes[index];
    index += 1;
    assert.ok(status, 'unexpected extra request');
    const payload = status === 200 ? { authenticated: true } : { message: 'fixture error' };
    return { status, ok: status === 200, text: async () => JSON.stringify(payload) };
  };
  return {
    requests,
    restore() {
      globalThis.fetch = originalFetch;
    },
  };
}

function testApi() {
  return new GitHubApi({
    token: 'fixture-owner-token',
    repository: 'portyu9/qa-automation-visual-and-accessibility-playwright-axe',
    maxPaginationPages: 2,
  });
}

test('authenticated GET retries only transient GitHub server responses', async () => {
  for (const status of [500, 502, 503, 504]) {
    const mock = mockGithubApiFetch([status, 200]);
    try {
      const identity = await testApi().get('https://api.github.com/user');
      assert.deepEqual(identity, { authenticated: true });
      assert.equal(mock.requests.length, 2);
      for (const request of mock.requests) {
        assert.equal(request[0], 'https://api.github.com/user');
        assert.equal(request[1], 'GET');
        assert.equal(request[2], 'Bearer fixture-owner-token');
      }
    } finally {
      mock.restore();
    }
  }
});

test('exhausted transient GET responses fail closed at exactly three attempts', async () => {
  const mock = mockGithubApiFetch([500, 500, 500]);
  try {
    await assert.rejects(testApi().get('/pulls/17'), /500/);
    assert.equal(mock.requests.length, 3);
  } finally {
    mock.restore();
  }
});

test('unauthorized, policy and rate-limit GET failures never retry', async () => {
  for (const status of [400, 401, 403, 404, 409, 422, 429]) {
    const mock = mockGithubApiFetch([status]);
    try {
      await assert.rejects(testApi().get('/pulls/17'));
      assert.equal(mock.requests.length, 1);
    } finally {
      mock.restore();
    }
  }
});

test('mutation failures never retry even with transient HTTP 500', async () => {
  for (const method of ['POST', 'PATCH', 'PUT']) {
    const mock = mockGithubApiFetch([500]);
    try {
      const change = testApi().request(method, '/pulls/17/merge', { method });
      await assert.rejects(change, /500/);
      assert.equal(mock.requests.length, 1);
      assert.equal(mock.requests[0][1], method);
    } finally {
      mock.restore();
    }
  }
});

test('405 merge already in progress is narrowly recognized without replaying PUT', async () => {
  const api = testApi();
  const path = `${api.root}/pulls/88/merge`;
  assert.equal(
    isExactConcurrentMergeConflict(
      new Error(`GitHub API PUT ${path} failed (405): Merge already in progress`),
      api,
      88,
    ),
    true,
  );
  for (const error of [
    `GitHub API PUT ${path} failed (405): Method not allowed`,
    `GitHub API PUT ${path} failed (403): Merge already in progress`,
    `GitHub API POST ${path} failed (405): Merge already in progress`,
    `GitHub API PUT ${api.root}/pulls/89/merge failed (405): Merge already in progress`,
  ]) {
    assert.equal(isExactConcurrentMergeConflict(new Error(error), api, 88), false);
  }
});

test('concurrent merge resolver accepts only exact head and verified merge commit', async () => {
  const head = 'a'.repeat(40);
  const merge = 'b'.repeat(40);
  const requests = [];
  const waits = [];
  const api = {
    async get(path) {
      requests.push(path);
      if (requests.length === 1) {
        return { number: 88, head: { sha: head }, state: 'open', merged: false };
      }
      return {
        number: 88,
        head: { sha: head },
        state: 'closed',
        merged: true,
        merge_commit_sha: merge,
      };
    },
  };
  const result = await resolveConcurrentMerge(api, 88, head, {
    pause: async (ms) => waits.push(ms),
  });
  assert.deepEqual(result, { merged: true, sha: merge });
  assert.deepEqual(requests, ['/pulls/88', '/pulls/88']);
  assert.deepEqual(waits, [250]);
});

test('concurrent merge resolver defers boundedly if GitHub is still merging', async () => {
  const head = 'a'.repeat(40);
  let reads = 0;
  const waits = [];
  const api = {
    async get(path) {
      assert.equal(path, '/pulls/88');
      reads += 1;
      return { number: 88, head: { sha: head }, state: 'open', merged: false };
    },
  };
  const result = await resolveConcurrentMerge(api, 88, head, {
    pause: async (ms) => waits.push(ms),
  });
  assert.deepEqual(result, { merged: false, deferred: true });
  assert.equal(reads, 3);
  assert.deepEqual(waits, [250, 500]);
});

test('concurrent merge resolver fails closed on changed head and ambiguous terminal state', async () => {
  const head = 'a'.repeat(40);
  for (const live of [
    {
      number: 88,
      head: { sha: 'b'.repeat(40) },
      state: 'closed',
      merged: true,
      merge_commit_sha: 'c'.repeat(40),
    },
    { number: 88, head: { sha: head }, state: 'closed', merged: false },
    { number: 88, head: { sha: head }, state: 'closed', merged: true },
    {
      number: 89,
      head: { sha: head },
      state: 'closed',
      merged: true,
      merge_commit_sha: 'c'.repeat(40),
    },
  ]) {
    const api = { get: async () => live };
    await assert.rejects(
      resolveConcurrentMerge(api, 88, head, {
        pause: async () => {
          throw new Error('must not wait');
        },
      }),
      /concurrent merge resolution/,
    );
  }
  const api = { get: async () => null };
  await assert.rejects(resolveConcurrentMerge(api, 88, 'non-sha'), /bounded exact-head identity/);
});

test('owner-privileged governance executes only from the protected main ref', () => {
  const workflow = readFileSync('.github/workflows/dependency-governance.yml', 'utf8');
  const sections = workflow.split('\n  govern:\n');
  assert.equal(sections.length, 2);
  const actual = sections[1].split('    runs-on:')[0].trimEnd();
  assert.equal(
    actual,
    [
      '    name: govern-dependabot',
      '    if: >-',
      "      github.event_name != 'pull_request' &&",
      "      github.ref == 'refs/heads/main' &&",
      "      github.event.repository.default_branch == 'main'",
    ].join('\n'),
  );
});

import {
  planFromCheckout,
  reconcileAudit,
  validateDelta,
  exactRun,
  verifyMergedRepair,
} from './npm-audit-repair.mjs';

test('npm incident repair rejects unrelated, unpinned, executable or incompatible changes', () => {
  const entry = (version) => ({
    version,
    resolved: 'https://registry.npmjs.org/ws/-/ws-' + version + '.tgz',
    integrity: 'sha512-' + 'A'.repeat(86) + '==',
  });
  const graph = (row) => ({ lockfileVersion: 3, packages: { '': {}, 'node_modules/ws': row } });
  const before = graph(entry('7.5.14'));
  const after = entry('7.5.16');
  validateDelta(before, graph(after), ['ws']);
  for (const change of [
    entry('8.0.0'),
    entry('7.5.13'),
    { ...after, hasInstallScript: true },
    { ...after, integrity: '' },
    { ...after, resolved: 'https://invalid.example/' },
  ]) {
    assert.throws(() => validateDelta(before, graph(change), ['ws']));
  }
  assert.throws(() => validateDelta(before, graph(after), ['glob']));
  assert.throws(() => validateDelta(before, { ...graph(after), packages: { '': {} } }, ['ws']));
});

function auditFixture() {
  const base = '1'.repeat(40),
    head = '2'.repeat(40),
    tree = '3'.repeat(40);
  const repo = { full_name: 'owner/project' };
  const bot = { login: 'github-actions[bot]', id: 41898282 };
  const branch = 'security/npm-audit-' + base;
  const pull = {
    number: 7,
    user: bot,
    draft: false,
    merged: false,
    state: 'open',
    created_at: new Date().toISOString(),
    labels: [],
    head: { sha: head, repo, ref: branch },
    base: { sha: base, repo, ref: 'main' },
  };
  const state = {
    base,
    tree,
    pull,
    runs: [{ status: 'queued' }],
    writes: [],
    existing: false,
    ref: null,
    green: false,
    reviews: [],
    scan: 'failure',
  };
  const proof = {
    event: 'pull_request',
    actor: bot,
    head_sha: head,
    head_branch: branch,
    head_repository: repo,
    run_attempt: 1,
    pull_requests: [{ number: 7, head: pull.head, base: pull.base }],
  };
  const api = {
    owner: 'owner',
    repository: repo.full_name,
    async get(url) {
      if (url.startsWith('/commits/')) return [];
      if (url === '/git/ref/heads/main') return { object: { sha: state.base } };
      if (url === '/git/ref/heads/' + branch) {
        if (!state.ref) throw new Error('failed (404): absent');
        return { object: { sha: state.ref } };
      }
      if (url.startsWith('/actions/workflows/security.yml/runs?'))
        return {
          workflow_runs: [
            {
              head_sha: base,
              head_branch: 'main',
              path: '.github/workflows/security.yml',
              id: 8,
              status: 'completed',
              conclusion: state.scan,
              event: 'schedule',
            },
          ],
        };
      if (url === '/git/commits/' + base) return { tree: { sha: '4'.repeat(40) } };
      if (url === '/git/commits/' + head)
        return { sha: head, parents: [{ sha: base }], tree: { sha: state.tree } };
      if (url === '/pulls/7') return pull;
      throw new Error(url);
    },
    async paginate(url) {
      if (url.startsWith('/actions/runs/8/jobs'))
        return [
          {
            name: 'npm audit',
            conclusion: 'failure',
            steps: [{ name: 'Audit npm graph at HIGH/CRITICAL severity', conclusion: 'failure' }],
          },
        ];
      if (url.startsWith('/pulls?state=all')) return state.existing ? [pull] : [];
      if (url.startsWith('/actions/runs?')) {
        if (!state.green) return state.runs;
        return config.requiredWorkflows
          .map((item, index) => ({
            ...proof,
            id: 100 + index,
            name: item.workflow,
            path: '.github/workflows/' + item.file,
            status: 'completed',
            conclusion: state.failed ? 'failure' : 'success',
            run_attempt: 2,
          }))
          .concat(state.extra || []);
      }
      if (url.includes('/attempts/2/jobs')) {
        const id = Number(url.split('/')[3]);
        return [
          {
            run_id: id,
            head_sha: head,
            name: config.requiredWorkflows[id - 100].gate,
            status: 'completed',
            conclusion: 'success',
          },
        ];
      }
      if (url === '/pulls/7/reviews') return state.reviews;
      throw new Error(url);
    },
    async post(url, data) {
      state.writes.push(url);
      if (url === '/git/trees') {
        assert.deepEqual(
          data.tree.map((e) => e.path),
          ['package.json', 'package-lock.json'],
        );
        return { sha: tree };
      }
      if (url === '/git/commits') return { sha: head };
      if (url === '/git/refs') {
        state.ref = head;
        return;
      }
      if (url === '/pulls') {
        state.existing = true;
        return pull;
      }
      if (url === '/pulls/7/reviews') {
        assert.equal(data.commit_id, head);
        state.reviews.push({
          state: 'APPROVED',
          user: { login: config.ownerApprovalLogin, id: config.ownerApprovalUserId },
          commit_id: head,
        });
        return;
      }
      if (!url.endsWith('/dispatches') && url !== '/actions/runs/22/approve') throw new Error(url);
    },
    async put(url, data) {
      assert.deepEqual(data, { sha: head, merge_method: 'merge' });
      state.writes.push(url);
      state.base = '5'.repeat(40);
      return { merged: true, sha: state.base };
    },
  };
  const helpers = { verifyOwnerIdentity: async () => {} };
  const run = () =>
    reconcileAudit({
      api,
      ownerApi: api,
      config,
      helpers,
      plan: () => ({ 'package.json': '{}', 'package-lock.json': '{}' }),
    });
  return { run, state, head, branch, bot, repo, proof };
}

test('main audit failure without a Dependabot PR produces one repair, then waits for actual exact-head checks', async () => {
  const { state, run, proof } = auditFixture();
  state.scan = 'success';
  await run();
  assert.equal(state.writes.length, 0);
  state.scan = 'failure';
  state.runs = [
    {
      id: 22,
      status: 'action_required',
      name: 'security',
      path: '.github/workflows/security.yml',
      ...proof,
    },
  ];
  await run();
  assert.ok(state.writes.includes('/actions/runs/22/approve'));
  assert.equal(state.reviews.length, 0);
  state.runs = [];
  state.green = true;
  await run();
  assert.equal(state.writes.filter((path) => path === '/pulls').length, 1);
  assert.equal(
    state.writes.filter((path) => path.endsWith('/dispatches')).length,
    config.requiredWorkflows.length,
  );
  assert.ok(state.writes.includes('/pulls/7/merge'));
});

test('repair refuses tampered trees, vetoes, stale bases and failed native qualification', async () => {
  for (const mutate of [
    (s) => {
      s.tree = '6'.repeat(40);
    },
    (s) => {
      s.pull.labels = [{ name: 'do-not-merge' }];
    },
    (s) => {
      s.pull.base.sha = '7'.repeat(40);
    },
    (s) => {
      s.pull.head.sha = '8'.repeat(40);
    },
    (s) => {
      s.pull.user = { id: 1 };
    },
    (s) => {
      s.reviews = [{ state: 'CHANGES_REQUESTED' }];
    },
    (s) => {
      s.failed = true;
    },
  ]) {
    const { run, state } = auditFixture();
    await run();
    state.green = true;
    mutate(state);
    await assert.rejects(run);
    assert.ok(!state.writes.includes('/pulls/7/merge'));
    assert.ok(!state.writes.includes('/pulls/7/reviews'));
  }
});

test('resume an interrupted ref publication without duplicating or reopening a repair', async () => {
  const { run, state, head } = auditFixture();
  state.ref = head;
  await run();
  assert.ok(!state.writes.includes('/git/refs'));
  assert.equal(state.writes.filter((path) => path === '/pulls').length, 1);
  state.pull.state = 'closed';
  await run();
  assert.equal(state.writes.filter((path) => path === '/pulls').length, 1);
  assert.ok(!state.writes.includes('/pulls/7/merge'));
});

test('only the trusted checkout can supply manifests, and movement aborts before resolution', () => {
  const base = 'a'.repeat(40);
  const calls = [];
  const run = (binary, args, options) => {
    assert.equal(binary, 'git');
    assert.equal(options.env.GITHUB_TOKEN, undefined);
    assert.equal(options.env.DEPENDABOT_OWNER_TOKEN, undefined);
    calls.push(args);
    return { status: 0, stdout: calls.length === 1 ? base : 'b'.repeat(40) };
  };
  assert.throws(() => planFromCheckout(base, run), /checkout moved/);
  assert.deepEqual(calls, [
    ['rev-parse', 'HEAD'],
    ['cat-file', 'blob', 'HEAD:package.json'],
    ['cat-file', 'blob', 'HEAD:package-lock.json'],
    ['rev-parse', 'HEAD'],
  ]);
  assert.throws(() => planFromCheckout(base, run), /checkout is stale/);
});

test('native qualification requires repository, association and the newest workflow', async () => {
  const { run, state, head, branch, proof, repo } = auditFixture();
  const subject = { number: 7, head, branch, base: state.base };
  const evidence = { ...proof, id: 9 };
  assert.ok(exactRun(evidence, subject, repo.full_name));
  for (const change of [
    { pull_requests: [] },
    { head_repository: { full_name: 'fork/project' } },
    { head_sha: 'b'.repeat(40) },
    { actor: { login: 'other' } },
  ]) {
    assert.ok(!exactRun({ ...evidence, ...change }, subject, repo.full_name));
  }
  state.green = true;
  const item = config.requiredWorkflows[0];
  state.extra = [
    {
      ...evidence,
      id: 1000,
      path: '.github/workflows/' + item.file,
      name: item.workflow,
      status: 'in_progress',
    },
  ];
  assert.match(await run(), /waiting for checks/);
  assert.equal(state.reviews.length, 0);
});

test('merged repair retries only missing dispatches and never accepts a missing gate', async () => {
  const base = '5'.repeat(40);
  const { bot, branch } = auditFixture();
  const pr = {
    number: 7,
    head: { ref: branch },
    base: { ref: 'main' },
    user: bot,
    merged_at: new Date(Date.now() - 600000).toISOString(),
    merge_commit_sha: base,
  };
  const comments = [],
    dispatched = [];
  let runs = [];
  const api = {
    get: async (url) => (url.startsWith('/commits/') ? [pr] : { object: { sha: base } }),
    paginate: async (url) => {
      if (url.includes('/comments')) return comments;
      if (url.includes('/jobs')) return [];
      return runs;
    },
    post: async (url, body) => {
      if (url.endsWith('/comments')) comments.push({ user: bot, body: body.body });
      else dispatched.push(url);
    },
  };
  await verifyMergedRepair(api, config, base);
  assert.deepEqual(
    dispatched,
    config.requiredWorkflows.map(({ file }) => '/actions/workflows/' + file + '/dispatches'),
  );
  await assert.rejects(verifyMergedRepair(api, config, base), /missing after replay/);
  const item = config.requiredWorkflows[0];
  runs = [
    {
      id: 20,
      head_sha: base,
      head_branch: 'main',
      name: item.workflow,
      status: 'completed',
      conclusion: 'success',
      path: '.github/workflows/' + item.file,
      event: 'workflow_dispatch',
    },
  ];
  await assert.rejects(verifyMergedRepair(api, config, base), /unverified post-merge/);
});

test('repair rejects unreviewed destinations and merge methods before any API call', async () => {
  const { state } = auditFixture();
  for (const change of [
    (policy) => {
      policy.mergeMethod = 'squash';
    },
    (policy) => {
      policy.requiredWorkflows[0].file = 'untrusted.yml';
    },
    (policy) => {
      policy.requiredWorkflows[0].workflow = 'unexpected';
    },
    (policy) => {
      policy.requiredWorkflows[0].gate = 'different-gate';
    },
    (policy) => {
      policy.requiredWorkflows.pop();
    },
  ]) {
    const policy = structuredClone(config);
    change(policy);
    await assert.rejects(reconcileAudit({ config: policy }), /unreviewed repair/);
    await assert.rejects(verifyMergedRepair({}, policy, state.base), /unreviewed repair/);
  }
});
