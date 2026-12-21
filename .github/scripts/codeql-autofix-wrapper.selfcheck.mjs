import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const config = JSON.parse(fs.readFileSync('.github/codeql-autofix.json', 'utf8'));
const governance = JSON.parse(fs.readFileSync('.github/dependency-governance.json', 'utf8'));
const workflow = fs.readFileSync('.github/workflows/codeql-autofix.yml', 'utf8');
const securityWorkflow = fs.readFileSync('.github/workflows/security.yml', 'utf8');

const controllerSha = '4aca606907a89f55ec3d498020f395c70a27887f';
const controllerRepo = 'portyu9/qa-automation-mobile-appium';

function sorted(values) {
  return [...values].sort();
}

test('caller uses bounded live CodeQL discovery without fixed alert numbers', () => {
  assert.equal(Object.hasOwn(config, 'targetAlertNumbers'), false);
  assert.equal(config.maxAlertsPerRun, 2);
  assert.equal(config.maxChangedFiles, 4);
  assert.equal(config.maxChangedLines, 200);
  assert.equal(config.defaultBranch, 'main');
  assert.equal(config.toolName, 'CodeQL');
});

test('caller qualification workflows exactly mirror dependency governance', () => {
  const required = governance.requiredWorkflows.map((item) => item.file);
  assert.deepEqual(sorted(config.qualificationWorkflows), sorted(required));
});

test('autofix cannot modify repository control plane or dependency manifests', () => {
  for (const denied of [
    '.github/workflows/',
    '.github/dependabot.yml',
    '.github/dependency-governance.json',
    '.github/dependency-recovery.json',
    '.github/codeql-autofix.json',
    'package.json',
    'package-lock.json',
    'Dockerfile',
  ]) {
    assert.ok(config.deniedPaths.includes(denied), `${denied} must stay denied`);
  }
});

test('wrapper pins the canonical controller and all external actions immutably', () => {
  assert.match(workflow, new RegExp(`repository: ${controllerRepo.replaceAll('/', '\\/')}`));
  const pinMatches = workflow.match(new RegExp(`ref: ${controllerSha}`, 'g')) || [];
  assert.equal(pinMatches.length, 2);
  for (const match of workflow.matchAll(/uses:\s+([^\s#]+)/g)) {
    const spec = match[1];
    assert.match(spec, /@[0-9a-f]{40}$/u, `workflow dependency is not SHA pinned: ${spec}`);
  }
});

function assertCanonicalSecurityWake(source, producer) {
  const producerName = /^name: ([a-z][a-z0-9-]*)$/mu.exec(producer)?.[1];
  assert.equal(producerName, 'security');
  assert.ok(source.includes('    workflows: [' + producerName + ']\n'));
  assert.ok(source.includes("github.event.workflow_run.name == '" + producerName + "'"));
  assert.ok(source.includes("      - '.github/workflows/security.yml'\n"));
  assert.match(source, /await runCodeqlAutofix\(\{ github, context, core \}\);/u);
  assert.doesNotMatch(source, /normalizedContext|workflow_run:\s*\{/u);
}

test('Autofix wake matches the actual producer and preserves the original event context', () => {
  assertCanonicalSecurityWake(workflow, securityWorkflow);
});

test('Autofix wake rejects producer drift, missing coverage and rewritten event identities', () => {
  for (const changed of [
    workflow.replace('workflows: [security]', 'workflows: [Security]'),
    workflow.replace("name == 'security'", "name == 'Security'"),
    workflow.replace("      - '.github/workflows/security.yml'\n", ''),
    workflow.replace('{ github, context, core }', '{ github, context: {}, core }'),
    workflow.replace('await runCodeqlAutofix({ github, context, core });', ''),
    workflow + '\nconst normalizedContext = {};\n',
    workflow + "\nconst payload = { workflow_run: { name: 'security' } };\n",
  ]) {
    assert.notEqual(changed, workflow);
    assert.throws(() => assertCanonicalSecurityWake(changed, securityWorkflow));
  }
  assert.throws(() =>
    assertCanonicalSecurityWake(
      workflow,
      securityWorkflow.replace('name: security', 'name: Security'),
    ),
  );
});

test('privileged proposal job is impossible on pull_request', () => {
  assert.match(workflow, /propose-fixes:[\s\S]*github\.event_name == 'schedule'/u);
  assert.doesNotMatch(workflow, /propose-fixes:[\s\S]*github\.event_name == 'pull_request'/u);
  assert.match(workflow, /security-events: write/u);
  assert.match(workflow, /pull-requests: write/u);
  assert.match(workflow, /contents: write/u);
  assert.match(workflow, /actions: write/u);
});

test('privileged execution checks out trusted main and imports only canonical controller code', () => {
  assert.match(workflow, /ref: \$\{\{ github\.event\.repository\.default_branch \}\}/u);
  assert.match(workflow, /persist-credentials: false/u);
  assert.match(
    workflow,
    /\.codeql-autofix-controller\/\.github\/scripts\/codeql-autofix-policy\.mjs/u,
  );
});

test('autofix control plane is protected from autonomous dependency updates', () => {
  for (const protectedPath of [
    '.github/codeql-autofix.json',
    '.github/workflows/codeql-autofix.yml',
    '.github/scripts/codeql-autofix-wrapper.selfcheck.mjs',
  ]) {
    assert.ok(
      governance.manualReviewPaths.includes(protectedPath),
      `${protectedPath} must require manual review`,
    );
  }
});
