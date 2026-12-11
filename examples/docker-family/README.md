# Deploying The Burrow with Docker (with a real family)

The stock `docker-compose.yml` runs the demo. To run it for a real family:

1. **Write your roster** to `data/family.local.json` (gitignored). Copy the shape of
   `data/family.json`. Only `name`, `username` and `role` are required; `pin` must be
   4 digits if set. Run `bun run verify-custom` to check it.
2. **Mount it into the container:** `cp examples/docker-family/docker-compose.override.example.yml docker-compose.override.yml`
   and set your timezone. `.dockerignore` keeps the roster out of the image, so
   without this mount the first boot seeds the demo family.
3. **Configure integrations:** `cp .env.example .env` and fill in the sections you use
   (Home Assistant URL and long-lived token, `BURROW_WEATHER_ENTITY`, Google Calendar…).
   For an iCloud (or any non-Google) family calendar, add it to Home Assistant
   (CalDAV integration; iCloud needs an app-specific password) and set
   `BURROW_CAL_FAMILY_HA_ENTITY=calendar.<name>`.
4. **Boot:** `docker compose up -d --build`, then
   `docker compose exec burrow cat /app/var/initial-credentials.txt` for each person's
   first passphrase. Hand them out, then delete that file.
5. **Optional: dinner from a Home Assistant sensor.** See
   `examples/docker-family/home-assistant-dinner-sensor.yaml`.

Changing the roster later: `docker compose stop burrow && docker compose run --rm burrow bun run reset-family --yes && docker compose up -d`.
`reset-family` archives the existing database and refuses while the server is running.

Backups: everything durable lives in the `burrow-data` volume (`/app/var`). Run
`docker compose exec burrow bun run export` regularly and copy `export/` off the host.

Note: `bun test` assumes the demo family. Move `data/family.local.json` aside while
running the test suite.
