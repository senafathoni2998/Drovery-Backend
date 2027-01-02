import { Controller, Get } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import request from 'supertest';

import { I18nService } from '../../i18n/i18n.service';
import { AllExceptionsFilter } from '../filters/http-exception.filter';
import { LoadTestThrottlerGuard } from './loadtest-throttle.guard';

@Controller()
class PingController {
  @Get('ping')
  ping() {
    return 'ok';
  }
}

describe('LoadTestThrottlerGuard', () => {
  let app: NestExpressApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 1 }])],
      controllers: [PingController],
      providers: [
        I18nService,
        { provide: APP_GUARD, useClass: LoadTestThrottlerGuard },
        { provide: APP_FILTER, useClass: AllExceptionsFilter },
      ],
    }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    await app.init();
  });

  afterAll(() => app.close());

  it('says in the language of the client how long to wait', async () => {
    const ping = (language: string) =>
      request(app.getHttpServer())
        .get('/ping')
        .set('Accept-Language', language);
    await ping('en').expect(200);

    const english = await ping('en').expect(429);
    const indonesian = await ping('id').expect(429);

    expect(english.body.message).toBe(
      'Too many requests. Please try again in 60 seconds.',
    );
    expect(indonesian.body.message).toBe(
      'Terlalu banyak permintaan. Coba lagi dalam 60 detik.',
    );
  });
});
