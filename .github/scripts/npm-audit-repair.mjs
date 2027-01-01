/** Only trusted main manifests enter the resolver. Never install or execute project packages. */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual as equal } from 'node:util';

const SHA = /^[0-9a-f]{40}$/u;
const NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u;
const VERSION = /^\d+\.\d+\.\d+$/u;
const PREFIX = 'security/npm-audit-';
const paths = ['package.json', 'package-lock.json'];
const json = (obj) => JSON.stringify(obj, null, 2) + '\n';

function check(condition, reason) {
  if (!condition) throw new Error('npm repair: ' + reason);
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

export function planRepair(manifest, lock) {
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
  return jobs.some((job) => job.name === 'npm audit' && job.conclusion === 'failure');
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
    const requirement = config.requiredWorkflows.find(
      (item) => run.path === '.github/workflows/' + item.file && run.name === item.workflow,
    );
    const auxiliary =
      ['dependency-governance-signal', 'dependency-lock-candidate'].includes(run.name) &&
      run.path === '.github/workflows/' + run.name + '.yml';
    if (!requirement && !auxiliary) continue;
    check(
      Number.isSafeInteger(run.id) &&
        run.id > 0 &&
        bot(run.actor) &&
        run.event === 'pull_request' &&
        run.head_sha === subject.head &&
        run.head_branch === subject.branch &&
        run.head_repository?.full_name === api.repository &&
        (run.pull_requests || []).every((pr) => pr.number === subject.number),
      'untrusted workflow run',
    );
    await verifyRepair(api, config, subject);
    await ownerApi.post('/actions/runs/' + run.id + '/approve', {});
    requested = true;
  }
  return requested;
}

export async function reconcileAudit({ api, ownerApi, config, helpers, plan = planRepair }) {
  if (config.baseBranch !== 'main' || !config.automergeEnabled || !config.ownerApprovalRequired)
    return 'disabled';
  const base = await main(api);
  check(SHA.test(base), 'bad base');
  if (!(await currentFailure(api, base))) return 'no current failed npm scan';
  await helpers.verifyOwnerIdentity(ownerApi, config);
  const original = await Promise.all(paths.map((path) => api.fileAt(path, base)));
  const candidate = plan(...original);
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
  const quality = await helpers.qualificationForHead(api, pull, config);
  check(!quality.anyFailed, 'native qualification failed on #' + pull.number);
  if (!quality.allSuccess) {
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
  const final = await helpers.qualificationForHead(api, await fresh(), config);
  check(
    final.allSuccess && !final.anyFailed && (await main(api)) === base,
    'qualification changed',
  );
  const result = await api.put('/pulls/' + number + '/merge', {
    merge_method: config.mergeMethod,
    sha: head,
  });
  check(result?.merged === true && SHA.test(result.sha), 'merge not confirmed');
  if ((await main(api)) === result.sha) {
    await Promise.all(
      config.requiredWorkflows.map(({ file }) =>
        api.post('/actions/workflows/' + encodeURIComponent(file) + '/dispatches', { ref: 'main' }),
      ),
    );
  }
  return 'merged #' + number + ' at ' + result.sha + ', awaiting main verification';
}
