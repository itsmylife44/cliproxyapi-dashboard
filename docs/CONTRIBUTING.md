# Contributing Guide

## Prerequisites

- **Node.js** 24+
- **Docker Desktop** (for local development with Postgres + CLIProxyAPI)
- **Git**

## Development Setup

```bash
# Clone the repository
git clone https://github.com/itsmylife44/cliproxyapi-dashboard.git
cd cliproxyapi-dashboard/dashboard

# Start dev environment (Docker containers + Next.js dev server)
# PowerShell:
.\dev-local.ps1

# Bash:
./dev-local.sh
```

This starts:
- **PostgreSQL** on `localhost:5433`
- **CLIProxyAPI** on `localhost:28317`
- **Dashboard** on `localhost:3000`

To stop: `.\dev-local.ps1 -Down` / To reset: `.\dev-local.ps1 -Reset`

<!-- AUTO-GENERATED:SCRIPTS:START -->
## Available Scripts

| Command | Description |
|---------|-------------|
| `npm run dev` | Start Next.js development server with hot reload |
| `npm run build` | Production build with type checking |
| `npm start` | Start production server |
| `npm run lint` | Run ESLint |
| `npm test` | Run test suite (vitest) |
| `npm run test:watch` | Run tests in watch mode |
| `npm run migrate:provider-ownership` | Run provider ownership migration script |
<!-- AUTO-GENERATED:SCRIPTS:END -->

## Code Style

- **TypeScript** with strict mode
- **Tailwind CSS 4** for styling
- **ESLint** for linting (`npm run lint`)
- **Conventional Commits** for commit messages (`feat:`, `fix:`, `refactor:`, `chore:`)
- **Immutable patterns** — create new objects, never mutate
- **File size limit** — keep files under 800 lines, prefer 200-400
- **API responses** — use `Errors.*` and `apiSuccess()` from `lib/errors.ts`
- **Fetch URLs** — use `API_ENDPOINTS.*` from `lib/api-endpoints.ts`, no hardcoded strings
- **Validation** — Zod 3.25 schemas in `lib/validation/schemas.ts`
- **Translations** — Use `useTranslations()` / `getTranslations()` from `next-intl` for all user-facing strings

## Internationalization (i18n)

The dashboard supports multi-language UI using `next-intl`. All user-facing strings should be translatable.

### When adding features

1. **Extract all user-facing strings** into translation namespaces:
   - Navigation labels → `nav.*` namespace
   - Form labels/buttons → feature namespace (e.g., `apiKeys.*`, `providers.*`)
   - Common buttons → `common.*` namespace (`save`, `cancel`, `confirm`, etc.)
   - Error/success messages → `errors.*` or feature namespace

2. **Use the right hook** based on component type:
   - **Client components**: `import { useTranslations } from 'next-intl'` → `const t = useTranslations('namespace')`
   - **Server components**: `import { getTranslations } from 'next-intl/server'` → `const t = await getTranslations('namespace')`

3. **Replace hardcoded strings**:
   ```tsx
   // ❌ Before
   <button>Cancel</button>
   
   // ✅ After
   import { useTranslations } from 'next-intl';
   const t = useTranslations('common');
   <button>{t('cancel')}</button>
   ```

4. **Update translation files**:
   - Add new keys to `messages/en.json` (source of truth)
   - Add the same keys to every other catalog: `messages/de.json`, `messages/es.json` and `messages/zh-CN.json`. The locale integrity test fails when a catalog is missing a key.
   - Use ICU format for interpolated values: `t('message', { count: 5 })`

5. **Test in multiple languages**:
   - Log in to the dashboard
   - Open User Panel → select German
   - Verify your new strings display correctly

### Translation namespaces

| Namespace | Scope |
|-----------|-------|
| `common` | Reusable buttons, labels (`save`, `cancel`, `confirm`) |
| `nav` | Navigation menu, sidebar |
| `header` | Top header status/system info |
| `login` | Login page |
| `setup` | Setup/onboarding |
| `errors` | Error pages (404, 500, etc.) |
| `dashboard` | Quick start / main dashboard |
| `apiKeys` | API keys management |
| `providers` | Provider configuration |
| `settings` | Settings pages (security, updates, sync) |
| `quota` | Quota/rate limits |
| `usage` | Usage analytics |
| Feature-specific | `monitoring`, `containers`, `config`, `users`, `logs`, etc. |

See `messages/en.json` for the complete structure.

## Testing

```bash
npm test              # Run all tests
npm run test:watch    # Watch mode
```

- Tests use **Vitest**
- Test files: `*.test.ts` / `*.test.tsx`

## Pull Requests

### Scope

- **One change per PR.** A feature, a fix or a refactor, not a mix. If the description needs "also", it is probably two PRs.
- **Keep it reviewable.** Large PRs get split before they get reviewed. Moving code and changing behaviour belong in separate commits, so the move can be checked as a move.
- **Stacked PRs** are fine. Say which PR yours depends on. Merges are squashed, so a stacked PR needs a rebase once its base lands.
- **Review rounds fix what the review raised.** New features wait for the next PR.

### Description

- **The description says what the diff does.** List every user-visible change, and update the text whenever you push.
- **Report the checks you ran, with their real results.** "typecheck clean, eslint clean, vitest 983/983" is useful; a number copied from an earlier push is not.
- **Say what you did not verify.** "Not tested against a live CLIProxyAPI" saves a review round.
- You are responsible for everything in the PR, including what a tool or assistant wrote for you.

### Changes that need extra care

- **Database columns** need both a Prisma migration under `dashboard/prisma/migrations/` and the matching `ADD COLUMN IF NOT EXISTS` guard in `dashboard/entrypoint.sh`. Installs use one or the other.
- **Renamed or reshaped stored data** (settings JSON, rule fields) needs a migration that carries existing values over. Check it against a database that holds the old shape.
- **Requests to a URL a user supplied** go through `checkOutboundUrl` / `validateProviderEndpointUrls` in `lib/security/outbound-url.ts`, checked against the provider owner's role, with `redirect: "error"`, a timeout and a size limit.
- **Custom provider writes to CLIProxyAPI** go through `pushStoredProviders` in `lib/providers/resync.ts`. Do not write the `openai-compatibility` list directly.
- **Background jobs** need a bound on how long they run and on how much one user can add to them.
- **Behaviour changes for existing installs** get a line in the PR description so they reach the release notes.

### Tests

- A fix comes with a test that fails without it.
- Test the code you changed, not a mock of it. A test that mocks the function under test proves nothing about it.

### Merging

- CI must be green. First-time contributors need a maintainer to approve the first CI run; after that it runs on every push.
- Leave "Allow edits from maintainers" on. Small follow-up fixes may be pushed to your branch instead of going another review round.

### Checklist

- [ ] `npm run typecheck` passes with no errors
- [ ] `npm run lint` passes
- [ ] `npm test` passes
- [ ] Conventional commit messages used
- [ ] One change, and the description matches the diff
- [ ] New strings added to all four message catalogs
- [ ] Schema changes have a migration and an `entrypoint.sh` guard
- [ ] No hardcoded API URLs (use `API_ENDPOINTS.*`)
- [ ] No hardcoded secrets
- [ ] New components under 400 lines
