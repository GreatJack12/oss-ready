import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { checkEligibility, formatMarkdownBadge, formatMarkdownReport, normalizeUsername } from '../src/checker.js';

test('badge links to the checked user without sharing unrelated query or fragment data', () => {
  const report = { user: { login: 'Dev-42' }, verdictLabel: 'Getting Close' };
  assert.equal(
    formatMarkdownBadge(report, 'https://example.org/oss-ready/?user=old&extra=private#details'),
    '[OSS Ready @Dev-42 — Getting Close](<https://example.org/oss-ready/?user=Dev-42>)',
  );
});

test('badge rejects usernames containing Markdown link syntax', () => {
  const report = { user: { login: 'dev](bad)' }, verdictLabel: 'Getting Close' };
  assert.throws(() => formatMarkdownBadge(report, 'https://example.org/'), /Invalid GitHub username/);
});

function runCli(args, count = 3) {
  return spawnSync(process.execPath, ['--input-type=module', '-', 'octocat', '--json', ...args], {
    cwd: new URL('../', import.meta.url),
    encoding: 'utf8',
    input: `
      process.env.GH_TOKEN = 'offline';
      globalThis.fetch = async (url) => {
        if (url.endsWith('/users/octocat')) return Response.json({ login: 'octocat' });
        if (url.includes('/search/issues')) {
          const total = ${JSON.stringify(count)};
          if (total === null) return new Response(null, { status: 503 });
          return Response.json({ total_count: total, items: [] });
        }
        return Response.json([]);
      };
      await import('./bin/oss-ready.mjs');
    `,
  });
}

test('--fail-under keeps the report and fails only below the requested count', () => {
  for (const [limit, expected] of [['0', 0], ['2', 0], ['3', 0], ['4', 1]]) {
    const result = runCli(['--fail-under', limit]);
    assert.equal(result.status, expected, result.stderr);
    assert.equal(JSON.parse(result.stdout).pace.mergedLast12m, 3);
  }
});

test('an unavailable PR count fails only when --fail-under is requested', () => {
  assert.equal(runCli([], null).status, 0);
  const result = runCli(['--fail-under', '0'], null);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /count unavailable/);
  assert.equal(JSON.parse(result.stdout).pace.mergedLast12m, null);
});

test('--fail-under rejects missing or invalid thresholds', () => {
  for (const args of [[], ['-1'], ['1.5'], ['3prs'], ['9007199254740992']]) {
    const result = runCli(['--fail-under', ...args]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--fail-under.*non-negative integer/);
  }
});

function makeResponse(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (k) => headers[k.toLowerCase()] ?? null,
    },
    json: async () => body,
  };
}

function makeMockFetch(routes) {
  return async (url) => {
    for (const [pattern, res] of routes) {
      if (typeof pattern === 'string' ? url.includes(pattern) : pattern.test(url)) {
        return typeof res === 'function' ? res(url) : res;
      }
    }
    return makeResponse(404, {});
  };
}

test('normalizeUsername accepts plain handles, @handles, and GitHub URLs', () => {
  assert.equal(normalizeUsername('GreatJack12'), 'GreatJack12');
  assert.equal(normalizeUsername('@octocat'), 'octocat');
  assert.equal(normalizeUsername('https://github.com/torvalds/linux'), 'torvalds');
  assert.throws(() => normalizeUsername('bad user name!'));
});

test('owner exclusions apply to the full merged PR search, ignoring case and duplicates', async () => {
  for (const excludeOwners of [['Acme'], ['ACME', 'Tools', 'acme', 'DEV']]) {
    const expected = excludeOwners.length === 1 ? ['-user:dev', '-user:acme'] : ['-user:dev', '-user:acme', '-user:tools'];
    let qualifiers;
    const fetchImpl = makeMockFetch([
      [/users\/dev$/, makeResponse(200, { login: 'dev', created_at: '2020-01-01T00:00:00Z' })],
      ['/search/issues', (url) => {
        qualifiers = new URL(url).searchParams.get('q').split(' ').filter((q) => q.startsWith('-user:'));
        return makeResponse(200, { total_count: 98, items: [] });
      }],
    ]);
    const report = await checkEligibility('dev', { fetchImpl, excludeOwners });
    assert.deepEqual(qualifiers, expected);
    assert.equal(report.tracks[2].current, 98);
  }
});

