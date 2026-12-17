# Entry alerts: failure_velocity

The alert fires once per bucket per hour when more than `FAIL_VELOCITY_LIMIT` (default 5) failed
tries land in `FAIL_VELOCITY_WINDOW_S` (default 60 s). While the bucket is over the limit, each try
it processes restarts a wait of `FAIL_WAIT_S` (default 10 s). The alert's address is the latest
caller, not a claim about the source.

## First cause to check: stale or decorated /enter links

Each opened link that carries an expired, truncated or decorated code makes one failing POST.
A messaging app that appends text, or a link older than two rotation windows (20 minutes), does this.

The app's access line for `/api/session/enter` carries no client address. It carries the time,
centreId, codeWindow, outcome, networkClass and sessionHash. Use these signals, in this order:

1. Ask the centre whether it posted or reposted a link in that hour. A yes points to stale links.
2. Count the distinct sessionHash values among the failed tries. Each page open makes its own session
   before the POST, so stale links show many distinct values, about one failure each. A script shows none
   or one repeated value. A caller can forge this signal, so it supports a reading and does not prove one.
3. Count outcome `invalid` per centreId and codeWindow, and look at the spacing. Stale links follow the
   centre's posting time. Guessing is steady and does not follow it.
4. If the signals disagree or are unclear, treat it as guessing: keep the wait in place and raise it with secops.

The address on the alert is only the latest caller. A proxy or platform request log that carries
client addresses is not read by this document; if one exists, secops names it here.

Stale links do not weaken ingress. They slow other entrants, and steady stale opens keep the wait
going because each processed try restarts it. They need no ingress change.
