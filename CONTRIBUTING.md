# Contributing

Thanks for helping. This project runs on a home server, so changes that touch
security, credentials or the Homebridge connection get extra care.

## Setup

```bash
git clone https://github.com/kalt2212/mcpeventshkhb.git && cd mcpeventshkhb
npm ci
npm test
npm run typecheck
```

Node.js 22 or newer is required.

## How we work

- Test first (TDD, red-green-refactor). Write a failing test, see it fail for
  the right reason, make it pass with the smallest change, then clean up while
  the tests stay green.
- Keep diffs small and focused. One logical change per pull request. Do not mix
  refactors, formatting and features in the same diff.
- Do not add a dependency unless the change truly needs it. Explain why in the PR.
- Match the existing style and file layout. Read a file in full before editing it.
- Never commit credentials, tokens, `.env` files or real Homebridge addresses.
- Every change that alters what an agent can do (control, security role,
  callbacks, plain HTTP) needs a test that proves the refusal path too.

## Before you open a pull request

1. `npm run typecheck` passes.
2. `npm test` passes.
3. `npm run test:integration` passes if you touched the server, the wake-up
   paths or the packaging.
4. The PR template is filled in, including how you tested it.
5. Documentation is updated if behaviour or a command changed (README and, when
   relevant, README.es.md).

## Commit messages

Short imperative subject, for example `fix: refuse plain HTTP to a remote shared
server`. Describe the why in the body when it is not obvious.

## Reporting bugs and asking for features

Use the issue templates in `.github/ISSUE_TEMPLATE/`. For security problems, do
not open a public issue; contact the maintainer privately first.

## Maintenance and response commitment

This is a small, one-maintainer project. The commitments below are targets, not
guarantees, and they are written down so you know what to expect:

- First response to a new issue or pull request: within 7 days.
- Security reports: acknowledged within 72 hours.
- Pull requests that pass CI and follow this guide get a review decision
  (accept, request changes, or decline with a reason) within 14 days.
- Breaking changes are announced in `CHANGELOG.md` before a release and, where
  possible, in an issue beforehand.
- If the maintainer is unavailable for more than 30 days, open issues will say
  so in the repository.

## License

By contributing you agree that your contribution is licensed under the MIT
License in `LICENSE`.