test('flags a newer profile with zero qualifying tracks as not_yet', async () => {
  const fetchImpl = makeMockFetch([
    [
      'api.github.com/users/newdev?',
      makeResponse(404, {}),
    ],
    [
      /api\.github\.com\/users\/newdev$/,
      makeResponse(200, {
        login: 'newdev',
        name: null,
        bio: null,
        avatar_url: 'https://example.test/a.png',
        html_url: 'https://github.com/newdev',
        created_at: '2023-01-01T00:00:00Z',
        followers: 1,
        public_repos: 1,
      }),
    ],
    [
      '/users/newdev/repos',
      makeResponse(200, [
        {
          full_name: 'newdev/hello',
          fork: false,
          stargazers_count: 0,
          forks_count: 0,
          pushed_at: '2026-12-20T00:00:00Z',
          license: null,
        },
      ]),
    ],
    ['/users/newdev/orgs', makeResponse(200, [])],
    ['/users/newdev/events/public', makeResponse(200, [])],
    ['/search/issues', makeResponse(200, { total_count: 0, items: [] })],
    ['registry.npmjs.org', makeResponse(200, { total: 0, objects: [] })],
    ['crates.io', makeResponse(404, {})],
    ['rubygems.org', makeResponse(404, {})],
  ]);

  const report = await checkEligibility('newdev', {
    fetchImpl,
    now: new Date('2026-12-25T00:00:00Z'),
  });

  assert.equal(report.verdict, 'not_yet');
  assert.equal(report.passingCount, 0);
  assert.equal(report.prerequisites[0].pass, true);
  assert.equal(report.prerequisites[1].pass, true);
  assert.equal(report.prerequisites[2].pass, false);
  const md = formatMarkdownReport(report);
  assert.match(md, /@newdev/);
  assert.match(md, /Not Ready Yet/);
});

test('marks Active Contributor track as likely eligible at 100+ merged PRs', async () => {
  const items = Array.from({ length: 100 }, (_, i) => ({
    repository_url: `https://api.github.com/repos/org/repo-${i % 3}`,
    user: { login: 'powerdev' },
  }));
  const fetchImpl = makeMockFetch([
    [
      /api\.github\.com\/users\/powerdev$/,
      makeResponse(200, {
        login: 'powerdev',
        name: 'Power Dev',
        bio: 'OSS',
        avatar_url: 'https://example.test/p.png',
        html_url: 'https://github.com/powerdev',
        created_at: '2020-01-01T00:00:00Z',
        followers: 50,
        public_repos: 10,
      }),
    ],
    [
      '/users/powerdev/repos',
      makeResponse(200, [
        {
          full_name: 'powerdev/tool',
          fork: false,
          stargazers_count: 10,
          forks_count: 2,
          pushed_at: '2026-12-20T00:00:00Z',
          license: { spdx_id: 'MIT' },
        },
      ]),
    ],
    ['/users/powerdev/orgs', makeResponse(200, [])],
    ['/users/powerdev/events/public', makeResponse(200, [])],
    [
      /search\/issues.*author%3Apowerdev/,
      makeResponse(200, { total_count: 108, items }),
    ],
    ['/search/issues', makeResponse(200, { total_count: 0, items: [] })],
    ['registry.npmjs.org', makeResponse(200, { total: 0, objects: [] })],
    ['crates.io', makeResponse(404, {})],
    ['rubygems.org', makeResponse(404, {})],
  ]);

  const report = await checkEligibility('powerdev', {
    fetchImpl,
    now: new Date('2026-12-25T00:00:00Z'),
  });

  assert.equal(report.verdict, 'likely');
  assert.equal(report.passingCount, 1);
  assert.equal(report.tracks.find((t) => t.id === 'active').status, 'pass');
});

