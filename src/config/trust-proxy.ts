import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';

/**
 * Makes req.ip the client instead of the last reverse proxy. The rate limiter counts per
 * req.ip, so without this everyone behind the proxy shares one quota.
 *
 * Each proxy adds the address it saw at the END of X-Forwarded-For, and a client can write
 * whatever it likes at the start. So TRUST_PROXY_HOPS has to be exactly the number of proxies in
 * front: too low and clients share a quota, too high and a client can invent an IP per request.
 *
 * Returns the line to log at startup, which is how an operator can see what is in effect.
 */
export function trustProxies(app: NestExpressApplication): string {
  const hops = app.get(ConfigService).getOrThrow<number>('trustProxyHops');
  app.set('trust proxy', hops);
  return hops > 0
    ? `Client IP: from X-Forwarded-For, TRUST_PROXY_HOPS=${hops}`
    : 'Client IP: the connecting address, TRUST_PROXY_HOPS=0 (behind a proxy, all clients would share one rate limit)';
}
