# Entry alerts: failure_velocity

The alert fires once per bucket per hour when more than `FAIL_VELOCITY_LIMIT` (default 5) failed
tries land in `FAIL_VELOCITY_WINDOW_S` (default 60 s). While the bucket is over the limit, each try
it processes restarts a wait of `FAIL_WAIT_S` (default 10 s). The alert's address is the latest
caller, not a claim about the source, and its centreId is `ALL`, so it does not name a centre.

## First cause to check: stale or decorated /enter links

An opened link that carries an expired, truncated or decorated code usually makes one failing POST.
A messaging app that appends text, or a link older than two rotation windows (20 minutes), does this.
Some opens make no failing POST: a visitor with progress, and an empty or over-long fragment, post nothing.

The app's access line for `/api/session/enter` carries no client address. It carries the time, outcome,
networkClass and sessionHash. Invalid and wait-refused lines carry no centreId or codeWindow; only
valid, denied and per-code rate-limited lines do. A try made during the wait logs as rate-limited,
not invalid, so invalid counts undercount stale opens once the wait is on. Use these signals in order:

1. Ask each pilot centre, or the centres with valid lines near that time, whether it posted or
   reposted a link in that hour. A yes points to stale links.
2. Count the distinct sessionHash values among the failed tries. Each page open makes its own session
   before the POST, so stale links show many distinct values, about one failure each. A script shows none
   or one repeated value, and so does one person re-opening a stale link with a live cookie. A caller can
   forge this signal, so it supports a reading and does not prove one.
3. List the invalid lines by time and compare their spacing with the centres' posting times. Stale links
   follow a posting. Guessing is steady and does not follow one.
4. If the signals disagree or are unclear, treat it as guessing: keep the wait in place and raise it with secops.

A proxy or platform request log that carries client addresses is not read by this document; if one
exists, secops names it here.

Stale links do not weaken ingress. They slow other entrants, and steady stale opens keep the wait
going because each processed try restarts it. They need no ingress change.
