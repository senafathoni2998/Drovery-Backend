import {
  Body,
  Controller,
  Post,
  type RawBodyRequest,
  Req,
} from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AllExceptionsFilter } from '../common/filters/http-exception.filter';
import { I18nService } from '../i18n/i18n.service';
import { allowProofPhotos } from './body-limit';

@Controller()
class SizeController {
  @Post('deliveries/:id/proof')
  proof(@Body() body: { photoBase64: string }) {
    return { size: body.photoBase64.length };
  }

  @Post('auth/login')
  login(
    @Body() body: { photoBase64: string },
    @Req() req: RawBodyRequest<Request>,
  ) {
    return { size: body.photoBase64.length, raw: req.rawBody?.length };
  }
}

describe('allowProofPhotos', () => {
  let app: NestExpressApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [SizeController],
      providers: [
        I18nService,
        { provide: APP_FILTER, useClass: AllExceptionsFilter },
      ],
    }).compile();
    // Set up the way main.ts does it.
    app = moduleRef.createNestApplication<NestExpressApplication>({
      rawBody: true,
      logger: false,
    });
    app.setGlobalPrefix('api/v1');
    allowProofPhotos(app, 'api/v1');
    await app.init();
  });

  afterAll(() => app.close());

  const send = (path: string, kilobytes: number) =>
    request(app.getHttpServer())
      .post(`/api/v1/${path}`)
      .send({ photoBase64: 'A'.repeat(kilobytes * 1024) });

  it('takes a proof of delivery with a photo', async () => {
    const res = await send('deliveries/d-1/proof', 300);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ size: 300 * 1024 });
  });

  it('leaves all other routes alone, with the raw body that the payment webhook needs', async () => {
    const res = await send('auth/login', 50);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ size: 51200, raw: 51200 + 18 });
  });

  it.each([
    ['a photo that is not made smaller first', 'deliveries/d-1/proof', 1100],
    ['the same size on any other route', 'auth/login', 300],
  ])('refuses %s, and says that it is too large', async (_, path, size) => {
    const res = await send(path, size);
    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({
      statusCode: 413,
      message: 'request entity too large',
    });
  });
});
