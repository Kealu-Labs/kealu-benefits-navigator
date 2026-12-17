# Entry alerts: failure_velocity

The alert fires once per bucket per hour when more than `FAIL_VELOCITY_LIMIT` (default 5) failed
tries land in `FAIL_VELOCITY_WINDOW_S` (default 60 s). Every try in the bucket then waits
`FAIL_WAIT_S` (default 10 s). The alert's address is the latest caller, not a claim about the source.

## First cause to check: stale or decorated /enter links

Each opened link that carries an expired, truncated or decorated code makes one failing POST.
A messaging app that appends text, or a link older than two rotation windows (20 minutes), does this.

1. Read the access log lines for `/api/session/enter` in the hour of the alert (the code is never logged).
2. Stale or decorated links: failures come from many addresses, about one each, and cluster after a centre
   hands out or reposts a link. Ask the centre whether it posted a link in that hour.
3. Guessing: many failures from one address or a few, in quick succession, with no centre activity.
   Treat that as an attack: keep the wait in place and raise it with secops.
4. The access log cannot tell the two apart for a single address, because the code is not logged. If the
   pattern is unclear, treat it as guessing.

Stale links only slow other entrants for `FAIL_WAIT_S` seconds. They need no ingress change.
