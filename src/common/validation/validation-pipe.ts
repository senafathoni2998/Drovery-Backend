import { ValidationPipe } from '@nestjs/common';

import { i18nValidationExceptionFactory } from './validation-exception.factory';

/** The request validation of the whole API. Apart from main.ts so that a test can run it. */
export function createValidationPipe(): ValidationPipe {
  return new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
    transformOptions: { enableImplicitConversion: true },
    // The factory reads the limits ("at least 6 characters") from the class of the
    // object that failed. Since Nest 11.2 an error comes without that object unless it
    // is asked for, because a factory could send it back. This one does not: it sends
    // the name of the field and its limit.
    validationError: { target: true },
    exceptionFactory: i18nValidationExceptionFactory,
  });
}
