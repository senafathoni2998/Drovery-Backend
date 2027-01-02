import type { NestExpressApplication } from '@nestjs/platform-express';
import { json, type NextFunction, type Request, type Response } from 'express';

/**
 * A delivery photo travels inside the JSON body, and Express refuses a body of more than 100 KB.
 * The photo of the app is 0.1 to 0.2 MB (1280x720). Only this route gets more room, because
 * everybody can send a body to the others, without signing in first.
 *
 * Call it before the app starts to listen: the first parser that reads a body is the one that
 * counts.
 */
export function allowProofPhotos(app: NestExpressApplication, prefix: string) {
  const parse = json({ limit: '1mb' });
  app.use(
    `/${prefix}/deliveries/:id/proof`,
    // Not `parse` itself: Nest leaves out its own parser, for every route, when it finds a
    // middleware of that name.
    (req: Request, res: Response, next: NextFunction) => parse(req, res, next),
  );
}
