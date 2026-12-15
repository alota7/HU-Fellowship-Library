import { eq } from "drizzle-orm";
import { db, libraryRateLimits } from "@workspace/db";

export interface RateLimitDecision {
  allowed: boolean;
  retryAfterSeconds: number;
  remaining: number;
}

/**
 * Checks and records a rate-limited action in PostgreSQL so limits hold across
 * Vercel serverless function invocations and cold starts.
 */
export async function checkDbRateLimit({
  key,
  maxAttempts,
  windowMs,
  cooldownMs = 0,
}: {
  key: string;
  maxAttempts: number;
  windowMs: number;
  cooldownMs?: number;
}): Promise<RateLimitDecision> {
  const now = new Date();
  const nowMs = now.getTime();

  const [existing] = await db
    .select()
    .from(libraryRateLimits)
    .where(eq(libraryRateLimits.key, key))
    .limit(1);

  if (!existing) {
    await db
      .insert(libraryRateLimits)
      .values({
        key,
        count: 1,
        windowStart: now,
        lastAttemptAt: now,
      })
      .onConflictDoUpdate({
        target: libraryRateLimits.key,
        set: {
          count: 1,
          windowStart: now,
          lastAttemptAt: now,
        },
      });
    return { allowed: true, retryAfterSeconds: 0, remaining: Math.max(0, maxAttempts - 1) };
  }

  const windowElapsed = nowMs - existing.windowStart.getTime();
  if (windowElapsed >= windowMs) {
    await db
      .update(libraryRateLimits)
      .set({
        count: 1,
        windowStart: now,
        lastAttemptAt: now,
      })
      .where(eq(libraryRateLimits.key, key));
    return { allowed: true, retryAfterSeconds: 0, remaining: Math.max(0, maxAttempts - 1) };
  }

  if (cooldownMs > 0) {
    const sinceLast = nowMs - existing.lastAttemptAt.getTime();
    if (sinceLast < cooldownMs) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((cooldownMs - sinceLast) / 1000)),
        remaining: Math.max(0, maxAttempts - existing.count),
      };
    }
  }

  if (existing.count >= maxAttempts) {
    const remainingWindowMs = windowMs - windowElapsed;
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil(remainingWindowMs / 1000)),
      remaining: 0,
    };
  }

  const nextCount = existing.count + 1;
  await db
    .update(libraryRateLimits)
    .set({
      count: nextCount,
      lastAttemptAt: now,
    })
    .where(eq(libraryRateLimits.key, key));

  return {
    allowed: true,
    retryAfterSeconds: 0,
    remaining: Math.max(0, maxAttempts - nextCount),
  };
}
