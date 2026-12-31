import { Controller, Get } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import request from 'supertest';

import { LoadTestThrottlerGuard } from '../common/guards/loadtest-throttle.guard';
import configuration from './configuration';
import { trustProxies } from './trust-proxy';

/**
 * Whose quota a request counts against, from the environment variable to the 429: the real
 * configuration, guard and HTTP server, with a limit of 2 instead of 10/100.
 * X-Forwarded-For is written the way the last proxy would hand it over.
 */
@Controller()
class PingController {
  @Get('ping')
  ping() {
    return 'ok';
  }
}

describe('trustProxies', () => {
  const before = process.env.TRUST_PROXY_HOPS;
  let app: NestExpressApplication;

  async function listenWith(TRUST_PROXY_HOPS?: string) {
    delete process.env.TRUST_PROXY_HOPS;
    if (TRUST_PROXY_HOPS) process.env.TRUST_PROXY_HOPS = TRUST_PROXY_HOPS;

    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ ignoreEnvFile: true, load: [configuration] }),
        ThrottlerModule.forRoot([{ ttl: 60_000, limit: 2 }]),
      ],
      controllers: [PingController],
      providers: [{ provide: APP_GUARD, useClass: LoadTestThrottlerGuard }],
    }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    trustProxies(app);
    await app.init();
  }

  afterEach(async () => {
    await app.close();
    delete process.env.TRUST_PROXY_HOPS;
    if (before !== undefined) process.env.TRUST_PROXY_HOPS = before;
  });

  async function statusesFor(...forwardedFor: string[]) {
    const statuses: number[] = [];
    for (const value of forwardedFor) {
      const res = await request(app.getHttpServer())
        .get('/ping')
        .set('X-Forwarded-For', value);
      statuses.push(res.status);
    }
    return statuses;
  }

  const ALICE = '203.0.113.7';
  const BOB = '198.51.100.20';

  it('behind one proxy, gives every client its own quota', async () => {
    await listenWith('1');

    expect(await statusesFor(ALICE, ALICE, ALICE)).toEqual([200, 200, 429]);
    expect(await statusesFor(BOB)).toEqual([200]);
  });

  it('behind one proxy, does not count addresses the client wrote itself', async () => {
    await listenWith('1');

    expect(
      await statusesFor(
        `10.0.0.1, ${ALICE}`,
        `10.0.0.2, ${ALICE}`,
        `10.0.0.3, ${ALICE}`,
      ),
    ).toEqual([200, 200, 429]);
  });

  it('behind two proxies, looks past the address of the first one', async () => {
    await listenWith('2');
    const cdn = ['172.70.1.1', '172.70.1.2', '172.70.1.3'];

    expect(
      await statusesFor(...cdn.map((edge) => `${ALICE}, ${edge}`)),
    ).toEqual([200, 200, 429]);
    expect(await statusesFor(`${BOB}, ${cdn[0]}`)).toEqual([200]);
  });

  it('with no proxy declared, ignores the header, so a client cannot choose its own IP', async () => {
    await listenWith();

    expect(await statusesFor('10.0.0.1', '10.0.0.2', '10.0.0.3')).toEqual([
      200, 200, 429,
    ]);
  });
});
