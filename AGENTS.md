# Repository workflow

- Repository: https://github.com/likedrift/SITranslate (origin).
- The user authorizes committing and pushing each completed update. Run checks appropriate to the change, commit the intended source and documentation, then push to origin. Report the commit and any actual push blocker.
- Preserve unrelated work and remote history. Do not force push.
- Never commit API keys, credentials, browser profiles, dependencies, generated builds, or local test artifacts. Keep these covered by .gitignore.
- Keep translation requests user-triggered. Selection alone must not send text to a model.
- For ZUTOMAYO or ACAね subtitles, consult `docs/zutomayo-subtitles.md` before translation and check song titles, nicknames and spoken abbreviations against it before export.
- Keep the page script lightweight and preserve page behavior and explicit user settings.
- Automated audio verification must be inaudible. Keep the isolated test browser muted; never remove its mute flag, play audible tones, or change the user's system volume or everyday browser audio. If real nonzero capture cannot be verified silently, use offline signal tests and report that limitation instead of enabling sound.
- Follow Semantic Versioning 2.0.0 (`MAJOR.MINOR.PATCH`, numeric `X.Y.Z` for Chrome MV3): bump `MINOR` for backwards-compatible new features, `PATCH` for bug/security/UI fixes, and `MAJOR` for breaking changes or 1.0.0 release (skip version bump for docs/tests/CI-only changes). Keep `package.json`, `public/manifest.json`, `options.html` fallback version, and `CHANGELOG.md` updated in sync on every version bump.
- Communicate with the user in concise Chinese.
