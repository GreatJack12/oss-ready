/**
 * Core eligibility checker for the Claude for Open Source program.
 * Pure ES module with zero dependencies — runs in Node.js 20+ and browsers.
 */

export const RECOGNIZED_CORE_REPOS = new Set([
  'torvalds/linux',
  'git/git',
  'python/cpython',
  'rust-lang/rust',
  'nodejs/node',
  'kubernetes/kubernetes',
  'django/django',
  'rails/rails',
]);

export const RECOGNIZED_FOUNDATION_ORGS = new Set([
  'python',
  'rust-lang',
  'nodejs',
  'apache',
  'cncf',
  'kubernetes',
  'torvalds',
  'django',
  'rails',
  'llvm',
  'gcc-mirror',
  'golang',
  'openjdk',
  'eclipse',
  'linux-foundation',
  'ossf',
  'freebsd',
  'systemd',
  'postgresql',
  'sqlite',
  'vuejs',
  'facebook',
  'reactjs',
  'angular',
  'sveltejs',
  'vitejs',
  'eslint',
  'prettier',
  'pytest-dev',
  'numpy',
  'scipy',
  'pandas-dev',
  'scikit-learn',
  'pytorch',
  'tensorflow',
]);

export const OSI_LICENSES = new Set([
  'MIT',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
  'MPL-2.0',
  'GPL-2.0',
  'GPL-2.0-only',
  'GPL-2.0-or-later',
  'GPL-3.0',
  'GPL-3.0-only',
  'GPL-3.0-or-later',
  'LGPL-2.1',
  'LGPL-2.1-only',
  'LGPL-2.1-or-later',
  'LGPL-3.0',
  'LGPL-3.0-only',
  'LGPL-3.0-or-later',
  'AGPL-3.0',
  'AGPL-3.0-only',
  'AGPL-3.0-or-later',
  'Unlicense',
  'Zlib',
  'EPL-2.0',
  'BSL-1.0',
  'CC0-1.0',
]);

export const THRESHOLDS = {
  accountAgeYears: 2,
  recentActivityDays: 90,
  mergedExternalPrs: 100,
  uniqueExternalContributors: 20,
  monthlyDownloads: 200_000,
  dependentRepos: 500,
  dependentPackages: 100,
  criticalityScore: 0.4,
};

function isoDateDaysAgo(now, days) {
  const d = new Date(now.getTime() - days * 86_400_000);
  return d.toISOString().slice(0, 10);
}

function yearsBetween(fromIso, now) {
  const from = new Date(fromIso);
  if (Number.isNaN(from.getTime())) return 0;
  return (now.getTime() - from.getTime()) / (365.25 * 86_400_000);
}

function daysBetween(fromIso, now) {
  const from = new Date(fromIso);
  if (Number.isNaN(from.getTime())) return Infinity;
  return (now.getTime() - from.getTime()) / 86_400_000;
}

