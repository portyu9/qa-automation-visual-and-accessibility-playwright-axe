/** Only trusted main manifests enter the resolver. Never install or execute project packages. */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual as equal } from 'node:util';

import recoveryConfig from '../dependency-recovery.json' with { type: 'json' };

const SHA = /^[0-9a-f]{40}$/u;
const NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u;
const VERSION = /^\d+\.\d+\.\d+$/u;
const PREFIX = 'security/npm-audit-';
const paths = ['package.json', 'package-lock.json'];
const json = (obj) => JSON.stringify(obj, null, 2) + '\n';

function check(condition, reason) {
  if (!condition) throw new Error('npm repair: ' + reason);
}

// Only code-owned destinations and merge semantics may reach privileged requests.
// A change to the required workflow set must be reviewed alongside this contract.
const nativeWorkflows = [
  { workflow: 'ci', gate: 'quality-gate', file: 'ci.yml' },
  { workflow: 'security', gate: 'security-gate', file: 'security.yml' },
];
function checkPolicy(config) {
  check(
    config.mergeMethod === 'merge' && equal(config.requiredWorkflows, nativeWorkflows),
    'unreviewed repair workflow or merge method',
  );
}

function npm(cwd, args, audit = false) {
  // Do not inherit tokens, project .npmrc, local binaries or lifecycle hooks.
  const result = spawnSync(
    'npm',
    [...args, '--ignore-scripts', '--no-fund', '--registry=https://registry.npmjs.org/'],
    {
      cwd,
      encoding: 'utf8',
      timeout: 120000,
      maxBuffer: 4 * 1024 * 1024,
      env: {
        PATH: process.env.PATH,
        HTTPS_PROXY: process.env.HTTPS_PROXY,
        NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS,
        HOME: cwd,
        CI: 'true',
        npm_config_userconfig: '/dev/null',
      },
    },
  );
  check(
    !result.error && (result.status === 0 || (audit && result.status === 1)),
    'npm ' + args[0] + ' did not complete',
  );
  if (!audit) return;
  const report = JSON.parse(result.stdout);
  const total = report.metadata?.vulnerabilities?.total;
  check(
    report.auditReportVersion === 2 &&
      !report.error &&
      Number.isSafeInteger(total) &&
      total >= 0 &&
      report.vulnerabilities &&
      Object.keys(report.vulnerabilities).length === total &&
      result.status === Number(total > 0),
    'invalid advisory evidence',
  );
  return report.vulnerabilities;
}

export function validateDelta(before, after, targets) {
  const { packages: old, ...a } = before;
  const { packages: next, ...b } = after;
  check(
    a.lockfileVersion === 3 &&
      equal(a, b) &&
      equal(old[''], next['']) &&
      equal(Object.keys(old).sort(), Object.keys(next).sort()),
    'root or package inventory changed',
  );
  const changed = new Set();
  for (const [path, row] of Object.entries(next)) {
    const previous = old[path];
    if (equal(previous, row)) continue;
    const name = path.split('node_modules/').at(-1);
    const [major, minor, patch] = previous.version.split('.').map(Number);
    const [m, n, p] = row.version.split('.').map(Number);
    check(
      NAME.test(name) &&
        VERSION.test(row.version) &&
        VERSION.test(previous.version) &&
        major === m &&
        (n > minor || (n === minor && p > patch)) &&
        (major > 0 || n === minor),
      'only stable in-major upgrades are automatic',
    );
    const file = name.split('/').at(-1) + '-' + row.version + '.tgz';
    check(
      row.resolved === 'https://registry.npmjs.org/' + name + '/-/' + file &&
        /^sha512-[a-zA-Z0-9+/]{86}==$/u.test(row.integrity) &&
        !row.link &&
        !row.hasInstallScript &&
        !row.inBundle &&
        equal(row.bin, previous.bin) &&
        !row.name,
      'unsupported registry or executable metadata',
    );
    changed.add(name);
  }
  check(targets.length > 0 && targets.every((name) => changed.has(name)), 'unresolved advisory');
  const allowed = new Set(targets);
  for (const name of allowed) {
    for (const [path, row] of Object.entries(next)) {
      if (path.endsWith('node_modules/' + name)) {
        for (const dep of Object.keys(row.dependencies || {}))
          if (changed.has(dep)) allowed.add(dep);
      }
    }
  }
  check(
    [...changed].every((name) => allowed.has(name)),
    'unrelated dependency change',
  );
}

