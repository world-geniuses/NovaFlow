# Use consistent SQLite backups with restore verification

Gateway and Control Plane both own authoritative SQLite state, so both databases are backed up daily using Node's SQLite backup API. Local backups use a consistent copy, retain seven generations, run `integrity_check`, and are exercised by a weekly restore check against core tables. The deploy script also creates a pre-upgrade backup. Object-storage upload is deliberately deferred to a later phase, but the backup layout leaves room for it.

## Considered Options

- **Raw file copying while services run**: rejected because it does not guarantee SQLite consistency.
- **Linux-only cron or systemd timers**: rejected because production must remain portable across macOS, Linux, and Windows.
- **No automated restore test**: rejected because unverified backups cannot be trusted for recovery.
