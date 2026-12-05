# Rate limiting

What the app limits itself, what it leaves to the platform, and how to set
both. The short version: sign-in limits are shared across instances and can be
relied on; the other in-app limits are per process and only a second line of
defence, so the public endpoints need a limit at the edge as well.

## What the app enforces

| Endpoints | Limit | Counted per | Where the count lives | Settings |
| --- | --- | --- | --- | --- |
| `/api/auth/*` (sign-in, session, sign-out) | 100 requests per 60 s by default | Client address and path | The session store: Redis in production, so every instance shares one count. In memory elsewhere. | `AUTH_RATE_LIMIT_MAX`, `AUTH_RATE_LIMIT_WINDOW_SECONDS` |
| `/api/telemetry/logs`, `/api/telemetry/otel/v1/*`, `/api/telemetry/sentry-tunnel` | 600 requests per minute by default, counted separately for each endpoint | Client address | Memory of one server process | `TELEMETRY_RATE_LIMIT_PER_MINUTE` |
| `/api/webhooks/resend` | 120 requests per minute, checked before the signature | Client address | Memory of one server process | none |

Everything else (server functions, uploads, render submissions, downloads)
has no request-rate limit in the app. Those endpoints require a signed-in
user, check permissions themselves, and bound the size of what they accept.

### Per-process limits are weak on serverless

The telemetry and webhook limiters keep their counts in the memory of one
process. On Vercel each function instance counts on its own and a new instance
starts from zero, so the real ceiling is the configured limit times the number
of instances. They shed an accidental flood from one page; they do not stop a
deliberate one. Treat them as defence in depth.

The telemetry endpoints have a second, stronger gate. In production the OTLP
and Sentry forwards require a signed-in caller unless `TELEMETRY_REQUIRE_AUTH`
is turned off; elsewhere the default is off. The logs endpoint always requires
a session.

### The client address must be read correctly

Limits are counted per client address, taken from `X-Forwarded-For`. A client
can put anything it likes at the left of that header, so the app reads it from
the right, skipping the proxies you tell it about:

- `TRUSTED_PROXY_DEPTH` is the number of proxies in front of the app (1 for a
  single platform proxy such as Vercel, which is the default). It is used by
  the telemetry and webhook limiters.
- `AUTH_TRUSTED_PROXIES` lists proxy addresses or ranges for Better Auth. It is
  only needed when `X-Forwarded-For` arrives with more than one address.
  Leave it unset on Vercel.

If the depth is too low, every request appears to come from the proxy and all
users share one bucket. If it is too high, a client can choose its own bucket
by forging the header and the limit does nothing.

## What to configure at the edge

Durable limits that hold across instances belong in front of the app, in the
platform firewall or a WAF. On Vercel these are Firewall rate-limit rules.
Suggested starting points, per client address:

| Path | Why | Starting limit |
| --- | --- | --- |
| `/api/auth/sign-in/*` | Password guessing | 10 per minute |
| `/api/telemetry/*` | Unauthenticated callers reach the limiter before the session check | 300 per minute |
| `/api/webhooks/resend` | Public, signature checked after the in-app limiter | 120 per minute |
| `/api/upload`, `/_serverFn/*` | Signed-in only, but each call can start paid model work or storage writes | 120 per minute |

Tune them from real traffic: the editor autosaves and polls running renders,
so a busy signed-in user makes several requests a second for short periods.

## When a limit is hit

The app answers `429 Too Many Requests` with a `Retry-After` header. The
browser telemetry clients drop the batch and carry on; sign-in shows an error
and the user can try again after the window.

## Changing this

- A new public endpoint (one that does not require a session) needs an in-app
  limiter from `src/platform/http/rate-limiter.ts` and an edge rule.
- Do not use the client address for anything but rate limiting and
  diagnostics. It is never an authorization input.