export function planRepair(manifest, lock, highOnly = false) {
  const pkg = JSON.parse(manifest);
  const before = JSON.parse(lock);
  const cwd = mkdtempSync(join(tmpdir(), 'npm-repair-'));
  try {
    const save = (name, data) => writeFileSync(join(cwd, name), data);
    save(paths[0], manifest);
    save(paths[1], lock);
    const audit = () =>
      npm(cwd, ['audit', '--json', '--audit-level=low', '--package-lock-only'], true);
    const issues = audit();
    if (!Object.keys(issues).length) return null;
    if (
      highOnly &&
      !Object.values(issues).some((row) => ['high', 'critical'].includes(row.severity))
    )
      return null;
    const targets = Object.keys(issues)
      .filter((name) => issues[name].via.some((v) => v && typeof v === 'object'))
      .sort();
    check(targets.length > 0 && targets.length <= 25, 'no bounded repair set');
    const pins = [];
    for (const name of targets) {
      check(
        NAME.test(name) &&
          name.length <= 214 &&
          issues[name].name === name &&
          issues[name].nodes.length &&
          issues[name].nodes.every(
            (key) => key.endsWith('node_modules/' + name) && before.packages[key],
          ),
        'invalid package target',
      );
      const pin = pkg.overrides?.[name];
      if (typeof pin === 'string' && VERSION.test(pin)) {
        pins.push(name);
        pkg.overrides[name] = '^' + pin;
      }
    }
    if (pins.length) save(paths[0], json(pkg));
    npm(cwd, ['update', '--no-audit', '--package-lock-only', ...targets]);
    const updated = readFileSync(join(cwd, paths[1]), 'utf8');
    const after = JSON.parse(updated);
    validateDelta(before, after, targets);
    check(json(after) === updated, 'noncanonical lock encoding');
    for (const name of pins) pkg.overrides[name] = after.packages['node_modules/' + name].version;
    if (pins.length) save(paths[0], json(pkg));
    npm(cwd, ['ci', '--dry-run', '--no-audit']);
    check(Object.keys(audit()).length === 0, 'candidate audit is not clean');
    return { 'package.json': pins.length ? json(pkg) : manifest, 'package-lock.json': json(after) };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const bot = (user) => user?.id === 41898282 && user.login === 'github-actions[bot]';
const main = async (api) => (await api.get('/git/ref/heads/main')).object.sha;

async function currentFailure(api, base) {
  const response = await api.get(
    '/actions/workflows/security.yml/runs?branch=main&head_sha=' + base + '&per_page=20',
  );
  const scan = response.workflow_runs.find(
    (run) =>
      run.head_sha === base &&
      run.head_branch === 'main' &&
      run.path === '.github/workflows/security.yml' &&
      ['push', 'schedule', 'workflow_dispatch'].includes(run.event),
  );
  if (scan?.conclusion !== 'failure' || scan.status !== 'completed') return false;
  const jobs = await api.paginate('/actions/runs/' + scan.id + '/jobs?filter=latest', 'jobs');
  const failed = jobs.find((job) => job.name === 'npm audit' && job.conclusion === 'failure');
  return failed?.steps?.find(
    (step) => step.conclusion === 'failure' && /^Audit (npm|committed) /.test(step.name),
  )?.name;
}

async function findRef(api, branch) {
  try {
    return (await api.get('/git/ref/heads/' + branch)).object.sha;
  } catch (error) {
    if (/failed \(404\):/u.test(error.message)) return null;
    throw error;
  }
}

// Compare the entire regenerated tree, including modes, before granting CI or review.
export async function verifyRepair(api, config, subject) {
  const { number, head, branch, base, tree } = subject;
  const pull = await api.get('/pulls/' + number);
  check(
    pull.number === number &&
      pull.state === 'open' &&
      pull.merged === false &&
      pull.draft === false &&
      bot(pull.user) &&
      pull.head.repo.full_name === api.repository &&
      pull.base.repo.full_name === api.repository &&
      pull.head.ref === branch &&
      pull.head.sha === head &&
      pull.base.sha === base &&
      pull.base.ref === 'main' &&
      !pull.labels.some(({ name }) => config.manualReviewLabels.includes(name)),
    'changed or held pull request',
  );
  const row = await api.get('/git/commits/' + head);
  check(
    row.sha === head &&
      row.tree.sha === tree &&
      row.parents.length === 1 &&
      row.parents[0].sha === base &&
      (await findRef(api, branch)) === head &&
      (await main(api)) === base,
    'candidate tree, parent or ref changed',
  );
  return pull;
}

async function openRepair(api, base, tree) {
  const branch = PREFIX + base;
  const pulls = await api.paginate(
    '/pulls?state=all&head=' + encodeURIComponent(api.owner + ':' + branch),
  );
  check(pulls.length <= 1, 'ambiguous repair history');
  if (pulls[0]?.state === 'closed') return null;
  let head = await findRef(api, branch);
  const title = 'fix(security): repair npm advisories on ' + base.slice(0, 12);
  if (!head) {
    check(!pulls.length && (await main(api)) === base, 'main or recovery ref moved');
    const commit = await api.post('/git/commits', { message: title, parents: [base], tree });
    head = commit.sha;
    check(SHA.test(head), 'invalid commit');
    await api.post('/git/refs', { ref: 'refs/heads/' + branch, sha: head });
  }
  check(SHA.test(head), 'malformed ref');
  const row = await api.get('/git/commits/' + head);
  check(
    row.sha === head &&
      row.tree.sha === tree &&
      row.parents.length === 1 &&
      row.parents[0].sha === base,
    'ref differs from independent resolution, preserving existing work',
  );
  const pull =
    pulls[0] ||
    (await api.post('/pulls', {
      base: 'main',
      head: branch,
      title,
      draft: false,
      body:
        'Rebuilt from accepted main ' +
        base +
        ' with lifecycle scripts disabled. The candidate must pass every required native check before automated approval.',
    }));
  check(Number.isSafeInteger(pull.number) && pull.number > 0, 'invalid pull request');
  return { number: pull.number, branch, head, base, tree, created: !pulls.length };
}

export function exactRun(run, subject, repository) {
  const [pr] = run.pull_requests || [];
  return (
    Number.isSafeInteger(run.id) &&
    run.id > 0 &&
    Number.isSafeInteger(run.run_attempt) &&
    run.run_attempt >= 1 &&
    run.event === 'pull_request' &&
    bot(run.actor) &&
    run.head_repository?.full_name === repository &&
    run.head_sha === subject.head &&
    run.head_branch === subject.branch &&
    pr?.number === subject.number &&
    run.pull_requests.length === 1 &&
    pr.head?.sha === subject.head &&
    pr.head.ref === subject.branch &&
    pr.base?.ref === 'main' &&
    pr.base.sha === subject.base
  );
}

export async function qualifyRepair(api, subject, config, retry = false) {
  checkPolicy(config);
  const runs = await api.paginate(
    '/actions/runs?event=pull_request&head_sha=' + subject.head,
    'workflow_runs',
  );
  let ready = true;
  for (const { file, workflow, gate } of nativeWorkflows) {
    const run = runs
      .filter((r) => r.path === '.github/workflows/' + file && r.name === workflow)
      .sort((a, b) => b.id - a.id)[0];
    if (!run || run.status !== 'completed') {
      ready = false;
      continue;
    }
    check(exactRun(run, subject, api.repository), 'unbound workflow evidence');
    const path = '/actions/runs/' + run.id;
    const jobs = await api.paginate(path + '/attempts/' + run.run_attempt + '/jobs', 'jobs');
    if (retry && run.conclusion === 'failure' && run.run_attempt === 1) {
      const { classifyRunFailure } = await import('./dependency-recovery-policy.mjs');
      const logsByJobId = {};
      for (const job of jobs.filter(
        (item) => item.conclusion === 'failure' && item.name !== gate,
      )) {
        check(Number.isSafeInteger(job.id), 'invalid job');
        logsByJobId[job.id] = await api.get('/actions/jobs/' + job.id + '/logs');
      }
      const proof = classifyRunFailure({ run, jobs, logsByJobId, gateName: gate, recoveryConfig });
      if (recoveryConfig.enabled && proof.rerunnable) {
        await verifyRepair(api, config, subject);
        const live = await api.get(path);
        check(
          exactRun(live, subject, api.repository) &&
            live.run_attempt === 1 &&
            live.conclusion === 'failure',
          'attempt moved',
        );
        await api.post(path + '/rerun-failed-jobs', {});
        ready = false;
        continue;
      }
    }
    const gates = jobs.filter((job) => job.name === gate);
    check(
      run.conclusion === 'success' &&
        gates.length === 1 &&
        gates[0].status === 'completed' &&
        gates[0].conclusion === 'success' &&
        gates[0].head_sha === subject.head &&
        gates[0].run_id === run.id,
      'required native gate failed on #' + subject.number,
    );
  }
  return ready && nativeWorkflows.length > 0;
}

async function approvePendingRuns(api, ownerApi, subject, config) {
  const list = () =>
    api.paginate('/actions/runs?event=pull_request&head_sha=' + subject.head, 'workflow_runs');
  let runs = await list();
  for (let retry = 0; retry < 3 && !runs.length && subject.created; retry += 1) {
    await delay(5000);
    runs = await list();
  }
  let requested = false;
  for (const run of runs) {
    if (run.status !== 'action_required' && run.conclusion !== 'action_required') continue;
    const requirement = nativeWorkflows.find(
      (item) => run.path === '.github/workflows/' + item.file && run.name === item.workflow,
    );
    const auxiliary =
      ['dependency-governance-signal', 'dependency-lock-candidate'].includes(run.name) &&
      run.path === '.github/workflows/' + run.name + '.yml';
    if (!requirement && !auxiliary) continue;
    check(exactRun(run, subject, api.repository), 'untrusted workflow run');
    await verifyRepair(api, config, subject);
    await ownerApi.post('/actions/runs/' + run.id + '/approve', {});
    requested = true;
  }
  return requested;
}

// The checkout is the workflow's trusted default branch. Read its immutable Git
// objects, never file bytes from a network response or from a pull request.
export function planFromCheckout(base, run = spawnSync, highOnly = false) {
  const git = (...args) => {
    const result = run('git', args, {
      encoding: 'utf8',
      timeout: 15000,
      maxBuffer: 4 * 1024 * 1024,
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    });
    check(result.status === 0 && !result.error, 'cannot verify checkout');
    return result.stdout;
  };
  check(SHA.test(base) && git('rev-parse', 'HEAD').trim() === base, 'trusted checkout is stale');
  const manifest = git('cat-file', 'blob', 'HEAD:package.json');
  const lock = git('cat-file', 'blob', 'HEAD:package-lock.json');
  check(git('rev-parse', 'HEAD').trim() === base, 'checkout moved');
  return planRepair(manifest, lock, highOnly);
}

// A successful merge is not proof of main. Recover a lost dispatch on the next
// sweep. Only a bot-authored, merged repair at the current SHA can enter here.
export async function verifyMergedRepair(api, config, base) {
  checkPolicy(config);
  const associated = await api.get('/commits/' + base + '/pulls?per_page=100');
  const repair = associated.find(
    (pr) =>
      bot(pr.user) &&
      pr.base?.ref === 'main' &&
      pr.merged_at &&
      pr.merge_commit_sha === base &&
      /^security\/npm-audit-[a-f0-9]{40}$/u.test(pr.head?.ref),
  );
  if (!repair) return;
  const age = Date.now() - Date.parse(repair.merged_at);
  if (age < 300000) return;
  const runs = await api.paginate(
    '/actions/runs?head_sha=' + base + '&branch=main',
    'workflow_runs',
  );
  for (const { workflow, file, gate } of nativeWorkflows) {
    const run = runs
      .filter(
        (r) =>
          r.head_sha === base &&
          r.head_branch === 'main' &&
          r.name === workflow &&
          r.path === '.github/workflows/' + file &&
          ['push', 'workflow_dispatch'].includes(r.event),
      )
      .sort((a, b) => b.id - a.id)[0];
    if (!run) {
      const path = '/issues/' + repair.number + '/comments';
      const marker = '<!-- npm-repair-replay:' + base + ':' + file + ' -->';
      const comments = await api.paginate(path);
      check(
        !comments.some((c) => bot(c.user) && c.body.startsWith(marker)),
        'post-merge checks missing after replay: ' + workflow,
      );
      if ((await main(api)) !== base) return;
      await api.post(path, {
        body: marker + '\nRetry missing post-merge ' + workflow + ' once on ' + base,
      });
      await api.post('/actions/workflows/' + encodeURIComponent(file) + '/dispatches', {
        ref: 'main',
      });
      continue;
    }
    if (run.status !== 'completed' && age < 4 * 3600000) continue;
    const jobs = await api.paginate('/actions/runs/' + run.id + '/jobs?filter=latest', 'jobs');
    const gates = jobs.filter((job) => job.name === gate);
    check(
      run.conclusion === 'success' &&
        gates.length === 1 &&
        gates[0].conclusion === 'success' &&
        gates[0].head_sha === base,
      'unverified post-merge gate: ' + workflow,
    );
  }
}

export async function reconcileAudit({ api, ownerApi, config, helpers, plan = planFromCheckout }) {
  checkPolicy(config);
  if (config.baseBranch !== 'main' || !config.automergeEnabled || !config.ownerApprovalRequired)
    return 'disabled';
  const base = await main(api);
  check(SHA.test(base), 'bad base');
  const failure = await currentFailure(api, base);
  if (!failure) {
    if (process.env.GITHUB_EVENT_NAME === 'schedule') await verifyMergedRepair(api, config, base);
    return 'no current failed npm scan';
  }
  await helpers.verifyOwnerIdentity(ownerApi, config);
  const candidate = plan(base, spawnSync, failure.includes('HIGH/CRITICAL'));
  if (!candidate) return 'no reproducible advisory';
  const parent = await api.get('/git/commits/' + base);
  const tree = await api.post('/git/trees', {
    base_tree: parent.tree.sha,
    tree: paths.map((path) => ({ path, mode: '100644', type: 'blob', content: candidate[path] })),
  });
  check(SHA.test(tree.sha) && tree.sha !== parent.tree.sha, 'no repair delta');
  if ((await main(api)) !== base) return 'base advanced';
  const subject = await openRepair(api, base, tree.sha);
  if (!subject) return 'prior PR closed, preserving decision';
  const fresh = () => verifyRepair(api, config, subject);
  const pull = await fresh();
  if (await approvePendingRuns(api, ownerApi, subject, config))
    return 'started native checks on #' + pull.number;
  if (!(await qualifyRepair(api, subject, config, true))) {
    check(
      Date.now() - Date.parse(pull.created_at) < 4 * 3600000,
      'native checks overdue on #' + pull.number,
    );
    return 'waiting for checks on #' + pull.number;
  }
  const { number, head } = subject;
  const reviewPath = '/pulls/' + number + '/reviews';
  const approved = async () => {
    const reviews = await ownerApi.paginate(reviewPath);
    check(!reviews.some((r) => r.state === 'CHANGES_REQUESTED'), 'review veto');
    return reviews.some(
      (r) =>
        r.commit_id === head &&
        r.state === 'APPROVED' &&
        r.user?.login === config.ownerApprovalLogin &&
        r.user.id === config.ownerApprovalUserId,
    );
  };
  if (!(await approved())) {
    await fresh();
    await ownerApi.post(reviewPath, {
      event: 'APPROVE',
      commit_id: head,
      body:
        'Automated owner review of the independently regenerated npm repair after native qualification at ' +
        head,
    });
  }
  check(await approved(), 'missing exact approval');
  await fresh();
  check((await qualifyRepair(api, subject, config)) && (await approved()), 'qualification changed');
  await fresh();
  const result = await api.put('/pulls/' + number + '/merge', { merge_method: 'merge', sha: head });
  check(result?.merged === true && SHA.test(result.sha), 'merge not confirmed');
  if ((await main(api)) === result.sha) {
    await Promise.all(
      nativeWorkflows.map(({ file }) =>
        api.post('/actions/workflows/' + encodeURIComponent(file) + '/dispatches', { ref: 'main' }),
      ),
    );
  }
  return 'merged #' + number + ' at ' + result.sha + ', awaiting main verification';
}
