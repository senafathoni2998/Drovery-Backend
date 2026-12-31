import type { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcrypt';

export const ADMIN_EMAIL = 'admin@drovery.com';

// Printed in the docs of public repositories, so anyone can know it. Local development only.
const PUBLIC_PASSWORD = 'admin123';

// Stored instead of a hash: no password matches it, and the next seed knows to set a new one.
// DEPLOY.md uses this value to reset the password by hand, so change both together.
const LOCKED = 'locked-by-seed';

const MIN_LENGTH = 12;

/** The password configured for the admin, or the reason there is none to use. */
function configuredPassword(env: NodeJS.ProcessEnv): {
  password?: string;
  problem?: string;
} {
  const password = env.SEED_ADMIN_PASSWORD;
  if (env.NODE_ENV !== 'production') {
    return { password: password || PUBLIC_PASSWORD };
  }

  const rule = `In production the password of ${ADMIN_EMAIL} must be your own, at least ${MIN_LENGTH} characters (generate one: openssl rand -hex 16). See DEPLOY.md.`;
  if (!password) {
    return {
      problem: `SEED_ADMIN_PASSWORD is not set for this job. If .env has it, the compose files are older than this image: run git pull. ${rule}`,
    };
  }
  if (password.length < MIN_LENGTH || /change-?me/i.test(password)) {
    return { problem: `SEED_ADMIN_PASSWORD is too weak. ${rule}` };
  }
  return { password };
}

/**
 * Makes sure the operator account exists. Runs on every deploy, so it may only ever fill a
 * gap: once the account is there, its password and role belong to the operator.
 *
 * The exception is an account that still has the public password, which earlier versions of
 * this seed gave to every deployment. It never survives a production run: the password is
 * replaced by the configured one or, when there is none, the account is locked until there is.
 * Either way its sessions end, because whoever knew the password may already be logged in.
 *
 * A missing password only throws on a new server. On one that is in use, compose has already
 * replaced the API container by now, so a failing seed would leave the site down.
 *
 * Returns the line to log.
 */
export async function seedAdmin(
  prisma: PrismaClient,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const { password, problem } = configuredPassword(env);
  const admin = await prisma.user.findUnique({ where: { email: ADMIN_EMAIL } });

  if (!admin) {
    if (!password) {
      if ((await prisma.user.count()) === 0) throw new Error(problem);
      return `WARNING: there is no ${ADMIN_EMAIL}, and none was created. ${problem}`;
    }
    await prisma.user.create({
      data: {
        email: ADMIN_EMAIL,
        name: 'Drovery Admin',
        passwordHash: await bcrypt.hash(password, 12),
        role: 'ADMIN',
        emailVerified: true,
        emailVerifiedAt: new Date(),
      },
    });
    return `Created admin: ${ADMIN_EMAIL}`;
  }

  const needsPassword =
    admin.passwordHash === LOCKED ||
    (await bcrypt.compare(PUBLIC_PASSWORD, admin.passwordHash));
  if (!needsPassword || password === PUBLIC_PASSWORD) {
    return `Admin ${ADMIN_EMAIL} exists (role ${admin.role}): password and role left as they are`;
  }

  const passwordHash = password ? await bcrypt.hash(password, 12) : LOCKED;
  await prisma.$transaction([
    prisma.user.update({ where: { id: admin.id }, data: { passwordHash } }),
    prisma.refreshToken.deleteMany({ where: { userId: admin.id } }),
  ]);
  return password
    ? `Admin ${ADMIN_EMAIL}: password was public or locked, now set to SEED_ADMIN_PASSWORD; its sessions ended`
    : `WARNING: ${ADMIN_EMAIL} is locked, because its password was public. ${problem} Fix this and deploy again to get back in.`;
}
