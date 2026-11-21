# End-to-end API test

Exercises the running backend the way the apps use it: sign-up and sign-in,
devices, roles, course types and curriculum, purchases (test payments and
Razorpay signatures), live classes and LiveKit room rights, video playback
limits, and platform protections (CORS, headers, rate limits).

It runs against a **disposable database** and refuses any database whose name
does not contain `e2e` or `test`. The test backend has email, live-class
recording and real payments switched off, so a run never messages real people
or spends money.

```bash
# 1. A fresh database with the demo accounts
createdb civil_services_e2e
export E2E_DATABASE_URL="postgresql://<user>@localhost:5432/civil_services_e2e?schema=public"
DATABASE_URL="$E2E_DATABASE_URL" DIRECT_URL="$E2E_DATABASE_URL" npx prisma migrate deploy
DATABASE_URL="$E2E_DATABASE_URL" DIRECT_URL="$E2E_DATABASE_URL" npm run prisma:seed

# 2. Build, and start the test backend on port 4100 (separate terminal)
npm run build
./test/e2e/start-backend.sh

# 3. Run the tests
DATABASE_URL="$E2E_DATABASE_URL" npm run test:e2e
```

Each run creates its own users and courses with a unique suffix, so it can be
repeated against the same database. Exit code is non-zero when any check fails.
