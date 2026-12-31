import type { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcrypt';

import { ADMIN_EMAIL, seedAdmin } from '../../prisma/seed-admin';

/**
 * Every production deploy runs the seed, so what it does to admin@drovery.com decides who
 * can operate a live server. These tests check the state it leaves behind: which password
 * logs in, with which role, and which sessions are still alive.
 *
 * The two tables are in-memory stand-ins, so running the suite can never touch the admin
 * account of whatever database DATABASE_URL points at.
 */
interface UserRow {
  id: string;
  email: string;
  passwordHash: string;
  role: string;
}

const PUBLIC_PASSWORD = 'admin123';
const STRONG = 'kopi-tubruk-di-atas-awan';
const production = (password?: string) => ({
  NODE_ENV: 'production',
  SEED_ADMIN_PASSWORD: password,
});

const CUSTOMER: UserRow = {
  id: 'someone-else',
  email: 'pelanggan@example.com',
  passwordHash: 'x',
  role: 'USER',
};

/** No argument: a new server, nobody in it yet. */
async function database(existing?: { password: string; role: string }) {
  const users: UserRow[] = [];
  let sessions: { userId: string }[] = [];
  if (existing) {
    users.push(CUSTOMER, {
      id: 'admin-id',
      email: ADMIN_EMAIL,
      passwordHash: await bcrypt.hash(existing.password, 4),
      role: existing.role,
    });
    sessions = [{ userId: 'admin-id' }, { userId: 'someone-else' }];
  }

  const find = (where: Partial<UserRow>) =>
    users.find((u) => u.id === where.id || u.email === where.email);
  const create = (data: Omit<UserRow, 'id'>) => {
    const row = { id: 'admin-id', ...data };
    users.push(row);
    return row;
  };

  const prisma = {
    user: {
      count: () => Promise.resolve(users.length),
      findUnique: ({ where }) => Promise.resolve(find(where) ?? null),
      create: ({ data }) => Promise.resolve(create(data)),
      update: ({ where, data }) =>
        Promise.resolve(Object.assign(find(where) as UserRow, data)),
    },
    refreshToken: {
      deleteMany: ({ where }) => {
        sessions = sessions.filter((s) => s.userId !== where.userId);
        return Promise.resolve();
      },
    },
    $transaction: (writes: Promise<unknown>[]) => Promise.all(writes),
  };

  return {
    prisma: prisma as unknown as PrismaClient,
    exists: () => users.length > 0,
    deleteAdmin: () => {
      users.splice(
        users.findIndex((u) => u.email === ADMIN_EMAIL),
        1,
      );
    },
    role: () => find({ email: ADMIN_EMAIL })?.role,
    logsInWith: async (password: string) => {
      const row = find({ email: ADMIN_EMAIL });
      return !!row && bcrypt.compare(password, row.passwordHash);
    },
    sessionsOf: (userId: string) =>
      sessions.filter((s) => s.userId === userId).length,
  };
}

describe('seedAdmin', () => {
  describe('in production, on a new server', () => {
    it('refuses to run without SEED_ADMIN_PASSWORD, and creates nobody', async () => {
      const db = await database();

      await expect(seedAdmin(db.prisma, production())).rejects.toThrow(
        /SEED_ADMIN_PASSWORD is not set/,
      );
      expect(db.exists()).toBe(false);
    });

    it.each([
      ['the public default', PUBLIC_PASSWORD],
      ['the placeholder from .env.prod.example', 'change-me-strong'],
      ['a short one', 'hujan-deras'],
    ])('refuses %s as the password', async (_what, password) => {
      const db = await database();

      await expect(seedAdmin(db.prisma, production(password))).rejects.toThrow(
        /SEED_ADMIN_PASSWORD is too weak/,
      );
      expect(db.exists()).toBe(false);
    });

    it('creates the admin with the configured password, not the public one', async () => {
      const db = await database();

      await seedAdmin(db.prisma, production(STRONG));

      expect(await db.logsInWith(STRONG)).toBe(true);
      expect(await db.logsInWith(PUBLIC_PASSWORD)).toBe(false);
      expect(db.role()).toBe('ADMIN');
    });
  });

  describe('in production, on a server that already has the admin', () => {
    it('replaces the public password an earlier deploy left, and ends the sessions opened with it', async () => {
      const db = await database({ password: PUBLIC_PASSWORD, role: 'ADMIN' });

      await seedAdmin(db.prisma, production(STRONG));

      expect(await db.logsInWith(PUBLIC_PASSWORD)).toBe(false);
      expect(await db.logsInWith(STRONG)).toBe(true);
      expect(db.sessionsOf('admin-id')).toBe(0);
      expect(db.sessionsOf('someone-else')).toBe(1);
    });

    // Failing here would take a running site down: by the time the seed runs, compose has
    // already replaced the API container. So the account is closed and the deploy goes on.
    it.each([
      ['is missing', undefined],
      ['is still the placeholder', 'change-me-strong'],
    ])(
      'locks the public password out when SEED_ADMIN_PASSWORD %s, without failing the deploy',
      async (_what, password) => {
        const db = await database({ password: PUBLIC_PASSWORD, role: 'ADMIN' });

        const log = await seedAdmin(db.prisma, production(password));

        expect(await db.logsInWith(PUBLIC_PASSWORD)).toBe(false);
        expect(db.sessionsOf('admin-id')).toBe(0);
        expect(log).toMatch(/locked.*SEED_ADMIN_PASSWORD/s);
      },
    );

    it('goes on without an admin when the operator deleted the account and no password is usable', async () => {
      const db = await database({ password: 'x', role: 'ADMIN' });
      db.deleteAdmin();

      const log = await seedAdmin(db.prisma, production());

      expect(db.role()).toBeUndefined();
      expect(log).toMatch(/WARNING.*SEED_ADMIN_PASSWORD/s);
    });

    it('opens a locked admin again once a password is configured', async () => {
      const db = await database({ password: PUBLIC_PASSWORD, role: 'ADMIN' });
      await seedAdmin(db.prisma, production());

      await seedAdmin(db.prisma, production(STRONG));

      expect(await db.logsInWith(STRONG)).toBe(true);
      expect(db.role()).toBe('ADMIN');
    });

    it.each([
      ['with', STRONG],
      ['without', undefined],
    ])(
      'keeps what the operator changed (password, role, sessions), %s SEED_ADMIN_PASSWORD',
      async (_what, password) => {
        const db = await database({ password: 'sudah-diganti', role: 'AGENT' });

        await seedAdmin(db.prisma, production(password));

        expect(await db.logsInWith('sudah-diganti')).toBe(true);
        expect(db.role()).toBe('AGENT');
        expect(db.sessionsOf('admin-id')).toBe(1);
      },
    );

    it('does not promote an admin someone has demoted', async () => {
      const db = await database({ password: PUBLIC_PASSWORD, role: 'USER' });

      await seedAdmin(db.prisma, production(STRONG));

      expect(db.role()).toBe('USER');
    });
  });

  describe('in development', () => {
    it('needs no configuration: the documented password works', async () => {
      const db = await database();

      await seedAdmin(db.prisma, {});

      expect(await db.logsInWith(PUBLIC_PASSWORD)).toBe(true);
      expect(db.role()).toBe('ADMIN');
    });

    it('can run again without ending the developer’s session', async () => {
      const db = await database({ password: PUBLIC_PASSWORD, role: 'ADMIN' });

      await seedAdmin(db.prisma, {});

      expect(await db.logsInWith(PUBLIC_PASSWORD)).toBe(true);
      expect(db.sessionsOf('admin-id')).toBe(1);
    });
  });
});
