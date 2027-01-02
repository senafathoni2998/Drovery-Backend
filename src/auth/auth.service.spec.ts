import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';

import { AuthService } from './auth.service';
import { MailService } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';
import { createMockPrismaService } from '../test/prisma-mock';

jest.mock('bcrypt');

const mockedBcrypt = bcrypt as jest.Mocked<typeof bcrypt>;

const NOT_FOUND = new Prisma.PrismaClientKnownRequestError('not found', {
  code: 'P2025',
  clientVersion: 'test',
});

describe('AuthService', () => {
  let service: AuthService;
  let prisma: ReturnType<typeof createMockPrismaService>;
  let jwtService: { signAsync: jest.Mock };
  let mailService: {
    sendPasswordResetEmail: jest.Mock;
    sendVerificationEmail: jest.Mock;
  };

  beforeEach(async () => {
    prisma = createMockPrismaService();
    jwtService = { signAsync: jest.fn().mockResolvedValue('mock-token') };
    mailService = {
      sendPasswordResetEmail: jest.fn().mockResolvedValue(undefined),
      sendVerificationEmail: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: PrismaService, useValue: prisma },
        { provide: JwtService, useValue: jwtService },
        { provide: MailService, useValue: mailService },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) => {
              const map: Record<string, string> = {
                'jwt.secret': 'test-secret',
                'jwt.expiresIn': '15m',
                'jwt.refreshSecret': 'test-refresh-secret',
                'jwt.refreshExpiresIn': '7d',
              };
              return map[key];
            }),
          },
        },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('signup', () => {
    const dto = { name: 'John', email: 'john@test.com', password: 'pass123' };

    it('should create a new user and return tokens', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      (mockedBcrypt.hash as jest.Mock).mockResolvedValue('hashed-password');
      prisma.user.create.mockResolvedValue({
        id: 'user-1',
        email: dto.email,
        name: dto.name,
        passwordHash: 'hashed-password',
      });

      const result = await service.signup(dto);

      expect(prisma.user.findUnique).toHaveBeenCalledWith({
        where: { email: dto.email },
      });
      expect(mockedBcrypt.hash).toHaveBeenCalledWith(dto.password, 12);
      expect(prisma.user.create).toHaveBeenCalledWith({
        data: {
          email: dto.email,
          name: dto.name,
          passwordHash: 'hashed-password',
          referralCode: expect.any(String),
          locale: 'en',
        },
      });
      expect(result.user).toEqual({
        id: 'user-1',
        email: dto.email,
        name: dto.name,
      });
      expect(result.accessToken).toBe('mock-token');
      expect(result.refreshToken).toBe('mock-token');
      // sends a verification email on signup
      expect(mailService.sendVerificationEmail).toHaveBeenCalledWith(
        dto.email,
        expect.any(String),
        'en',
      );
    });

    it('links a referral when a valid referralCode is supplied (best-effort)', async () => {
      // 1st findUnique: email availability (null). 2nd: referrer lookup by code.
      prisma.user.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 'referrer-1', email: 'inviter@test.com' });
      (mockedBcrypt.hash as jest.Mock).mockResolvedValue('hashed-password');
      prisma.user.create.mockResolvedValue({
        id: 'user-1',
        email: dto.email,
        name: dto.name,
      });

      await service.signup({ ...dto, referralCode: 'abcd2345' });

      expect(prisma.user.findUnique).toHaveBeenCalledWith({
        where: { referralCode: 'ABCD2345' }, // uppercased
      });
      expect(prisma.referral.create).toHaveBeenCalledWith({
        data: {
          referrerId: 'referrer-1',
          refereeId: 'user-1',
          status: 'PENDING',
        },
      });
    });

    it('does not link or block signup for an unknown referralCode', async () => {
      prisma.user.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);
      (mockedBcrypt.hash as jest.Mock).mockResolvedValue('hashed-password');
      prisma.user.create.mockResolvedValue({
        id: 'user-1',
        email: dto.email,
        name: dto.name,
      });

      const result = await service.signup({ ...dto, referralCode: 'NOPE9999' });

      expect(prisma.referral.create).not.toHaveBeenCalled();
      expect(result.user.id).toBe('user-1');
    });

    it('should throw ConflictException if email already exists', async () => {
      prisma.user.findUnique.mockResolvedValue({ id: 'existing-user' });

      await expect(service.signup(dto)).rejects.toThrow(ConflictException);
      expect(prisma.user.create).not.toHaveBeenCalled();
    });
  });

  describe('login', () => {
    const dto = { email: 'john@test.com', password: 'pass123' };

    it('should return user and tokens on valid credentials', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'user-1',
        email: dto.email,
        name: 'John',
        passwordHash: 'hashed-password',
      });
      (mockedBcrypt.compare as jest.Mock).mockResolvedValue(true);

      const result = await service.login(dto);

      expect(result.user).toEqual({
        id: 'user-1',
        email: dto.email,
        name: 'John',
      });
      expect(result.accessToken).toBe('mock-token');
      expect(result.refreshToken).toBe('mock-token');
    });

    it('should throw UnauthorizedException if user not found', async () => {
      prisma.user.findUnique.mockResolvedValue(null);

      await expect(service.login(dto)).rejects.toThrow(UnauthorizedException);
    });

    it('should throw UnauthorizedException if password is wrong', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'user-1',
        email: dto.email,
        passwordHash: 'hashed-password',
      });
      (mockedBcrypt.compare as jest.Mock).mockResolvedValue(false);

      await expect(service.login(dto)).rejects.toThrow(UnauthorizedException);
    });
  });

  describe('refreshTokens', () => {
    const user = {
      id: 'user-1',
      email: 'john@test.com',
      name: 'John',
      sessionVersion: 0,
    };
    type Row = {
      id: string;
      userId: string;
      tokenHash: string;
      createdAt: Date;
      expiresAt: Date;
      revokedAt: Date | null;
      replacedById: string | null;
    };
    // The refresh_tokens table, in memory and with real signed tokens, so that these tests
    // follow what becomes of a session instead of checking which query ran.
    let rows: Row[];

    const login = async () =>
      (await service.login({ email: user.email, password: 'pass123' }))
        .refreshToken;
    const refresh = (token: string, userId = user.id) =>
      service.refreshTokens(userId, token);
    const active = () => rows.filter((row) => !row.revokedAt);
    const later = (ms: number) => jest.setSystemTime(Date.now() + ms);
    const resetPassword = () => service.resetPassword('reset', 'newpass123');

    beforeEach(() => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      const jwt = new JwtService({});
      jwtService.signAsync.mockImplementation((payload: object, options) =>
        jwt.signAsync(payload, options),
      );
      (mockedBcrypt.compare as jest.Mock).mockResolvedValue(true);
      prisma.user.findUnique.mockImplementation(({ where }) =>
        Promise.resolve({ ...user, ...where }),
      );
      prisma.user.update.mockImplementation(({ data }) => {
        user.sessionVersion += data.sessionVersion?.increment ?? 0;
        return Promise.resolve({ ...user });
      });
      prisma.passwordResetToken.findUnique.mockImplementation(() =>
        Promise.resolve({
          userId: user.id,
          usedAt: null,
          expiresAt: new Date(Date.now() + 60_000),
        }),
      );

      rows = [];
      const matching = (where: Partial<Row>) =>
        rows.filter((row) =>
          Object.entries(where).every(
            ([key, value]) => row[key as keyof Row] === value,
          ),
        );
      const table = prisma.refreshToken;
      table.findUnique.mockImplementation(({ where }) => {
        const [row] = matching(where);
        return Promise.resolve(row ? { ...row } : null);
      });
      table.create.mockImplementation(({ data }) => {
        rows.push({
          id: randomUUID(),
          createdAt: new Date(),
          revokedAt: null,
          replacedById: null,
          ...data,
        });
        return Promise.resolve(data);
      });
      table.updateMany.mockImplementation(({ where, data }) => {
        const found = matching(where);
        found.forEach((row) => Object.assign(row, data));
        return Promise.resolve({ count: found.length });
      });
      table.deleteMany.mockImplementation(({ where }) => {
        const found = matching(where);
        rows = rows.filter((row) => !found.includes(row));
        return Promise.resolve({ count: found.length });
      });
      table.delete.mockImplementation(({ where }) => {
        const [found] = matching(where);
        rows = rows.filter((row) => row !== found);
        return found ? Promise.resolve(found) : Promise.reject(NOT_FOUND);
      });
    });

    afterEach(() => jest.useRealTimers());

    it('exchanges a token for a new one, and that one for the next', async () => {
      const first = await login();
      const second = (await refresh(first)).refreshToken;
      const third = (await refresh(second)).refreshToken;

      expect(new Set([first, second, third]).size).toBe(3);
      expect(active()).toHaveLength(1);
    });

    it('gives everyone who asks at the same moment the same new token', async () => {
      const token = await login();

      const answers = await Promise.all(
        Array.from({ length: 5 }, () => refresh(token)),
      );

      const [next, ...others] = new Set(answers.map((a) => a.refreshToken));
      expect(others).toEqual([]);
      expect(active()).toHaveLength(1);
      await expect(refresh(next)).resolves.toBeDefined();
    });

    it('gives it again within a minute, to a client that never got the first answer', async () => {
      const token = await login();
      const lost = await refresh(token);
      later(59_000);

      const again = await refresh(token);

      expect(again.refreshToken).toBe(lost.refreshToken);
      expect(again.accessToken).not.toBe(lost.accessToken);
      expect(active()).toHaveLength(1);
    });

    it('ends every session when a token comes back after that minute', async () => {
      await login(); // another device
      const token = await login();
      await refresh(token);
      later(61_000);

      await expect(refresh(token)).rejects.toThrow(UnauthorizedException);

      expect(active()).toEqual([]);
    });

    describe('while every session is being ended', () => {
      // A row that another request is still writing is not there yet to be deleted.
      const writeSlowly = () => {
        const create = prisma.refreshToken.create.getMockImplementation()!;
        let finish = () => {};
        const started = new Promise<void>((resolve) => {
          prisma.refreshToken.create.mockImplementationOnce((args) => {
            resolve();
            return new Promise((done) => {
              finish = () => done(create(args));
            });
          });
        });
        return { started, finish: () => finish() };
      };

      it.each([
        ['an exchange', (token: string) => refresh(token)],
        [
          'a sign-in with the old password',
          () => service.login({ email: user.email, password: 'pass123' }),
        ],
      ])('does not let %s through a password reset', async (_, ask) => {
        const token = await login();
        const row = writeSlowly();
        const answer = ask(token);
        await row.started;
        await resetPassword();
        row.finish();

        const { refreshToken } = await answer;
        await expect(refresh(refreshToken)).rejects.toThrow(
          UnauthorizedException,
        );
      });

      it('does not let an exchange through when a stolen token is noticed', async () => {
        const tablet = await login();
        const phone = await login();
        await refresh(phone);
        later(61_000);
        const row = writeSlowly();
        const answer = refresh(tablet);
        await row.started;
        await expect(refresh(phone)).rejects.toThrow(UnauthorizedException);
        row.finish();

        const { refreshToken } = await answer;
        await expect(refresh(refreshToken)).rejects.toThrow(
          UnauthorizedException,
        );
      });

      it('does not touch who signs in afterwards', async () => {
        await login();
        await resetPassword();

        const token = (await refresh(await login())).refreshToken;
        await expect(refresh(token)).resolves.toBeDefined();
      });
    });

    it('leaves the sign-in after that alone, whatever the old devices still send', async () => {
      const tablet = await login();
      const phone = await login();
      await refresh(phone);
      later(61_000);
      await expect(refresh(phone)).rejects.toThrow(UnauthorizedException);

      const signedInAgain = await login();
      await expect(refresh(tablet)).rejects.toThrow(UnauthorizedException);
      await expect(refresh(phone)).rejects.toThrow(UnauthorizedException);

      await expect(refresh(signedInAgain)).resolves.toBeDefined();
    });

    it('does not bring back a session that was signed out', async () => {
      const otherDevice = await login();
      const token = await login();
      await service.logout((await refresh(token)).refreshToken);

      await expect(refresh(token)).rejects.toThrow(UnauthorizedException);

      expect(active()).toHaveLength(1);
      await expect(refresh(otherDevice)).resolves.toBeDefined();
    });

    it('ends the session when the new token was used already, however soon that is', async () => {
      // A thief could be that quick on purpose, so that the owner is refused and nothing else
      // happens. Only this session: two tabs that renew at once can end up here as well.
      const otherDevice = await login();
      const token = await login();
      await refresh((await refresh(token)).refreshToken);

      await expect(refresh(token)).rejects.toThrow(UnauthorizedException);

      expect(active()).toHaveLength(1);
      await expect(refresh(otherDevice)).resolves.toBeDefined();
    });

    it('signs out the session as it is now, also with one of its older tokens', async () => {
      const otherDevice = await login();
      const token = await login();
      await refresh((await refresh(token)).refreshToken);

      await service.logout(token);

      expect(active()).toHaveLength(1);
      await expect(refresh(otherDevice)).resolves.toBeDefined();
    });

    it('takes signing out twice, or with an unknown token, as done', async () => {
      const token = await login();
      await service.logout(token);

      await expect(service.logout(token)).resolves.toEqual({ success: true });
      await expect(service.logout('unknown')).resolves.toBeDefined();
    });

    it('does NOT let a stranger use a token, or an old one to log its owner out', async () => {
      const asStranger = (token: string) => refresh(token, 'user-2');
      const token = await login();
      await expect(asStranger(token)).rejects.toThrow(UnauthorizedException);

      await expect(refresh(token)).resolves.toBeDefined();
      later(61_000);
      await expect(asStranger(token)).rejects.toThrow(UnauthorizedException);

      expect(active()).toHaveLength(1);
    });

    it('refuses an unknown token and an expired one', async () => {
      await expect(refresh('unknown')).rejects.toThrow(UnauthorizedException);

      const token = await login();
      later(8 * 24 * 60 * 60_000);
      await expect(refresh(token)).rejects.toThrow(UnauthorizedException);
    });

    it('throws if the user no longer exists', async () => {
      const token = await login();
      prisma.user.findUnique.mockResolvedValue(null);

      await expect(refresh(token)).rejects.toThrow(UnauthorizedException);
    });
  });

  describe('logout', () => {
    it('deletes the presented refresh token', async () => {
      prisma.refreshToken.delete.mockResolvedValue({ replacedById: null });

      const result = await service.logout('raw-refresh');

      expect(result).toEqual({ success: true });
      // DELETE, not revoke: `revokedAt` must mean "superseded by rotation" and
      // nothing else, or reuse detection cannot tell a breach from a logout.
      expect(prisma.refreshToken.delete).toHaveBeenCalledWith({
        where: { tokenHash: expect.any(String) },
      });
      expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
    });

    it('does not call it done when the session could not be deleted', async () => {
      prisma.refreshToken.delete.mockRejectedValue(new Error('no database'));

      await expect(service.logout('raw-refresh')).rejects.toThrow(
        'no database',
      );
    });

    it('a logged-out token replayed later does NOT kill the rest of the family', async () => {
      // The row is gone, so refreshTokens() sees no record and returns a plain 401
      // instead of treating it as a replay. Without the delete, a stale device
      // retrying after a logout would log the user out everywhere else.
      prisma.refreshToken.findUnique.mockResolvedValue(null);

      await expect(
        service.refreshTokens('user-1', 'logged-out'),
      ).rejects.toThrow(UnauthorizedException);
      expect(prisma.refreshToken.deleteMany).not.toHaveBeenCalled();
    });
  });

  describe('generateTokens', () => {
    it('signs access + refresh and persists the refresh token', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue({
        id: 'rt-1',
        userId: 'user-1',
        revokedAt: null,
        expiresAt: new Date(Date.now() + 60_000),
      });
      prisma.user.findUnique.mockResolvedValue({
        id: 'user-1',
        email: 'john@test.com',
      });
      prisma.refreshToken.updateMany.mockResolvedValue({ count: 1 });

      await service.refreshTokens('user-1', 'raw-refresh');

      expect(jwtService.signAsync).toHaveBeenCalledWith(
        expect.objectContaining({ sub: 'user-1', email: 'john@test.com' }),
        expect.objectContaining({ secret: 'test-secret', expiresIn: '15m' }),
      );
      expect(jwtService.signAsync).toHaveBeenCalledWith(
        expect.objectContaining({ sub: 'user-1', email: 'john@test.com' }),
        expect.objectContaining({
          secret: 'test-refresh-secret',
          expiresIn: '7d',
        }),
      );
      // refresh token persisted (hashed) for later rotation/revocation
      expect(prisma.refreshToken.create).toHaveBeenCalled();
    });
  });

  describe('forgotPassword', () => {
    it('issues a reset token and emails it when the user exists', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'user-1',
        email: 'john@test.com',
      });
      prisma.passwordResetToken.updateMany.mockResolvedValue({ count: 0 });
      prisma.passwordResetToken.create.mockResolvedValue({ id: 'tok-1' });

      const result = await service.forgotPassword('john@test.com');

      expect(result).toEqual({ success: true });
      expect(prisma.passwordResetToken.create).toHaveBeenCalled();
      // stores a HASH, not the raw token
      const created = prisma.passwordResetToken.create.mock.calls[0][0];
      expect(created.data.tokenHash).toEqual(expect.any(String));
      expect(mailService.sendPasswordResetEmail).toHaveBeenCalledWith(
        'john@test.com',
        expect.any(String),
        'en',
      );
    });

    it('succeeds silently (no token, no email) for an unknown email', async () => {
      prisma.user.findUnique.mockResolvedValue(null);

      const result = await service.forgotPassword('nobody@test.com');

      expect(result).toEqual({ success: true });
      expect(prisma.passwordResetToken.create).not.toHaveBeenCalled();
      expect(mailService.sendPasswordResetEmail).not.toHaveBeenCalled();
    });
  });

  describe('resetPassword', () => {
    it('updates the password and consumes the token for a valid token', async () => {
      prisma.passwordResetToken.findUnique.mockResolvedValue({
        id: 'tok-1',
        userId: 'user-1',
        usedAt: null,
        expiresAt: new Date(Date.now() + 60_000),
      });
      (mockedBcrypt.hash as jest.Mock).mockResolvedValue('new-hash');

      const result = await service.resetPassword('raw-token', 'newpass123');

      expect(result).toEqual({ success: true });
      expect(mockedBcrypt.hash).toHaveBeenCalledWith('newpass123', 12);
      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: 'user-1' },
        data: expect.objectContaining({ passwordHash: 'new-hash' }),
      });
      expect(prisma.passwordResetToken.updateMany).toHaveBeenCalledWith({
        where: { userId: 'user-1', usedAt: null },
        data: { usedAt: expect.any(Date) },
      });
    });

    it('ends every session in the same transaction', async () => {
      // A reset is what a user does when they believe they are compromised. If the
      // attacker's stolen refresh token survives it, the reset achieved nothing —
      // rotation would let them mint access tokens for the token's full 7-day life.
      prisma.passwordResetToken.findUnique.mockResolvedValue({
        id: 'tok-1',
        userId: 'user-1',
        usedAt: null,
        expiresAt: new Date(Date.now() + 60_000),
      });
      (mockedBcrypt.hash as jest.Mock).mockResolvedValue('new-hash');

      await service.resetPassword('raw-token', 'newpass123');

      // DELETE rather than revoke, so a device that missed the reset and replays
      // its old token gets a plain 401 instead of tripping reuse detection and
      // killing the session the user just created by logging back in.
      expect(prisma.refreshToken.deleteMany).toHaveBeenCalledWith({
        where: { userId: 'user-1' },
      });

      // Co-committed with the password write — never a second round trip that could
      // fail on its own and leave the sessions alive.
      const ops = prisma.$transaction.mock.calls[0][0];
      expect(Array.isArray(ops)).toBe(true);
      expect(ops).toHaveLength(3);
    });

    it('rejects an unknown token', async () => {
      prisma.passwordResetToken.findUnique.mockResolvedValue(null);

      await expect(service.resetPassword('bad', 'newpass123')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('rejects an expired token', async () => {
      prisma.passwordResetToken.findUnique.mockResolvedValue({
        id: 'tok-1',
        userId: 'user-1',
        usedAt: null,
        expiresAt: new Date(Date.now() - 1_000),
      });

      await expect(service.resetPassword('raw', 'newpass123')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('rejects an already-used token', async () => {
      prisma.passwordResetToken.findUnique.mockResolvedValue({
        id: 'tok-1',
        userId: 'user-1',
        usedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
      });

      await expect(service.resetPassword('raw', 'newpass123')).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  describe('verifyEmail', () => {
    it('marks the user verified and consumes the token', async () => {
      prisma.emailVerificationToken.findUnique.mockResolvedValue({
        id: 'tok-1',
        userId: 'user-1',
        usedAt: null,
        expiresAt: new Date(Date.now() + 60_000),
      });

      const result = await service.verifyEmail('raw-token');

      expect(result).toEqual({ success: true });
      expect(prisma.$transaction).toHaveBeenCalled();
    });

    it('rejects an unknown / expired / used token', async () => {
      prisma.emailVerificationToken.findUnique.mockResolvedValue(null);
      await expect(service.verifyEmail('bad')).rejects.toThrow(
        BadRequestException,
      );

      prisma.emailVerificationToken.findUnique.mockResolvedValue({
        id: 'tok-1',
        userId: 'user-1',
        usedAt: null,
        expiresAt: new Date(Date.now() - 1_000),
      });
      await expect(service.verifyEmail('expired')).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  describe('resendVerification', () => {
    it('issues a new verification email for an unverified user', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'user-1',
        email: 'john@test.com',
        emailVerified: false,
      });

      const result = await service.resendVerification('user-1');

      expect(result).toEqual({ success: true });
      expect(mailService.sendVerificationEmail).toHaveBeenCalledWith(
        'john@test.com',
        expect.any(String),
        'en',
      );
    });

    it('is a no-op for an already-verified user', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'user-1',
        email: 'john@test.com',
        emailVerified: true,
      });

      const result = await service.resendVerification('user-1');

      expect(result).toEqual({ success: true });
      expect(mailService.sendVerificationEmail).not.toHaveBeenCalled();
    });
  });
});
