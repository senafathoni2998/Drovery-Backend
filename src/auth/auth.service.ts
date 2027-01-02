import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';

import { Prisma, type RefreshToken, type User } from '@prisma/client';

import {
  AppBadRequestException,
  AppConflictException,
  AppUnauthorizedException,
} from '../common/exceptions/app-exception';
import { Locale } from '../i18n/catalog';
import { parseLocale } from '../i18n/accept-language';
import { MailService } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';
import { generateReferralCode } from '../wallet/wallet.constants';
import { LoginDto, SignupDto } from './dto';

const BCRYPT_SALT_ROUNDS = 12;
const RESET_TOKEN_TTL_MS = 60 * 60 * 1000; // 1 hour
const VERIFY_TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const REFRESH_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days (matches JWT)
// How long a refresh token is still answered after it was exchanged, see refreshTokens().
const REFRESH_REPEAT_MS = 60 * 1000;

type SessionUser = Pick<User, 'id' | 'email' | 'sessionVersion'>;

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly mail: MailService,
  ) {}

  async signup(dto: SignupDto, locale: Locale = 'en') {
    const existing = await this.prisma.user.findUnique({
      where: { email: dto.email },
    });

    if (existing) {
      throw new AppConflictException('error.auth.email_taken');
    }

    const passwordHash = await bcrypt.hash(dto.password, BCRYPT_SALT_ROUNDS);

    // Allocate the new user's own referral code, retrying on the (rare) unique
    // collision. Other create errors (e.g. an email race) bubble up.
    let user: User | undefined;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        user = await this.prisma.user.create({
          data: {
            email: dto.email,
            name: dto.name,
            passwordHash,
            referralCode: generateReferralCode(),
            locale,
          },
        });
        break;
      } catch (e) {
        if (
          e instanceof Prisma.PrismaClientKnownRequestError &&
          e.code === 'P2002' &&
          JSON.stringify(
            (e.meta as { target?: unknown })?.target ?? '',
          ).includes('referralCode')
        ) {
          continue; // code collision — regenerate
        }
        throw e;
      }
    }
    if (!user) {
      throw new AppConflictException('error.auth.signup_failed');
    }

    // Link an inbound referral (best-effort — an unknown/self code never blocks
    // signup). The reward fires on this user's first delivery.
    if (dto.referralCode) {
      try {
        const code = dto.referralCode.trim().toUpperCase();
        const referrer = await this.prisma.user.findUnique({
          where: { referralCode: code },
        });
        if (
          referrer &&
          referrer.id !== user.id &&
          referrer.email !== dto.email
        ) {
          await this.prisma.referral.create({
            data: {
              referrerId: referrer.id,
              refereeId: user.id,
              status: 'PENDING',
            },
          });
        }
      } catch (error) {
        this.logger.warn(
          `Referral link failed for ${user.email}: ${(error as Error).message}`,
        );
      }
    }

    // Kick off email verification (best-effort — never block signup on email).
    try {
      await this.issueEmailVerification(user.id, user.email, locale);
    } catch (error) {
      this.logger.warn(
        `Verification email failed for ${user.email}: ${(error as Error).message}`,
      );
    }

    const tokens = await this.generateTokens(user);

    return {
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
      },
      ...tokens,
    };
  }

  async login(dto: LoginDto) {
    const user = await this.prisma.user.findUnique({
      where: { email: dto.email },
    });

    if (!user) {
      throw new AppUnauthorizedException('error.auth.invalid_credentials');
    }

    const passwordMatches = await bcrypt.compare(
      dto.password,
      user.passwordHash,
    );

    if (!passwordMatches) {
      throw new AppUnauthorizedException('error.auth.invalid_credentials');
    }

    const tokens = await this.generateTokens(user);

    return {
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
      },
      ...tokens,
    };
  }

  /**
   * Exchanges a refresh token for a new pair. Each one is good for exactly one successor.
   *
   * Asking again within a minute gets that same successor. Honest clients do ask again: the
   * first answer can get lost on a bad connection, and two browser tabs share one token.
   */
  async refreshTokens(userId: string, refreshToken: string) {
    const record = await this.prisma.refreshToken.findUnique({
      where: { tokenHash: this.hashToken(refreshToken) },
    });

    if (
      !record ||
      record.userId !== userId ||
      record.expiresAt.getTime() < Date.now()
    ) {
      throw new AppUnauthorizedException('error.auth.refresh_invalid');
    }

    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new AppUnauthorizedException('error.auth.user_gone');
    }
    if (record.sessionVersion !== user.sessionVersion) {
      throw new AppUnauthorizedException('error.auth.refresh_invalid');
    }

    const rotated = record.revokedAt
      ? null
      : await this.rotateTokens(user, record.id);
    return rotated ?? this.repeatRotation(user, refreshToken);
  }

  /**
   * For a token that has been exchanged already, be it only just now by another request.
   */
  private async repeatRotation(user: SessionUser, refreshToken: string) {
    const record = await this.prisma.refreshToken.findUnique({
      where: { tokenHash: this.hashToken(refreshToken) },
    });

    // REUSE DETECTION. This late it is no longer taken for a lost answer: somebody else may
    // have the token too. Whether this is its owner or a thief cannot be told from here, so
    // the safe move is to end every session and force a fresh login.
    //
    // DELETE, not revoke, for the same reason as logout(): the other devices still hold
    // their tokens, and sending one must not end the session the user creates next.
    if (
      record?.revokedAt &&
      Date.now() - record.revokedAt.getTime() > REFRESH_REPEAT_MS
    ) {
      await this.prisma.$transaction(this.endEverySession(user.id));
      this.logger.warn(
        `refresh token reuse detected for user ${user.id}; ended every session`,
      );
      throw new AppUnauthorizedException('error.auth.refresh_invalid');
    }

    const successor =
      record?.replacedById &&
      (await this.prisma.refreshToken.findUnique({
        where: { id: record.replacedById },
      }));
    // Signed out in the meantime: there is nothing left to hand out.
    if (!successor) {
      throw new AppUnauthorizedException('error.auth.refresh_invalid');
    }
    // Used already, so more than one party has this session. It ends for all of them, or a
    // thief who exchanges twice in a row would stay signed in when the owner is refused here.
    if (successor.revokedAt) {
      await this.logout(refreshToken);
      this.logger.warn(
        `refresh token reuse detected for user ${user.id}; ended that session`,
      );
      throw new AppUnauthorizedException('error.auth.refresh_invalid');
    }

    return this.signTokens(user, successor);
  }

  /**
   * Ends the presented session (real, server-side logout). When the token was exchanged already
   * its successors go too, or whoever exchanged it would stay signed in.
   *
   * DELETES the rows rather than stamping `revokedAt`. That keeps `revokedAt` meaning
   * exactly one thing — "superseded by rotation" — which is what makes the reuse
   * detection in refreshTokens() safe: a surviving revoked row can now ONLY be a
   * replayed rotation, never the harmless residue of a logout. Deleting is also no
   * weaker than revoking (an absent row fails the lookup outright), and nothing
   * outside this service ever reads refresh_tokens.
   */
  async logout(refreshToken: string): Promise<{ success: true }> {
    let next: Prisma.RefreshTokenWhereUniqueInput | null = {
      tokenHash: this.hashToken(refreshToken),
    };
    while (next) {
      // One statement deletes the row and tells its successor, so an exchange that is going
      // on at the same time cannot slip through in between.
      const deleted: RefreshToken | null = await this.prisma.refreshToken
        .delete({ where: next })
        .catch((e) => {
          if (
            e instanceof Prisma.PrismaClientKnownRequestError &&
            e.code === 'P2025'
          ) {
            return null; // no such token: signed out before
          }
          throw e;
        });
      next = deleted?.replacedById ? { id: deleted.replacedById } : null;
    }
    return { success: true };
  }

  /**
   * Starts a password reset. Always resolves the same way regardless of whether
   * the email exists, to avoid leaking which addresses are registered.
   */
  async forgotPassword(
    email: string,
    locale: Locale = 'en',
  ): Promise<{ success: true }> {
    // locale comes from the request's Accept-Language ONLY — never from the
    // looked-up user — so the response/behavior is identical whether or not the
    // account exists (account-existence non-disclosure is preserved).
    const user = await this.prisma.user.findUnique({ where: { email } });

    if (user) {
      // Invalidate any outstanding tokens, then issue a fresh one.
      await this.prisma.passwordResetToken.updateMany({
        where: { userId: user.id, usedAt: null },
        data: { usedAt: new Date() },
      });

      const rawToken = crypto.randomBytes(32).toString('hex');
      await this.prisma.passwordResetToken.create({
        data: {
          userId: user.id,
          tokenHash: this.hashToken(rawToken),
          expiresAt: new Date(Date.now() + RESET_TOKEN_TTL_MS),
        },
      });

      await this.mail.sendPasswordResetEmail(user.email, rawToken, locale);
    }

    return { success: true };
  }

  /**
   * Completes a password reset given a valid, unused, unexpired token.
   * Consumes the token (and any siblings) so it can't be replayed.
   */
  async resetPassword(
    token: string,
    newPassword: string,
  ): Promise<{ success: true }> {
    const record = await this.prisma.passwordResetToken.findUnique({
      where: { tokenHash: this.hashToken(token) },
    });

    if (!record || record.usedAt || record.expiresAt.getTime() < Date.now()) {
      throw new AppBadRequestException('error.auth.reset_token_invalid');
    }

    const passwordHash = await bcrypt.hash(newPassword, BCRYPT_SALT_ROUNDS);

    const now = new Date();

    await this.prisma.$transaction([
      // Reset the password AND end every session, atomically. Without this a
      // refresh token stolen before the reset stays valid for its full 7-day life
      // and can mint access tokens indefinitely by rotation — so the reset, the one
      // action a user takes precisely BECAUSE they think they are compromised,
      // would not actually evict the attacker.
      ...this.endEverySession(record.userId, { passwordHash }),
      this.prisma.passwordResetToken.updateMany({
        where: { userId: record.userId, usedAt: null },
        data: { usedAt: now },
      }),
    ]);

    return { success: true };
  }

  /**
   * The writes that end every session of a user, to run in one transaction. `change` is what
   * else has to happen to the user at the same time.
   *
   * DELETE, not revoke, for the same reason as logout(): a bulk-revoked row replayed later by a
   * device that missed it would otherwise look identical to a rotation replay, and take out the
   * session the user just created when they logged back in.
   *
   * The version is for the sign-in or the exchange that is going on right now. Its row is not
   * there yet to be deleted, and carries the version from before.
   */
  private endEverySession(userId: string, change: Prisma.UserUpdateInput = {}) {
    return [
      this.prisma.user.update({
        where: { id: userId },
        data: { ...change, sessionVersion: { increment: 1 } },
      }),
      this.prisma.refreshToken.deleteMany({ where: { userId } }),
    ];
  }

  private hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  // ── Email verification ────────────────────────────────────────────────────

  /** Issues a fresh verification token and emails it (invalidating prior ones). */
  private async issueEmailVerification(
    userId: string,
    email: string,
    locale: Locale = 'en',
  ) {
    await this.prisma.emailVerificationToken.updateMany({
      where: { userId, usedAt: null },
      data: { usedAt: new Date() },
    });

    const rawToken = crypto.randomBytes(32).toString('hex');
    await this.prisma.emailVerificationToken.create({
      data: {
        userId,
        tokenHash: this.hashToken(rawToken),
        expiresAt: new Date(Date.now() + VERIFY_TOKEN_TTL_MS),
      },
    });

    await this.mail.sendVerificationEmail(email, rawToken, locale);
  }

  async verifyEmail(token: string): Promise<{ success: true }> {
    const record = await this.prisma.emailVerificationToken.findUnique({
      where: { tokenHash: this.hashToken(token) },
    });

    if (!record || record.usedAt || record.expiresAt.getTime() < Date.now()) {
      throw new AppBadRequestException('error.auth.verify_token_invalid');
    }

    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: record.userId },
        data: { emailVerified: true, emailVerifiedAt: new Date() },
      }),
      this.prisma.emailVerificationToken.updateMany({
        where: { userId: record.userId, usedAt: null },
        data: { usedAt: new Date() },
      }),
    ]);

    return { success: true };
  }

  /** Re-sends verification to the authenticated user (no-op if already verified). */
  async resendVerification(userId: string): Promise<{ success: true }> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (user && !user.emailVerified) {
      // Authenticated → use the user's stored locale.
      await this.issueEmailVerification(
        user.id,
        user.email,
        parseLocale(user.locale),
      );
    }
    return { success: true };
  }

  /**
   * Rotates: signs a fresh pair and swaps it for `oldTokenId` ATOMICALLY. Null when another
   * request was first: the condition on `revokedAt` lets one through, however many come at once.
   *
   * The revoke and the replacement insert have to co-commit. Done as two separate
   * writes, a failure between them leaves the caller holding a token that is revoked
   * with no successor, and nothing to get back in with.
   */
  private async rotateTokens(
    user: SessionUser,
    oldTokenId: string,
  ): Promise<{ accessToken: string; refreshToken: string } | null> {
    const { tokens, row } = await this.newTokens(user);

    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.refreshToken.updateMany({
        where: { id: oldTokenId, revokedAt: null },
        data: { revokedAt: new Date(), replacedById: row.id },
      });
      if (count === 0) return null;

      await tx.refreshToken.create({ data: row });
      return tokens;
    });
  }

  /**
   * Signs the pair that belongs to a refresh token's row. Signing the same row again gives the
   * same refresh token, which is how it can be repeated without ever being stored.
   */
  private async signTokens(
    user: SessionUser,
    row: { id: string; createdAt: Date },
  ): Promise<{ accessToken: string; refreshToken: string }> {
    // jti makes every token unique, so two tokens issued in the same second
    // (e.g. login then an immediate refresh) don't collide on the stored hash.
    const payload = {
      sub: user.id,
      email: user.email,
      jti: crypto.randomUUID(),
    };
    const issuedAt = Math.floor(row.createdAt.getTime() / 1000);

    const [accessToken, refreshToken] = await Promise.all([
      this.jwt.signAsync(payload, {
        secret: this.config.get<string>('jwt.secret'),
        expiresIn: this.config.get<string>('jwt.expiresIn') as string,
      } as any),
      this.jwt.signAsync({ ...payload, jti: row.id, iat: issuedAt }, {
        secret: this.config.get<string>('jwt.refreshSecret'),
        expiresIn: this.config.get<string>('jwt.refreshExpiresIn') as string,
      } as any),
    ]);

    return { accessToken, refreshToken };
  }

  /** A fresh pair and the (hashed) row for it, NOT persisted — callers decide how it is written. */
  private async newTokens(user: SessionUser) {
    const id = crypto.randomUUID();
    const createdAt = new Date();
    const tokens = await this.signTokens(user, { id, createdAt });

    return {
      tokens,
      row: {
        id,
        userId: user.id,
        sessionVersion: user.sessionVersion,
        tokenHash: this.hashToken(tokens.refreshToken),
        createdAt,
        expiresAt: new Date(createdAt.getTime() + REFRESH_TOKEN_TTL_MS),
      },
    };
  }

  /** Signs a pair and persists the refresh token. For fresh logins (no predecessor). */
  private async generateTokens(
    user: SessionUser,
  ): Promise<{ accessToken: string; refreshToken: string }> {
    const { tokens, row } = await this.newTokens(user);

    // Persist the refresh token (hashed) so it can be rotated/revoked.
    await this.prisma.refreshToken.create({ data: row });

    return tokens;
  }
}