test('marks Maintainers track pass at 200k+ npm monthly downloads', async () => {
  const fetchImpl = makeMockFetch([
    [
      /api\.github\.com\/users\/pkgdev$/,
      makeResponse(200, {
        login: 'pkgdev',
        name: 'Pkg Dev',
        bio: 'Maintainer',
        avatar_url: 'https://example.test/m.png',
        html_url: 'https://github.com/pkgdev',
        created_at: '2019-01-01T00:00:00Z',
        followers: 100,
        public_repos: 5,
      }),
    ],
    [
      '/users/pkgdev/repos',
      makeResponse(200, [
        {
          full_name: 'pkgdev/tiny-util',
          fork: false,
          stargazers_count: 50,
          forks_count: 5,
          pushed_at: '2026-12-01T00:00:00Z',
          license: { spdx_id: 'MIT' },
        },
      ]),
    ],
    ['/users/pkgdev/orgs', makeResponse(200, [{ login: 'nodejs' }])],
    ['/users/pkgdev/events/public', makeResponse(200, [])],
    ['/search/issues', makeResponse(200, { total_count: 0, items: [] })],
    [
      'registry.npmjs.org',
      makeResponse(200, { total: 1, objects: [{ package: { name: 'tiny-util' } }] }),
    ],
    ['api.npmjs.org/downloads', makeResponse(200, { downloads: 250_000 })],
    ['crates.io', makeResponse(404, {})],
    ['rubygems.org', makeResponse(404, {})],
  ]);

  const report = await checkEligibility('pkgdev', {
    fetchImpl,
    now: new Date('2026-12-25T00:00:00Z'),
  });

  assert.equal(report.verdict, 'likely');
  assert.equal(report.tracks.find((t) => t.id === 'maintainers').status, 'pass');
  assert.equal(report.tracks.find((t) => t.id === 'core').status, 'pass');
  assert.equal(report.passingCount, 2);
});

