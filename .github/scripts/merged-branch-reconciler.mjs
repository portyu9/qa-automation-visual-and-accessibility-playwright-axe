// Use only via accepted-main github-script. PRs may execute the offline self-test.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const SHA = /^[0-9a-f]{40}$/;
const MAX_AGE_DAYS = 180;

export function eligibleMergedBotPull(pull, repository, openHeads) {
  const branch = pull?.head?.ref;
  return [
    pull?.state === 'closed',
    Boolean(pull?.merged_at),
    SHA.test(pull?.head?.sha || ''),
    SHA.test(pull?.merge_commit_sha || ''),
    pull?.base?.ref === 'main',
    pull?.head?.repo?.full_name === repository,
    pull?.user?.login === 'dependabot[bot]',
    typeof branch === 'string',
    branch?.startsWith('dependabot/'),
    branch !== 'dependabot/',
    !openHeads.has(branch),
  ].every(Boolean);
}

export function isIntegratedUnprotectedRef(pull, branch, comparison) {
  return [
    Boolean(branch),
    branch?.protected === false,
    branch?.commit?.sha === pull?.head?.sha,
    comparison?.ahead_by === 0,
    comparison?.status === 'behind' || comparison?.status === 'identical',
  ].every(Boolean);
}

export function selfTest() {
  const repository = 'fixture/qa-automation';
  const sha = 'a'.repeat(40);
  const canonical = {
    state: 'closed',
    merged_at: '2026-11-30T00:00:00Z',
    merge_commit_sha: 'b'.repeat(40),
    base: { ref: 'main' },
    head: {
      ref: 'dependabot/npm_and_yarn/updated-package',
      sha,
      repo: { full_name: repository },
    },
    user: { login: 'dependabot[bot]' },
  };
  assert.equal(eligibleMergedBotPull(canonical, repository, new Set()), true);
  const mutations = [
    { ...canonical, state: 'open' },
    { ...canonical, merged_at: null },
    { ...canonical, merge_commit_sha: null },
    { ...canonical, base: { ref: 'other' } },
    { ...canonical, user: { login: 'human' } },
    { ...canonical, head: { ...canonical.head, sha: 'short' } },
    { ...canonical, head: { ...canonical.head, ref: 'main' } },
    { ...canonical, head: { ...canonical.head, ref: 'feature/new' } },
    { ...canonical, head: { ...canonical.head, repo: { full_name: 'other/fork' } } },
  ];
  for (const changed of mutations) {
    assert.equal(eligibleMergedBotPull(changed, repository, new Set()), false);
  }
  assert.equal(
    eligibleMergedBotPull(canonical, repository, new Set([canonical.head.ref])),
    false,
  );
  const unprotected = { protected: false, commit: { sha } };
  const integrated = { ahead_by: 0, status: 'behind' };
  assert.equal(isIntegratedUnprotectedRef(canonical, unprotected, integrated), true);
  assert.equal(
    isIntegratedUnprotectedRef(canonical, { ...unprotected, protected: true }, integrated),
    false,
  );
  assert.equal(
    isIntegratedUnprotectedRef(
      canonical,
      { ...unprotected, commit: { sha: 'c'.repeat(40) } },
      integrated,
    ),
    false,
  );
  assert.equal(
    isIntegratedUnprotectedRef(canonical, unprotected, { ahead_by: 1, status: 'diverged' }),
    false,
  );
  assert.equal(
    isIntegratedUnprotectedRef(canonical, unprotected, { ahead_by: 0, status: 'ahead' }),
    false,
  );
  console.log('Merged Dependabot branch cleanup: fail-closed fixtures PASS');
}

function missing(error) {
  return error?.status === 404;
}

export async function cleanupMergedDependabotBranches({ github, context, core }) {
  const { owner, repo } = context.repo;
  const repository = owner + '/' + repo;
  const defaultBranch = context.payload.repository?.default_branch || 'main';
  if (defaultBranch !== 'main' || context.ref !== 'refs/heads/main') {
    throw new Error('Merged-branch maintenance requires trusted refs/heads/main');
  }
  const [{ data: main }, openPulls, closedPulls] = await Promise.all([
    github.rest.repos.getBranch({ owner, repo, branch: 'main' }),
    github.paginate(github.rest.pulls.list, { owner, repo, state: 'open', per_page: 100 }),
    github.paginate(github.rest.pulls.list, {
      owner,
      repo,
      state: 'closed',
      sort: 'updated',
      direction: 'desc',
      per_page: 100,
    }),
  ]);
  const mainSha = main.commit.sha;
  if (!SHA.test(mainSha)) throw new Error('Cannot attest a canonical main commit');
  const openHeads = new Set(
    openPulls
      .filter((pull) => pull.head?.repo?.full_name === repository)
      .map((pull) => pull.head.ref),
  );
  const cutoff = Date.now() - MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
  let deleted = 0;
  let preserved = 0;
  for (const pull of closedPulls) {
    if (Date.parse(pull.merged_at || '') < cutoff) continue;
    if (!eligibleMergedBotPull(pull, repository, openHeads)) continue;
    const name = pull.head.ref;
    let branch;
    try {
      ({ data: branch } = await github.rest.repos.getBranch({ owner, repo, branch: name }));
    } catch (error) {
      if (missing(error)) continue;
      throw error;
    }
    if (branch.protected || branch.commit?.sha !== pull.head.sha) {
      preserved += 1;
      core.warning('Preserved ' + name + ': protected or changed branch head');
      continue;
    }
    const { data: comparison } = await github.rest.repos.compareCommits({
      owner,
      repo,
      base: mainSha,
      head: pull.head.sha,
    });
    if (!isIntegratedUnprotectedRef(pull, branch, comparison)) {
      preserved += 1;
      core.warning('Preserved ' + name + ': unmerged unique commits or uncertain ancestry');
      continue;
    }
    // GitHub DELETE refs has no SHA lease. Verify the ref twice, immediately before deleting.
    const { data: latest } = await github.rest.repos.getBranch({ owner, repo, branch: name });
    if (!isIntegratedUnprotectedRef(pull, latest, comparison)) {
      preserved += 1;
      core.warning('Preserved ' + name + ': concurrent ref mutation');
      continue;
    }
    try {
      await github.rest.git.deleteRef({ owner, repo, ref: 'heads/' + name });
      deleted += 1;
      core.info('Deleted fully merged Dependabot branch ' + name + ' from PR #' + pull.number);
    } catch (error) {
      if (missing(error)) continue;
      throw error;
    }
  }
  core.info(
    'Merged-branch reconciliation: deleted=' +
      deleted +
      '; preserved=' +
      preserved +
      '; closed PRs evaluated=' +
      closedPulls.length,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] !== '--self-test') {
    throw new Error('Only --self-test is executable directly; live run needs github-script');
  }
  selfTest();
}
