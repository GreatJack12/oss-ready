# oss-ready

**Check any GitHub profile against all 5 [Claude for Open Source](https://claude.com/contact-sales/claude-for-oss) eligibility tracks** — zero dependencies, 100% client-side web app + CLI.

**Live Web App:** https://greatjack12.github.io/oss-ready/

## What it checks

**Prerequisites**
- GitHub account age (≥ 2 years)
- Recent public activity (last 90 days)
- OSI-approved licenses across your owned non-fork repos

**Qualifying tracks (meet at least 1)**
1. **Maintainers & Library Authors** — npm monthly downloads + crates.io recent downloads + RubyGems check + PyPI monthly downloads. The web app and CLI check up to five distinct `https://pypi.org/project/NAME/` homepage links on non-fork repositories via PyPI Stats. Verify ownership, unlinked packages, blocked or rate-limited results and GitHub dependents manually.
2. **Core Contributors** — public org memberships matching recognized foundations/language projects *(e.g. `python`, `rust-lang`, `nodejs`, `apache`, `cncf`, `kubernetes`, `django`, `rails`)*
3. **Active Contributors** — `100+` merged PRs in repos you don't own (last 12 months)
4. **Community Builders** — `20+` unique external contributors with merged PRs on one owned repo (last 12 months)
5. **Critical Infrastructure** — surfaces top owned repo and notes OpenSSF Criticality Score (`≥ 0.4`) for manual check

## Features

- **1-click example profiles** (`@sindresorhus`, `@torvalds`, `@GreatJack12`) so anyone can try it instantly
- **PR Velocity & Projection** — calculates merged PRs/week, projected date to hit 100 PRs, and shows your **closest track**
- **Recent Merged PR Wins** — clickable list of your latest merged external PRs
- **6 Free OSS Perks Check** — checks public signals for **Claude for Open Source**, **1Password**, **JetBrains**, **GitHub Copilot Pro**, **Vercel**, and **Netlify**
- **100% local / client-side** — no backend, no analytics, optional GitHub PAT stays in memory only
- **Shareable URL** (`?user=<username>`), **1-click Copy Markdown**, and **1-click PNG Share Card (1200×630)** with progress bars & pace
- **Zero-dependency CLI** that automatically picks up `GH_TOKEN`, `GITHUB_TOKEN`, or `gh auth token`

## CLI Usage

```bash
# Run without installing
npx github:GreatJack12/oss-ready <github-username>

# Output shareable Markdown or JSON
node bin/oss-ready.mjs <github-username> --markdown
node bin/oss-ready.mjs <github-username> --json

# Require at least 10 merged external PRs in the last 12 months
node bin/oss-ready.mjs <github-username> --fail-under 10

# Skip organizations you maintain in the Active Contributors count
node bin/oss-ready.mjs <github-username> --exclude-org my-org,another-org --exclude-org third-org
```

`--fail-under <n>` accepts a non-negative integer. The CLI prints the report as usual
and exits with status 1 if the count is below the threshold or unavailable.
Meeting or exceeding the threshold returns 0, regardless of the overall verdict.

Owner names are case-insensitive. Repeat `--exclude-org` or separate names with commas.
The checker API accepts an array, for example `checkEligibility('octocat', { excludeOwners: ['my-org'] })`.

## Development

```bash
npm test
```

## Disclaimer

Checks public signals only. Anthropic evaluates Claude for Open Source applications manually at its discretion. This project is not affiliated with Anthropic.

## License

[MIT](./LICENSE)
