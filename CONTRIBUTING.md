# Contributing

## Workflow (GitHub Flow)

1. Branch from `main`: `feat/<thing>`, `fix/<thing>`, `chore/<thing>`, `docs/<thing>`.
2. Commit using [Conventional Commits](https://www.conventionalcommits.org/): `feat(order): add NFC toggle`.
3. Open a PR; describe **what**, **why**, **how to test**. Squash-merge, then delete the branch.
4. CI must pass (script syntax, link check).

## Local development

```bash
python3 -m http.server 8000      # then open http://localhost:8000/
```
No build step. Keep pages at the repo root (their URLs are public); put everything else under `assets/`, `backend/`, `docs/`.

## Rules of thumb

- Never trust browser data on the server side (`backend/google-apps-script.js`). New fields must be whitelisted in `sanitizePayload_`.
- Don't use `innerHTML` with user text; use `textContent` or escape.
- No secrets in the repo. Use Script properties.
- New images go in `assets/img/<group>/` with kebab-case names. Experiments go in `archive/`, not the root.
