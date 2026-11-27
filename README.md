# Smart Study

This is a separate project copy of Smart Study. It preserves the existing
Egyptian curriculum, bilingual study tools, AI tutor and study studio,
assessments, search, authentication, and server/API integrations.

## Run locally

Requirements: Node.js 22.12 or newer and npm.

1. Configure private runtime settings in the local `.env` file. It is ignored
   by Git; do not overwrite it with `.env.example`. Add any required AI
   provider keys if you want to use those integrations.
2. Install dependencies and start the app:

   ```powershell
   npm ci
   npm run dev
   ```

3. Open `http://localhost:3010` (the default avoids conflicting with the
   original project, which may still be using port 3000).

The existing Firebase app configuration is retained for the same sign-in
integration. The app runs its idempotent schema/seed setup against the
configured PostgreSQL database when the API is first used. Email-based password
reset additionally requires SMTP settings.

## Other commands

- `npm run build` — create a production frontend build.
- `npm run lint` — run the TypeScript check.
- `npm run test:teamily` — test the Teamily API client.
- `npm run test:local-auth` — test local authentication.
- `npm run test:password-reset` — test password reset email behavior.
- `npm run curriculum:sync -- 2026-2027` — refresh the Ministry catalog.

Curriculum catalog details and private textbook handling are documented in
[curriculum/README.md](./curriculum/README.md).
