# CLAUDE.md

## Checks before a push

- In Claude web sessions, `.claude/hooks/session-start.sh` installs the dependencies.
- Run `.claude/hooks/check.sh` before every push and pull request.
- In every Claude session, on the web or on your own computer, `.claude/hooks/require-checks.sh` blocks pushes and pull requests until it passes on the exact code being pushed.
- Never bypass, skip or weaken checks to get past this gate.
- If a check cannot run, tell the user.

## Governing principle

Set by the owner in the handbook (GitHub: `ServesYouRice/handbook`). Read its `README.md`, `standards.md` and `projects/nextra.md` before hosting, packaging or architecture work.

- Nextra is a finished product, built with best practices and the right technology, not a demo. Do not choose the cheap option now and defer the proper one "until needed".
- Do not overkill either. It is one process with no database, sized for a handful of viewers, and it stays that way unless the owner changes the scope.
- Free tiers first. A paid service is taken only once a limit is actually hit.
- Verification is local: `.claude/hooks/check.sh` (`npm run release:prep` and the browser tests). Run it before the push. Hosted workflows are allowed for two things only: the Windows and macOS packages, which the dev PC cannot run (`ci.yml`, `release.yml`), and the release build of the server image (`release-build.yml`), which repeats the whole check on each merge to `main` that can change the image and then uploads it. Add no other workflow without asking.

## Work that is left

End every pull request description with a `## Backlog` section: what this change finished, what it leaves open
and why, and questions for the maintainer. Without a pull request, put it in your last message.
Do not describe an unfixed security problem there: tell the maintainer directly.