test('handles GitHub API rate limiting with a clear error', async () => {
  const fetchImpl = makeMockFetch([
    [
      /api\.github\.com\/users\/ratelimited$/,
      makeResponse(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000000' }),
    ],
  ]);

  await assert.rejects(
    () => checkEligibility('ratelimited', { fetchImpl }),
    (err) => err.rateLimited === true && /rate limit/i.test(err.message),
  );
});

test('computes PR pace, projection, recent PR wins, closest track, and OSS perks', async () => {
  const items = Array.from({ length: 18 }, (_, i) => ({
    repository_url: `https://api.github.com/repos/cool/repo-${i % 2}`,
    title: `Fix bug #${i + 1}`,
    html_url: `https://github.com/cool/repo-${i % 2}/pull/${i + 1}`,
    closed_at: '2026-12-10T00:00:00Z',
    user: { login: 'risingdev' },
  }));
  const fetchImpl = makeMockFetch([
    [
      /api\.github\.com\/users\/risingdev$/,
      makeResponse(200, {
        login: 'risingdev',
        name: 'Rising Dev',
        bio: 'Builder',
        avatar_url: 'https://example.test/r.png',
        html_url: 'https://github.com/risingdev',
        created_at: '2022-01-01T00:00:00Z',
        followers: 12,
        public_repos: 4,
      }),
    ],
    [
      '/users/risingdev/repos',
      makeResponse(200, [
        {
          full_name: 'risingdev/app',
          fork: false,
          stargazers_count: 35,
          forks_count: 4,
          created_at: '2025-01-01T00:00:00Z',
          pushed_at: '2026-12-20T00:00:00Z',
          license: { spdx_id: 'MIT' },
        },
      ]),
    ],
    ['/users/risingdev/orgs', makeResponse(200, [])],
    ['/users/risingdev/events/public', makeResponse(200, [])],
    [
      /search\/issues.*author%3Arisingdev/,
      makeResponse(200, { total_count: 18, items }),
    ],
    ['/search/issues', makeResponse(200, { total_count: 0, items: [] })],
    ['registry.npmjs.org', makeResponse(200, { total: 0, objects: [] })],
    ['crates.io', makeResponse(404, {})],
    ['rubygems.org', makeResponse(404, {})],
  ]);

  const report = await checkEligibility('risingdev', {
    fetchImpl,
    now: new Date('2026-12-25T00:00:00Z'),
  });

  assert.equal(report.pace.mergedLast90d, 18);
  assert.ok(report.pace.prsPerWeek > 1);
  assert.ok(report.pace.projectedDaysTo100 > 0);
  assert.ok(report.pace.projectedDate);
  assert.equal(report.recentMergedPrs.length, 5);
  assert.equal(report.closestTrack.id, 'active');
  assert.equal(report.closestTrack.pct, 18);
  assert.equal(report.ossPerks.length, 6);
  assert.equal(report.ossPerks.find((p) => p.name === '1Password for Open Source').status, 'likely');
  assert.equal(report.ossPerks.find((p) => p.name === 'Vercel Open Source').status, 'likely');
});

function checkProfile({ now = '2026-12-25T00:00:00Z', createdAt = now, events = [], repos = [] } = {}) {
  const fetchImpl = makeMockFetch([
    [
      /api\.github\.com\/users\/sample$/,
      makeResponse(200, { login: 'sample', created_at: createdAt, public_repos: repos.length }),
    ],
    ['/users/sample/repos', makeResponse(200, repos)],
    ['/users/sample/orgs', makeResponse(200, [])],
    ['/users/sample/events/public', makeResponse(200, events)],
    ['/search/issues', makeResponse(200, { total_count: 0, items: [] })],
    ['registry.npmjs.org', makeResponse(200, { objects: [] })],
  ]);
  return checkEligibility('sample', { fetchImpl, now: new Date(now) });
}

test('account age passes on the second anniversary and fails one day earlier', async () => {
  const exact = await checkProfile({ createdAt: '2024-12-25T00:00:00Z' });
  const short = await checkProfile({ createdAt: '2024-12-26T00:00:00Z' });
  assert.equal(exact.prerequisites.find((p) => p.id === 'age').pass, true);
  assert.equal(short.prerequisites.find((p) => p.id === 'age').pass, false);
});

test('a leap day in the interval does not qualify an account early', async () => {
  const report = await checkProfile({
    createdAt: '2023-12-25T12:00:00Z',
    now: '2025-12-25T11:59:59Z',
  });
  assert.equal(report.prerequisites.find((p) => p.id === 'age').pass, false);
});

test('public activity counts at 90 days and expires at 91 days', async () => {
  const exact = await checkProfile({ events: [{ created_at: '2026-09-26T00:00:00Z' }] });
  const older = await checkProfile({ events: [{ created_at: '2026-09-25T00:00:00Z' }] });
  assert.equal(exact.prerequisites.find((p) => p.id === 'activity').pass, true);
  assert.equal(older.prerequisites.find((p) => p.id === 'activity').pass, false);
});

test('only owned repositories with an OSI-approved license count', async () => {
  const repos = [
    { fork: false, license: { spdx_id: 'CC-BY-NC-4.0' } },
    { fork: false, license: null },
    { fork: true, license: { spdx_id: 'MIT' } },
  ];
  const without = await checkProfile({ repos });
  const withMit = await checkProfile({ repos: [...repos, { fork: false, license: { spdx_id: 'MIT' } }] });
  assert.equal(without.prerequisites.find((p) => p.id === 'license').pass, false);
  assert.equal(withMit.prerequisites.find((p) => p.id === 'license').pass, true);
  assert.equal(withMit.user.osiLicensedRepos, 1);
});

test('Markdown shows zero merged external PRs for a new, empty profile', async () => {
  const report = await checkProfile();
  assert.equal(report.user.publicRepos, 0);
  assert.equal(report.prerequisites.find((p) => p.id === 'age').pass, false);
  const markdown = formatMarkdownReport(report);
  assert.match(markdown, /\b0 \/ 100 merged external PRs/);
  assert.doesNotMatch(markdown, /undefined|NaN|Infinity/);
});

test('PyPI counts linked projects once and handles unavailable stats', async () => {
  for (const status of [200, 429, 503, 0]) {
    let calls = 0;
    const fetchImpl = async (url) => {
      if (url.endsWith('/users/octocat')) return Response.json({ login: 'octocat' });
      if (url.includes('/repos?')) return Response.json([
        { homepage: 'https://pypi.org/project/Example_Pkg/' },
        { homepage: 'https://pypi.org/project/example-pkg' },
        { homepage: 'https://pypi.org/project/other/', fork: true },
      ]);
      if (url === 'https://pypistats.org/api/packages/example-pkg/recent') {
        calls++;
        if (!status) throw new TypeError('CORS');
        return Response.json({ data: { last_month: 200000 } }, { status });
      }
      return Response.json([]);
    };
    const report = await checkEligibility('octocat', { fetchImpl });
    assert.equal(calls, 1);
    assert.equal(report.registries.pypi.status, status === 200 ? 'ok' : 'unavailable');
    assert.equal(report.tracks[0].current, status === 200 ? 200000 : 0);
    if (status !== 200) assert.match(report.tracks[0].details, /PyPI: verify/);
  }
});
