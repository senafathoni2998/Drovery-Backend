/**
 * Reads a per-concern Redis endpoint from `<PREFIX>_HOST/_PORT/_PASSWORD/_DB/_TLS`.
 * Returns undefined for any field not set so buildRedisOptions() falls back to the
 * shared REDIS_* values — i.e. setting only REDIS_PUBSUB_HOST moves the host and
 * inherits the shared auth/TLS. Returns {} when nothing is set (all fall back).
 */
function redisRoleEnv(prefix: string) {
  const host = process.env[`${prefix}_HOST`];
  const portRaw = process.env[`${prefix}_PORT`];
  return {
    host: host || undefined,
    port: portRaw ? parseInt(portRaw, 10) : undefined,
    password: process.env[`${prefix}_PASSWORD`] || undefined,
    db: process.env[`${prefix}_DB`]
      ? parseInt(process.env[`${prefix}_DB`] as string, 10)
      : undefined,
    tls: process.env[`${prefix}_TLS`]
      ? process.env[`${prefix}_TLS`] === 'true'
      : undefined,
  };
}

export default () => ({
  port: parseInt(process.env.PORT ?? '3000', 10),
  apiPrefix: process.env.API_PREFIX ?? 'api/v1',

  // Comma-separated allowlist for browser CORS (e.g. https://app.drovery.com).
  // Unset → wildcard (fine for the native app; lock down before a web client).
  corsOrigins: process.env.CORS_ORIGINS,

  // How many reverse proxies stand between the internet and this process (see
  // trust-proxy.ts). Default 0: trusting a header no proxy sets would let any client pick
  // its own IP. Deployments that have a proxy declare it: docker-compose.prod.yml, k8s/base.
  trustProxyHops: parseInt(process.env.TRUST_PROXY_HOPS || '0', 10),

  database: {
    url: process.env.DATABASE_URL,
    // Max connections PER instance in the pg pool. With N API/worker instances,
    // keep N × poolMax under Postgres `max_connections` — or front Postgres with
    // PgBouncer (see docker-compose) so it multiplexes thousands of clients onto
    // a small server-side pool. This is the classic autoscaling failure mode.
    poolMax: parseInt(process.env.DATABASE_POOL_MAX ?? '10', 10),
  },

  jwt: {
    secret: process.env.JWT_SECRET ?? 'change-me',
    expiresIn: process.env.JWT_EXPIRES_IN ?? '15m',
    refreshSecret: process.env.JWT_REFRESH_SECRET ?? 'change-me-refresh',
    refreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN ?? '7d',
  },

  redis: {
    host: process.env.REDIS_HOST ?? 'localhost',
    port: parseInt(process.env.REDIS_PORT ?? '6379', 10),
    // Managed Redis (ElastiCache/Upstash/etc.) typically needs auth + TLS.
    password: process.env.REDIS_PASSWORD || undefined,
    db: parseInt(process.env.REDIS_DB ?? '0', 10),
    tls: process.env.REDIS_TLS === 'true',

    // PUB/SUB DELIVERY MODE for the tracking + support-chat fan-out. 'standard'
    // (default) = PUBLISH/SUBSCRIBE (today's broadcast, byte-identical). 'sharded'
    // = SPUBLISH/SSUBSCRIBE (Redis 7.0+) which routes by hash slot so the telemetry
    // firehose scales across a Redis Cluster instead of hitting every node (§4).
    // MUST be set identically on the worker (publisher) and api/realtime (subscriber)
    // tiers — sharded and classic pub/sub do not interoperate.
    pubsubMode: process.env.REDIS_PUBSUB_MODE ?? 'standard',

    // PER-CONCERN endpoint overrides (1M+ topology). Each is OPTIONAL and falls
    // back to the shared REDIS_* above per-field in buildRedisOptions(role). Unset
    // → one Redis for everything (today). Set to peel a concern onto its own
    // instance / Redis Cluster: the throttler (highest RPS) and pub/sub (telemetry
    // fan-out — does NOT shard in Cluster, needs its own instance(s) or a broker)
    // are the first two to split.
    queue: redisRoleEnv('REDIS_QUEUE'),
    cache: redisRoleEnv('REDIS_CACHE'),
    pubsub: redisRoleEnv('REDIS_PUBSUB'),
    throttle: redisRoleEnv('REDIS_THROTTLE'),
  },

  stripe: {
    secretKey: process.env.STRIPE_SECRET_KEY,
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
    publishableKey: process.env.STRIPE_PUBLISHABLE_KEY,
  },

  geocoding: {
    provider: process.env.GEOCODING_PROVIDER ?? 'nominatim',
    googleMapsApiKey: process.env.GOOGLE_MAPS_API_KEY,
  },

  // Weather for drone serviceability — unset key → deterministic mock provider.
  weather: {
    apiKey: process.env.OPENWEATHER_API_KEY,
  },

  expo: {
    accessToken: process.env.EXPO_ACCESS_TOKEN,
  },

  notifications: {
    // Quiet-hours are wall-clock, so they must be evaluated in a real timezone,
    // not the (UTC) container's local time. Every service area today is WIB
    // (UTC+7); per-user timezones are a future enhancement.
    timezone: process.env.NOTIFICATIONS_TZ ?? 'Asia/Jakarta',
  },

  // Prometheus metrics. enabled defaults on (set METRICS_ENABLED=false to kill
  // the endpoint). port = the worker's standalone metrics HTTP server.
  metrics: {
    enabled: process.env.METRICS_ENABLED !== 'false',
    port: parseInt(process.env.METRICS_PORT ?? '9091', 10),
  },

  // Error tracking — unset SENTRY_DSN → reporting is a no-op (dev/local).
  sentry: {
    dsn: process.env.SENTRY_DSN,
    release: process.env.SENTRY_RELEASE,
    tracesSampleRate: parseFloat(process.env.SENTRY_TRACES_SAMPLE_RATE ?? '0'),
  },

  mail: {
    // When unset, MailService logs emails instead of sending (dev mode).
    provider: process.env.MAIL_PROVIDER,
    from: process.env.MAIL_FROM ?? 'no-reply@drovery.com',
  },

  storage: {
    // When unset, StorageService persists photos inline (data URLs) + placeholders.
    provider: process.env.STORAGE_PROVIDER,
    placeholderBase:
      process.env.POD_PLACEHOLDER_BASE ?? 'https://picsum.photos/seed',
  },

  mqtt: {
    // Unset → MqttService is inert (MOCK mode); the HTTP /ingest endpoints stay the
    // active drone↔backend transport. Set to a broker URL (mqtt:// or mqtts://) to enable
    // the optional push transport ALONGSIDE HTTP (HTTP remains the fallback).
    url: process.env.MQTT_URL,
    username: process.env.MQTT_USERNAME,
    password: process.env.MQTT_PASSWORD,
    // MQTT5 SHARED SUBSCRIPTIONS ($share/<group>/…) so EXACTLY ONE api replica processes
    // each ingest frame (no N× duplicate processing across the API tier). Disable
    // (MQTT_SHARED=false) only for a v3.1.1-only broker — then run a single ingest owner.
    shared: process.env.MQTT_SHARED !== 'false',
    shareGroup: process.env.MQTT_SHARE_GROUP ?? 'drovery-ingest',
    // Cap the outbound publish queue while the broker is unreachable so a long outage
    // can't OOM (telemetry/command pushes are best-effort; the next frame supersedes).
    offlineQueueMax: Number(process.env.MQTT_OFFLINE_QUEUE_MAX) || 1000,
    reconnectMs: Number(process.env.MQTT_RECONNECT_MS) || 5000,
  },
});
