import { eq } from "drizzle-orm";
import { db, libraryRateLimits } from "@workspace/db";

export interface RateLimitDecision {
  allowed: boolean;
  retryAfterSeconds: number;
  remaining: number;
}

/**
 * Checks and records a rate-limited action atomically in PostgreSQL using row-level locks
 * so limits and cooldowns cannot be bypassed by concurrent bursts or serverless restarts.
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

  return db.transaction(async (tx) => {
    await tx
      .insert(libraryRateLimits)
      .values({
        key,
        count: 0,
        windowStart: now,
        lastAttemptAt: new Date(0),
      })
      .onConflictDoNothing({ target: libraryRateLimits.key });

    const [existing] = await tx
      .select()
      .from(libraryRateLimits)
      .where(eq(libraryRateLimits.key, key))
      .for("update")
      .limit(1);

    if (!existing || existing.count === 0) {
      await tx
        .update(libraryRateLimits)
        .set({
          count: 1,
          windowStart: now,
          lastAttemptAt: now,
        })
        .where(eq(libraryRateLimits.key, key));
      return { allowed: true, retryAfterSeconds: 0, remaining: Math.max(0, maxAttempts - 1) };
    }

    const windowElapsed = nowMs - existing.windowStart.getTime();
    if (windowElapsed >= windowMs) {
      await tx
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
    await tx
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
  });
}