export function normalizeUsername(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  const urlMatch = raw.match(/github\.com\/([^/?#]+)/i);
  const cleaned = (urlMatch ? urlMatch[1] : raw).replace(/^@/, '').trim();
  if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/.test(cleaned)) {
    throw new Error(`Invalid GitHub username: "${raw}"`);
  }
  return cleaned;
}

async function fetchJson(fetchImpl, url, headers = {}) {
  const res = await fetchImpl(url, { headers });
  if (res.status === 404) {
    return { ok: false, status: 404, data: null };
  }
  if (res.status === 403 || res.status === 429) {
    const resetHeader = res.headers?.get?.('x-ratelimit-reset');
    const remaining = res.headers?.get?.('x-ratelimit-remaining');
    const resetAt = resetHeader ? new Date(Number(resetHeader) * 1000).toISOString() : null;
    if (remaining === '0' || res.status === 429) {
      return { ok: false, status: res.status, rateLimited: true, resetAt, data: null };
    }
  }
  if (!res.ok) {
    return { ok: false, status: res.status, data: null };
  }
  return { ok: true, status: res.status, data: await res.json() };
}

async function checkNpm(fetchImpl, username) {
  try {
    const url = `https://registry.npmjs.org/-/v1/search?text=maintainer:${encodeURIComponent(username.toLowerCase())}&size=25`;
    const res = await fetchJson(fetchImpl, url);
    if (!res.ok || !Array.isArray(res.data?.objects)) {
      return { status: 'unavailable', packages: 0, monthlyDownloads: 0, topPackages: [] };
    }
    const objects = res.data.objects;
    if (objects.length === 0) {
      return { status: 'ok', packages: 0, monthlyDownloads: 0, topPackages: [] };
    }
    const top = objects.slice(0, 10);
    let total = 0;
    const details = [];
    for (const obj of top) {
      const name = obj?.package?.name;
      if (!name) continue;
      const dl = await fetchJson(
        fetchImpl,
        `https://api.npmjs.org/downloads/point/last-month/${encodeURIComponent(name)}`,
      );
      const downloads = dl.ok && typeof dl.data?.downloads === 'number' ? dl.data.downloads : 0;
      total += downloads;
      details.push({ name, downloads });
    }
    details.sort((a, b) => b.downloads - a.downloads);
    return {
      status: 'ok',
      packages: res.data.total ?? objects.length,
      monthlyDownloads: total,
      topPackages: details.slice(0, 5),
    };
  } catch {
    return { status: 'unavailable', packages: 0, monthlyDownloads: 0, topPackages: [] };
  }
}

async function checkCrates(fetchImpl, username) {
  try {
    const userRes = await fetchJson(
      fetchImpl,
      `https://crates.io/api/v1/users/${encodeURIComponent(username)}`,
      { 'User-Agent': 'oss-ready (https://github.com/GreatJack12/oss-ready)' },
    );
    if (userRes.status === 404) {
      return { status: 'ok', packages: 0, recentDownloads: 0 };
    }
    if (!userRes.ok || !userRes.data?.user?.id) {
      return { status: 'unavailable', packages: 0, recentDownloads: 0 };
    }
    const cratesRes = await fetchJson(
      fetchImpl,
      `https://crates.io/api/v1/crates?user_id=${encodeURIComponent(userRes.data.user.id)}&per_page=100`,
      { 'User-Agent': 'oss-ready (https://github.com/GreatJack12/oss-ready)' },
    );
    if (!cratesRes.ok || !Array.isArray(cratesRes.data?.crates)) {
      return { status: 'unavailable', packages: 0, recentDownloads: 0 };
    }
    const recentDownloads = cratesRes.data.crates.reduce(
      (sum, c) => sum + (Number(c.recent_downloads) || 0),
      0,
    );
    return {
      status: 'ok',
      packages: cratesRes.data.meta?.total ?? cratesRes.data.crates.length,
      recentDownloads,
    };
  } catch {
    return { status: 'unavailable', packages: 0, recentDownloads: 0 };
  }
}

// A GitHub username need not match a PyPI project. Only use explicit project links.
async function checkPyPI(fetchImpl, repos) {
  const names = new Set();
  for (const repo of repos) {
    const match = /^https?:\/\/pypi\.org\/project\/([a-z0-9][a-z0-9._-]*)(?:[/?#]|$)/i.exec(repo.homepage);
    if (match) names.add(match[1].toLowerCase().replace(/[-_.]+/g, '-'));
  }

  let packages = 0;
  let monthlyDownloads = 0;
  for (const name of [...names].slice(0, 5)) {
    try {
      const result = await fetchJson(fetchImpl, `https://pypistats.org/api/packages/${name}/recent`);
      if (result.rateLimited) break;
      const count = result.data?.data?.last_month;
      if (!result.ok || !Number.isSafeInteger(count) || count < 0) continue;
      packages++;
      monthlyDownloads += count;
    } catch {
      // Browser CORS restrictions and network failures leave this package for manual review.
    }
  }
  const status = packages === 0 ? 'unavailable' : packages < names.size ? 'partial' : 'ok';
  return { status, packages, monthlyDownloads };
}

async function checkRubyGems(fetchImpl, username) {
  // rubygems.org omits Access-Control-Allow-Origin, so skip it in browsers to avoid CORS errors.
  if (typeof globalThis.window !== 'undefined') {
    return { status: 'unavailable', exists: false };
  }
  try {
    const res = await fetchJson(
      fetchImpl,
      `https://rubygems.org/api/v1/profiles/${encodeURIComponent(username)}.json`,
    );
    if (res.status === 404) return { status: 'ok', exists: false };
    if (!res.ok) return { status: 'unavailable', exists: false };
    return { status: 'ok', exists: Boolean(res.data?.handle) };
  } catch {
    return { status: 'unavailable', exists: false };
  }
}

/**
 * Evaluate a GitHub username against all Claude for Open Source criteria.
 *
 * @param {string} rawUsername GitHub login or profile URL
 * @param {object} [options]
 * @param {string} [options.token] Optional GitHub PAT (never persisted)
 * @param {typeof fetch} [options.fetchImpl] Custom fetch for testing
 * @param {Date} [options.now] Reference date for testing
 */
export async function checkEligibility(rawUsername, options = {}) {
  const username = normalizeUsername(rawUsername);
  if (!username) {
    throw new Error('Please enter a GitHub username or profile URL.');
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  // Filter in GitHub search so total_count and the sampled PRs share the same scope.
  const excludedOwners = new Set([username.toLowerCase()]);
  for (const owner of options.excludeOwners ?? []) {
    const login = normalizeUsername(owner);
    if (login) excludedOwners.add(login.toLowerCase());
  }
  const exclusions = [...excludedOwners].map((owner) => `-user:${owner}`).join(' ');
  const now = options.now ?? new Date();
  const warnings = [];

  const ghHeaders = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'oss-ready',
  };
  if (options.token) {
    ghHeaders.Authorization = `Bearer ${options.token.trim()}`;
  }

  const userRes = await fetchJson(fetchImpl, `https://api.github.com/users/${encodeURIComponent(username)}`, ghHeaders);
  if (userRes.rateLimited) {
    const err = new Error(
      `GitHub API rate limit reached${userRes.resetAt ? ` (resets ${userRes.resetAt})` : ''}. Add an optional read-only token or run the CLI locally.`,
    );
    err.rateLimited = true;
    err.resetAt = userRes.resetAt;
    throw err;
  }
  if (userRes.status === 404 || !userRes.ok || !userRes.data) {
    throw new Error(`GitHub user "${username}" not found.`);
  }
  const user = userRes.data;

  const since12m = isoDateDaysAgo(now, 365);

  const [reposRes, orgsRes, eventsRes, mergedPrsRes, npm, crates, rubyGems] = await Promise.all([
    fetchJson(
      fetchImpl,
      `https://api.github.com/users/${encodeURIComponent(username)}/repos?per_page=100&sort=pushed`,
      ghHeaders,
    ),
    fetchJson(fetchImpl, `https://api.github.com/users/${encodeURIComponent(username)}/orgs`, ghHeaders),
    fetchJson(
      fetchImpl,
      `https://api.github.com/users/${encodeURIComponent(username)}/events/public?per_page=30`,
      ghHeaders,
    ),
    fetchJson(
      fetchImpl,
      `https://api.github.com/search/issues?q=${encodeURIComponent(
        `author:${username} type:pr is:merged ${exclusions} merged:>=${since12m}`,
      )}&per_page=100`,
      ghHeaders,
    ),
    checkNpm(fetchImpl, username),
    checkCrates(fetchImpl, username),
    checkRubyGems(fetchImpl, username),
  ]);

  if (reposRes.rateLimited || mergedPrsRes.rateLimited) {
    warnings.push('GitHub rate limit hit during secondary checks — results may be incomplete.');
  }

  const allRepos = Array.isArray(reposRes.data) ? reposRes.data : [];
  const ownRepos = allRepos.filter((r) => !r.fork);
  const forks = allRepos.filter((r) => r.fork);
  const totalStars = ownRepos.reduce((sum, r) => sum + (Number(r.stargazers_count) || 0), 0);
  const osiLicensedRepos = ownRepos.filter((r) => r.license?.spdx_id && OSI_LICENSES.has(r.license.spdx_id));

  // Prerequisites
  const accountAgeYears = yearsBetween(user.created_at, now);
  const anniversary = new Date(user.created_at);
  anniversary.setUTCFullYear(anniversary.getUTCFullYear() + THRESHOLDS.accountAgeYears);
  const accountAgePass = now >= anniversary;

  const lastPushDays = ownRepos.reduce((min, r) => {
    const d = daysBetween(r.pushed_at, now);
    return d < min ? d : min;
  }, Infinity);
  const lastEventDays = Array.isArray(eventsRes.data)
    ? eventsRes.data.reduce((min, e) => {
        const d = daysBetween(e.created_at, now);
        return d < min ? d : min;
      }, Infinity)
    : Infinity;
  const latestActivityDays = Math.min(lastPushDays, lastEventDays);
  const recentActivityPass = latestActivityDays <= THRESHOLDS.recentActivityDays;

  // Track 1: Maintainers & library authors
  const pypi = await checkPyPI(fetchImpl, ownRepos);
  const estimatedMonthlyDownloads =
    npm.monthlyDownloads + pypi.monthlyDownloads + (crates.recentDownloads ? Math.round(crates.recentDownloads / 3) : 0);
  const registriesUnavailable =
    npm.status === 'unavailable' && crates.status === 'unavailable' && rubyGems.status === 'unavailable' && pypi.status === 'unavailable';
  const track1Pass = estimatedMonthlyDownloads >= THRESHOLDS.monthlyDownloads;
  const registryNotes = [];
  if (npm.status === 'ok') registryNotes.push(`npm: ${npm.packages} pkg (${npm.monthlyDownloads.toLocaleString()}/mo)`);
  else registryNotes.push('npm: unavailable (check via CLI)');
  if (crates.status === 'ok') registryNotes.push(`crates.io: ${crates.packages} crate(s)`);
  else registryNotes.push('crates.io: unavailable (check via CLI)');
  if (rubyGems.status === 'ok' && rubyGems.exists) registryNotes.push('RubyGems: profile found');
  if (pypi.packages) registryNotes.push(`PyPI: ${pypi.packages} linked package(s) (${pypi.monthlyDownloads.toLocaleString()}/mo)`);
  if (pypi.status !== 'ok') registryNotes.push('PyPI: verify missing packages manually');
  registryNotes.push('GitHub dependents: verify manually');

  // Track 2: Core contributors
  const orgs = Array.isArray(orgsRes.data) ? orgsRes.data.map((o) => o.login) : [];
  const matchedFoundationOrgs = orgs.filter((o) => RECOGNIZED_FOUNDATION_ORGS.has(o.toLowerCase()));
  const matchedCoreRepos = ownRepos
    .filter((r) => RECOGNIZED_CORE_REPOS.has(String(r.full_name || '').toLowerCase()))
    .map((r) => r.full_name);
  const track2Pass = matchedFoundationOrgs.length > 0 || matchedCoreRepos.length > 0;

  // Track 3: Active contributors (100+ merged external PRs in last 12 months)
  const mergedPrCount = mergedPrsRes.ok ? Number(mergedPrsRes.data?.total_count) || 0 : null;
  const mergedItems = mergedPrsRes.ok && Array.isArray(mergedPrsRes.data?.items) ? mergedPrsRes.data.items : [];
  const prRepoCounts = new Map();
  const recentMergedPrs = [];
  let mergedLast90d = 0;

  for (const item of mergedItems) {
    const repoName = String(item.repository_url || '').replace('https://api.github.com/repos/', '');
    if (repoName) prRepoCounts.set(repoName, (prRepoCounts.get(repoName) || 0) + 1);
    const closedAt = item.closed_at || item.pull_request?.merged_at || item.updated_at;
    if (closedAt && daysBetween(closedAt, now) <= 90) {
      mergedLast90d += 1;
    }
    if (recentMergedPrs.length < 5 && item.title && item.html_url) {
      recentMergedPrs.push({
        repo: repoName || 'external repo',
        title: item.title,
        url: item.html_url,
        closedAt: closedAt ? String(closedAt).slice(0, 10) : '',
      });
    }
  }

  const topExternalRepos = [...prRepoCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([repo, count]) => ({ repo, count }));
  const track3Pass = mergedPrCount !== null && mergedPrCount >= THRESHOLDS.mergedExternalPrs;

  // PR pace & projection toward 100 merged external PRs
  const paceRatePerWeek =
    mergedPrCount === null
      ? 0
      : mergedLast90d > 0
        ? (mergedLast90d / 90) * 7
        : (mergedPrCount / 365) * 7;
  let projectedDaysTo100 = null;
  let projectedDate = null;
  if (mergedPrCount !== null && !track3Pass && paceRatePerWeek > 0) {
    const remaining = THRESHOLDS.mergedExternalPrs - mergedPrCount;
    projectedDaysTo100 = Math.ceil((remaining / paceRatePerWeek) * 7);
    projectedDate = new Date(now.getTime() + projectedDaysTo100 * 86_400_000).toISOString().slice(0, 10);
  }
  const pace = {
    mergedLast90d,
    mergedLast12m: mergedPrCount,
    prsPerWeek: Number(paceRatePerWeek.toFixed(1)),
    projectedDaysTo100,
    projectedDate,
  };

  // Track 4: Community builders (20+ unique external contributors with merged PRs on one repo)
  let bestCommunityRepo = null;
  let maxExternalContributors = 0;
  const communityCandidates = [...ownRepos]
    .sort((a, b) => (b.stargazers_count || 0) + (b.forks_count || 0) - ((a.stargazers_count || 0) + (a.forks_count || 0)))
    .slice(0, options.token ? 3 : 1)
    .filter((r) => (r.stargazers_count || 0) > 0 || (r.forks_count || 0) > 0);

  for (const repo of communityCandidates) {
    const res = await fetchJson(
      fetchImpl,
      `https://api.github.com/search/issues?q=${encodeURIComponent(
        `repo:${repo.full_name} type:pr is:merged -author:${username} merged:>=${since12m}`,
      )}&per_page=100`,
      ghHeaders,
    );
    if (res.rateLimited) {
      warnings.push('Rate limit reached while checking external contributors on your repos.');
      break;
    }
    if (!res.ok || !Array.isArray(res.data?.items)) continue;
    const unique = new Set(res.data.items.map((i) => i.user?.login).filter(Boolean));
    if (unique.size > maxExternalContributors) {
      maxExternalContributors = unique.size;
      bestCommunityRepo = repo.full_name;
    }
  }
  const track4Pass = maxExternalContributors >= THRESHOLDS.uniqueExternalContributors;

  // Track 5: Critical infrastructure (OpenSSF criticality score >= 0.4)
  const highestStarRepo = [...ownRepos].sort((a, b) => (b.stargazers_count || 0) - (a.stargazers_count || 0))[0] || null;
  const track5Status = 'manual';

  const tracks = [
    {
      id: 'maintainers',
      title: 'Maintainers & Library Authors',
      target: '500+ dependent repos, 100+ dependent packages, or 200k+ monthly downloads',
      status: track1Pass ? 'pass' : registriesUnavailable ? 'manual' : 'fail',
      value: `${estimatedMonthlyDownloads.toLocaleString()} est. monthly downloads`,
      current: estimatedMonthlyDownloads,
      goal: THRESHOLDS.monthlyDownloads,
      details: registryNotes.join(' · '),
    },
    {
      id: 'core',
      title: 'Core Contributors',
      target: 'Listed committer/maintainer on a recognized foundation or language project',
      status: track2Pass ? 'pass' : 'manual',
      value: track2Pass
        ? matchedCoreRepos.length > 0
          ? `Maintains core repo: ${matchedCoreRepos.join(', ')}`
          : `Public org match: ${matchedFoundationOrgs.join(', ')}`
        : orgs.length > 0
          ? `Orgs: ${orgs.join(', ')} (none in built-in list)`
          : 'No recognized public org membership',
      current: track2Pass ? 1 : 0,
      goal: 1,
      details: 'Non-org committers (e.g., Linux kernel mailing list) should verify manually.',
    },
    {
      id: 'active',
      title: 'Active Contributors',
      target: '100+ merged PRs into repos you do not own (last 12 months)',
      status: mergedPrCount === null ? 'manual' : track3Pass ? 'pass' : 'fail',
      value:
        mergedPrCount === null
          ? 'Could not query merged PRs (rate limited)'
          : `${mergedPrCount} / ${THRESHOLDS.mergedExternalPrs} merged external PRs`,
      current: mergedPrCount ?? 0,
      goal: THRESHOLDS.mergedExternalPrs,
      details:
        topExternalRepos.length > 0
          ? `Top repos: ${topExternalRepos.map((r) => `${r.repo} (${r.count})`).join(', ')}`
          : 'No public merged external PRs found in the last 12 months.',
      topExternalRepos,
    },
    {
      id: 'community',
      title: 'Community Builders',
      target: '20+ unique external contributors with merged PRs on one repo (last 12 months)',
      status: track4Pass ? 'pass' : 'fail',
      value: bestCommunityRepo
        ? `${maxExternalContributors} / ${THRESHOLDS.uniqueExternalContributors} on ${bestCommunityRepo}`
        : `0 / ${THRESHOLDS.uniqueExternalContributors} external contributors`,
      current: maxExternalContributors,
      goal: THRESHOLDS.uniqueExternalContributors,
      details:
        communityCandidates.length > 0
          ? `Checked top ${communityCandidates.length} owned repo(s) by stars + forks.`
          : 'None of your owned non-fork repos have stars or forks yet.',
    },
    {
      id: 'critical',
      title: 'Critical Infrastructure',
      target: 'Any maintained repo has OpenSSF criticality score ≥ 0.4',
      status: track5Status,
      value: highestStarRepo
        ? `Top repo: ${highestStarRepo.full_name} (${highestStarRepo.stargazers_count}★)`
        : 'No owned public repos found',
      current: 0,
      goal: THRESHOLDS.criticalityScore,
      details: 'OpenSSF Criticality Score is not in GitHub REST API — verify externally if you maintain widely used infrastructure.',
    },
  ];

  const passingTracks = tracks.filter((t) => t.status === 'pass');
  const prereqsPass = accountAgePass && recentActivityPass;

  const closestTrack = [...tracks]
    .filter((t) => t.status !== 'manual' && t.goal > 0)
    .map((t) => ({
      id: t.id,
      title: t.title,
      pct: Math.min(100, Math.round((t.current / t.goal) * 100)),
      current: t.current,
      goal: t.goal,
      value: t.value,
    }))
    .sort((a, b) => b.pct - a.pct)[0] || null;

  const hasMatureOsiRepo = osiLicensedRepos.some((r) => daysBetween(r.created_at, now) >= 30);
  const popularRepo = ownRepos.some((r) => (r.stargazers_count || 0) >= 100);
  const ossPerks = [
    {
      name: 'Claude for Open Source',
      benefit: '6 mo top-tier Claude plan',
      status: passingTracks.length > 0 && prereqsPass ? 'likely' : 'check',
      note:
        passingTracks.length > 0 && prereqsPass
          ? `Meets ${passingTracks.length} track(s) + prerequisites`
          : closestTrack
            ? `Closest: ${closestTrack.title} (${closestTrack.pct}%)`
            : 'Meet 1 of 5 tracks',
      url: 'https://claude.com/contact-sales/claude-for-oss',
    },
    {
      name: '1Password for Open Source',
      benefit: 'Free 1Password Teams',
      status: hasMatureOsiRepo && recentActivityPass ? 'likely' : 'check',
      note: hasMatureOsiRepo
        ? 'Active OSI-licensed repo ≥30 days old detected'
        : 'Needs a non-commercial OSI repo ≥30 days old',
      url: 'https://github.com/1Password/1password-teams-open-source',
    },
    {
      name: 'JetBrains IDEs',
      benefit: 'Free non-commercial / OSS IDEs',
      status: 'likely',
      note:
        hasMatureOsiRepo && recentActivityPass
          ? 'Qualifies for non-commercial + OSS Support Program check'
          : 'Free non-commercial licenses available for hobby/OSS work',
      url: 'https://www.jetbrains.com/community/opensource/',
    },
    {
      name: 'GitHub Copilot Pro (OSS)',
      benefit: 'Free Copilot Pro',
      status: popularRepo || estimatedMonthlyDownloads >= 50_000 || track2Pass ? 'likely' : 'check',
      note:
        popularRepo || track2Pass
          ? 'Strong maintainer signal — check GitHub Copilot billing page'
          : 'Auto-granted to maintainers of popular OSS repos',
      url: 'https://github.com/features/copilot',
    },
    {
      name: 'Vercel Open Source',
      benefit: 'Elevated OSS hosting & limits',
      status: hasMatureOsiRepo && totalStars >= 25 ? 'likely' : 'check',
      note:
        hasMatureOsiRepo && totalStars >= 25
          ? 'Good candidate for public non-commercial OSS hosting'
          : 'Case-by-case for public non-commercial projects',
      url: 'https://vercel.com/open-source-program',
    },
    {
      name: 'Netlify Open Source',
      benefit: 'Free upgraded team plan',
      status: hasMatureOsiRepo ? 'likely' : 'check',
      note: hasMatureOsiRepo
        ? 'Has public OSI-licensed repo — eligible to apply'
        : 'Requires a public OSI-licensed non-commercial site',
      url: 'https://www.netlify.com/legal/open-source-policy/',
    },
  ];

  let verdict = 'not_yet';
  let verdictLabel = 'Not Ready Yet';
  let verdictSummary = 'None of the 5 qualifying tracks are met based on public signals yet.';
  if (passingTracks.length > 0 && prereqsPass) {
    verdict = 'likely';
    verdictLabel = 'Likely Eligible';
    verdictSummary = `Meets baseline prerequisites and ${passingTracks.length} qualifying track${passingTracks.length === 1 ? '' : 's'} (${passingTracks.map((t) => t.title).join(', ')}).`;
  } else if (passingTracks.length > 0 && !prereqsPass) {
    verdict = 'close';
    verdictLabel = 'Track Met — Check Prerequisites';
    verdictSummary = 'You appear to hit a qualifying track, but check account age (≥2 yrs) and recent activity (≤90 days).';
  } else if (mergedPrCount !== null && mergedPrCount >= 25) {
    verdict = 'close';
    verdictLabel = 'Getting Close';
    verdictSummary = `You're at ${mergedPrCount}/100 merged external PRs in the last 12 months — keep going!`;
  }

  // Actionable suggestions
  const nextSteps = [];
  if (!user.bio || !user.name) {
    nextSteps.push('Complete your GitHub profile (add a display name, short bio, and pin your best repositories).');
  }
  if (ownRepos.length > 0 && osiLicensedRepos.length < ownRepos.length) {
    nextSteps.push(
      `Add an OSI-approved license (e.g., MIT or Apache-2.0) to owned repos you want recognized (${osiLicensedRepos.length}/${ownRepos.length} currently licensed).`,
    );
  }
  if (!track3Pass && mergedPrCount !== null) {
    const remaining = Math.max(0, THRESHOLDS.mergedExternalPrs - mergedPrCount);
    nextSteps.push(
      `Target the Active Contributors track: ${remaining} more non-trivial merged PR${remaining === 1 ? '' : 's'} across active open-source repos over a 12-month window.`,
    );
  }
  if (!recentActivityPass) {
    nextSteps.push('Push or contribute publicly at least once within the last 90 days to satisfy the activity requirement.');
  }

  return {
    checkedAt: now.toISOString(),
    user: {
      login: user.login,
      name: user.name,
      bio: user.bio,
      avatarUrl: user.avatar_url,
      profileUrl: user.html_url,
      createdAt: user.created_at,
      followers: user.followers,
      publicRepos: user.public_repos,
      ownReposCount: ownRepos.length,
      forksCount: forks.length,
      totalStars,
      osiLicensedRepos: osiLicensedRepos.length,
    },
    prerequisites: [
      {
        id: 'age',
        label: 'GitHub account ≥ 2 years old',
        pass: accountAgePass,
        detail: `${accountAgeYears.toFixed(1)} years (created ${String(user.created_at).slice(0, 10)})`,
      },
      {
        id: 'activity',
        label: 'Public activity in last 90 days',
        pass: recentActivityPass,
        detail: Number.isFinite(latestActivityDays)
          ? `Last public activity ~${Math.floor(latestActivityDays)} day(s) ago`
          : 'No recent public activity found',
      },
      {
        id: 'license',
        label: 'OSI-approved license on owned repos',
        pass: osiLicensedRepos.length > 0,
        detail: `${osiLicensedRepos.length} of ${ownRepos.length} owned non-fork repo(s) have an OSI license`,
      },
    ],
    tracks,
    passingCount: passingTracks.length,
    closestTrack,
    pace,
    recentMergedPrs,
    ossPerks,
    verdict,
    verdictLabel,
    verdictSummary,
    nextSteps,
    warnings,
    registries: { npm, crates, rubyGems, pypi },
  };
}

export function formatMarkdownBadge(report, pageUrl) {
  const login = normalizeUsername(report.user.login);
  if (!login) throw new Error('A GitHub login is required.');
  const url = new URL(pageUrl);
  url.search = '';
  url.hash = '';
  url.searchParams.set('user', login);
  return `[OSS Ready @${login} — ${report.verdictLabel}](<${url.href}>)`;
}

export function formatMarkdownReport(report) {
  const icon = (s) => (s === 'pass' ? '✅' : s === 'manual' ? '🔍' : '❌');
  const lines = [
    `## Claude for Open Source Check: @${report.user.login}`,
    `**Verdict:** ${report.verdictLabel} — ${report.verdictSummary}`,
    '',
    '### Prerequisites',
    ...report.prerequisites.map((p) => `- ${p.pass ? '✅' : '❌'} **${p.label}** — ${p.detail}`),
    '',
    '### Qualifying Tracks (meet at least 1)',
    '| Track | Status | Result |',
    '| :--- | :---: | :--- |',
    ...report.tracks.map((t) => `| ${t.title} | ${icon(t.status)} | ${t.value} |`),
    '',
  ];
  if (report.nextSteps.length > 0) {
    lines.push('### Next Steps', ...report.nextSteps.map((s) => `- ${s}`), '');
  }
  lines.push(
    '---',
    '*Checked with [oss-ready](https://greatjack12.github.io/oss-ready/) (public signals only; Anthropic reviews applications at its discretion).*',
  );
  return lines.join('\n');
}
