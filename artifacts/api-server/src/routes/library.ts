import { Router, type IRouter, type Request, type Response } from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { eq, and, gt, desc, isNull, or, sql, ne } from "drizzle-orm";
import { OAuth2Client } from "google-auth-library";
import { sendPasswordChangedEmail, sendPasswordResetEmail } from "../email.js";
import {
  generatePkcePair,
  hashOpaqueToken,
  hashOtpCode,
  hashPassword,
  hashResetToken,
  isPersonalGmailAddress,
  normalizeEmail,
  validatePasswordStrength,
  verifyGoogleIdentityToken,
  verifyOtpHash,
  verifyPassword,
} from "../lib/authSecurity.js";
import {
  getClientIp,
  getTrustedRequestOrigin,
  isAllowedOrigin,
  parsePositiveIntId,
  safeDecodeURIComponent,
} from "../lib/httpSecurity.js";
import { checkDbRateLimit } from "../lib/rateLimit.js";
import {
  createPresignedDownloadUrl,
  deleteObjectFromB2,
  isB2Configured,
  isB2ObjectKey,
} from "../lib/b2Storage.js";
import {
  db,
  pool,
  libraryBooks,
  libraryCategories,
  libraryStudyNotes,
  libraryUsers,
  libraryQuestions,
  libraryBorrowings,
  libraryBorrowingRequests,
  librarySessions,
  libraryPasswordResetOtps,
  libraryOAuthStates,
  libraryRateLimits,
} from "@workspace/db";
import {
  CreateBookBody,
  CreateBorrowingRequestBody,
  CreateCategoryBody,
  CreateStudyNoteBody,
  ListBooksQueryParams,
  ListStudyNotesQueryParams,
  LoginBody,
  RegisterBody,
  RejectBorrowingRequestBody,
  RejectStudyNoteBody,
} from "@workspace/api-zod";

type User = typeof libraryUsers.$inferSelect;
type Book = {
  id: number;
  title: string;
  author: string;
  type: "hardcopy" | "softcopy";
  category: string;
  language: string | null;
  description: string;
  isbn: string | null;
  publisher: string | null;
  year: number | null;
  coverUrl: string | null;
  fileUrl: string | null;
  available: number;
  total: number;
  featured: boolean;
};

const router: IRouter = Router();
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 90; // 90 days
const SESSION_REFRESH_THRESHOLD_MS = SESSION_TTL_MS / 2;
const OTP_EXPIRY_MS = 5 * 60 * 1000; // 5 minutes
const OTP_RESEND_COOLDOWN_MS = 60 * 1000; // 60 seconds
const RESET_TOKEN_EXPIRY_MS = 10 * 60 * 1000; // 10 minutes
const OAUTH_STATE_EXPIRY_MS = 10 * 60 * 1000; // 10 minutes
const OAUTH_LOGIN_CODE_EXPIRY_MS = 2 * 60 * 1000; // 2 minutes
const OAUTH_REGISTER_TICKET_EXPIRY_MS = 15 * 60 * 1000; // 15 minutes

export async function initializeLibraryData() {
  const isProd = process.env.VERCEL === "1" || process.env.NODE_ENV === "production";
  const allowDemoSeed = !isProd && process.env.DISABLE_DEV_SEED !== "true";

  if (allowDemoSeed) {
    const existingUsers = await db.select({ id: libraryUsers.id }).from(libraryUsers).limit(1);
    if (existingUsers.length === 0) {
      const seedAdminPassword =
        process.env.SEED_ADMIN_PASSWORD?.trim() || crypto.randomBytes(18).toString("hex");
      const seedMemberPassword =
        process.env.SEED_MEMBER_PASSWORD?.trim() || crypto.randomBytes(18).toString("hex");

      await db
        .insert(libraryUsers)
        .values([
          {
            name: "Library Administrator",
            email: "samakms77@gmail.com",
            role: "admin",
            department: "HU Fellowship",
            schoolYear: "Alumni",
            emailVerified: true,
            passwordHash: hashPassword(seedAdminPassword),
          },
          {
            name: "Fellowship Member",
            email: "member@example.com",
            role: "member",
            department: "Theology",
            schoolYear: "3rd year",
            phone: "+251911223344",
            emailVerified: true,
            passwordHash: hashPassword(seedMemberPassword),
          },
        ])
        .onConflictDoNothing({ target: libraryUsers.email });
    }
  }
  await db
    .insert(libraryCategories)
    .values([
      { name: "Bible Study" },
      { name: "Leadership" },
      { name: "Christian Living" },
      { name: "Other" },
    ])
    .onConflictDoNothing({ target: libraryCategories.name });

  await pool.query(`
    CREATE TABLE IF NOT EXISTS library_questions (
      id SERIAL PRIMARY KEY,
      member_id INTEGER REFERENCES library_users(id) ON DELETE CASCADE,
      member_name TEXT NOT NULL,
      member_email TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'Bible Study',
      question TEXT NOT NULL,
      details TEXT,
      answer TEXT,
      answered_by TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      answered_at TIMESTAMPTZ
    );
  `);
}

function publicUser(user: User) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    phone: user.phone,
    department: user.department,
    schoolYear: user.schoolYear,
    emailVerified: user.emailVerified,
  };
}

function publicBook(row: typeof libraryBooks.$inferSelect, includeFileRef = true): Book {
  return {
    ...row,
    fileUrl: includeFileRef ? row.fileUrl : null,
    available: row.available,
  };
}

function publicStudyNote(row: typeof libraryStudyNotes.$inferSelect, includeFileRef = true) {
  return {
    id: row.id,
    title: row.title,
    author: row.author,
    type: row.type,
    status: row.status,
    description: row.description,
    fileUrl: includeFileRef ? row.fileUrl : null,
    submittedAt: row.submittedAt.toISOString(),
  };
}

async function getBookById(id: number) {
  const [row] = await db
    .select()
    .from(libraryBooks)
    .where(eq(libraryBooks.id, id))
    .limit(1);
  return row ? publicBook(row) : undefined;
}

function extractSessionToken(req: Request): string | undefined {
  const cookieToken = req.cookies?.hu_session;
  if (typeof cookieToken === "string" && cookieToken.trim()) {
    return cookieToken.trim();
  }
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string") {
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (match?.[1]?.trim()) {
      return match[1].trim();
    }
  }
  return undefined;
}

function sessionCookieOptions(req: Request) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: isHttpsRequest(req),
    path: "/",
  };
}

function attachSessionCookie(req: Request, res: Response, token: string, expiresAt: Date): void {
  res.cookie("hu_session", token, {
    ...sessionCookieOptions(req),
    maxAge: SESSION_TTL_MS,
    expires: expiresAt,
  });
}

async function querySessionRow(token: string) {
  const tokenHash = hashOpaqueToken(token);
  const [row] = await db
    .select({
      user: libraryUsers,
      session: librarySessions,
    })
    .from(librarySessions)
    .innerJoin(libraryUsers, eq(libraryUsers.id, librarySessions.userId))
    .where(
      and(
        or(eq(librarySessions.token, tokenHash), eq(librarySessions.token, token)),
        gt(librarySessions.expiresAt, new Date()),
      ),
    )
    .limit(1);

  if (row && row.session.token === token && token !== tokenHash) {
    try {
      await db
        .update(librarySessions)
        .set({ token: tokenHash })
        .where(eq(librarySessions.token, token));
      row.session.token = tokenHash;
    } catch {
      // Non-fatal if transparent hash migration hits conflict or transient failure
    }
  }

  return row;
}

router.use(async (req: any, res, next) => {
  const token = extractSessionToken(req);
  if (!token) {
    req.user = undefined;
    return next();
  }

  const nowMs = Date.now();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const row = await querySessionRow(token);
      if (row?.user) {
        const expiresAtMs = row.session.expiresAt.getTime();
        req.user = row.user;
        req.sessionRecordKey = row.session.token;
        if (expiresAtMs - nowMs < SESSION_REFRESH_THRESHOLD_MS) {
          const nextExpires = new Date(nowMs + SESSION_TTL_MS);
          attachSessionCookie(req, res, token, nextExpires);
          try {
            await db
              .update(librarySessions)
              .set({ expiresAt: nextExpires })
              .where(eq(librarySessions.token, row.session.token));
          } catch {
            // Non-fatal if renewal write fails transiently
          }
        }
      } else {
        req.user = undefined;
      }
      req.authLookupError = false;
      return next();
    } catch (err) {
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        continue;
      }
      console.error("Session lookup error:", err);
      req.user = undefined;
      req.authLookupError = true;
    }
  }
  next();
});

function currentUser(req: any) {
  return req.user;
}

function requireUser(req: any, res: any) {
  if (req.authLookupError) {
    res.status(503).json({ error: "Session verification is temporarily unavailable. Please try again." });
    return undefined;
  }
  const user = currentUser(req);
  if (!user) {
    res.status(401).json({ error: "Please log in first." });
    return undefined;
  }
  return user;
}

export function getSessionUser(req: Request) {
  return currentUser(req);
}

function requireAdmin(req: any, res: any) {
  const user = requireUser(req, res);
  if (!user) return undefined;
  if (user.role !== "admin") {
    res.status(403).json({ error: "Administrator access is required." });
    return undefined;
  }
  return user;
}

function now() {
  return new Date().toISOString();
}

router.get("/auth/me", (req, res) => {
  if ((req as any).authLookupError) {
    return res.status(503).json({ error: "Session verification is temporarily unavailable. Please try again." });
  }
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: "Not authenticated." });
  return res.json(publicUser(user));
});

function isHttpsRequest(req: Request): boolean {
  if (req.secure) return true;
  const forwarded = req.get("x-forwarded-proto");
  return Boolean(forwarded && forwarded.split(",")[0]?.trim().toLowerCase() === "https");
}

async function createAndAttachSession(req: Request, res: Response, user: User): Promise<string> {
  const token = crypto.randomUUID();
  const tokenHash = hashOpaqueToken(token);
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await db.insert(librarySessions).values({
        token: tokenHash,
        userId: user.id,
        expiresAt,
      });
      break;
    } catch (err) {
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        continue;
      }
      console.error("Failed saving session to db:", err);
    }
  }

  attachSessionCookie(req, res, token, expiresAt);
  return token;
}

const DEFAULT_FRONTEND_ORIGIN = "https://hu-fellowship-library-theta.vercel.app";

function resolveAllowedFrontendOrigin(req: Request): string {
  const trustedReqOrigin = getTrustedRequestOrigin(req);
  const trustedHost = new URL(trustedReqOrigin).hostname;
  const fallback =
    trustedHost === "hu-fellowship-library-dhk3.vercel.app" ||
    trustedHost === "logoslibrary.vercel.app"
      ? process.env.APP_URL?.trim() || DEFAULT_FRONTEND_ORIGIN
      : trustedReqOrigin;

  const queryOrigin = typeof req.query.origin === "string" ? req.query.origin.trim() : "";
  const candidate =
    queryOrigin ||
    req.get("origin") ||
    (() => {
      const ref = req.get("referer");
      if (!ref) return "";
      try {
        return new URL(ref).origin;
      } catch {
        return "";
      }
    })();

  if (!candidate) return fallback;
  try {
    const parsedOrigin = new URL(candidate).origin;
    if (isAllowedOrigin(parsedOrigin)) {
      return parsedOrigin;
    }
  } catch {
    return fallback;
  }
  return fallback;
}

function getGoogleOAuthConfig(req: Request) {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim() || "";
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim() || "";
  const callbackUrl =
    process.env.GOOGLE_CALLBACK_URL?.trim() || `${getTrustedRequestOrigin(req)}/api/auth/google/callback`;
  return { clientId, clientSecret, callbackUrl };
}

async function resolveOrBindGoogleUser(identity: {
  sub: string;
  email: string;
  name: string;
}): Promise<{ user: User | null; conflictError?: string }> {
  const [bySub] = await db
    .select()
    .from(libraryUsers)
    .where(eq(libraryUsers.googleSub, identity.sub))
    .limit(1);

  if (bySub) {
    if (!bySub.emailVerified) {
      const [updated] = await db
        .update(libraryUsers)
        .set({ emailVerified: true })
        .where(eq(libraryUsers.id, bySub.id))
        .returning();
      return { user: updated ?? bySub };
    }
    return { user: bySub };
  }

  const [byEmail] = await db
    .select()
    .from(libraryUsers)
    .where(eq(libraryUsers.email, identity.email))
    .limit(1);

  if (byEmail) {
    if (byEmail.googleSub && byEmail.googleSub !== identity.sub) {
      return {
        user: null,
        conflictError: "This Gmail address is already linked to a different Google identity.",
      };
    }
    const [updated] = await db
      .update(libraryUsers)
      .set({
        googleSub: identity.sub,
        emailVerified: true,
      })
      .where(eq(libraryUsers.id, byEmail.id))
      .returning();
    return { user: updated ?? byEmail };
  }

  return { user: null };
}

router.get("/auth/providers", (_req, res) => {
  const googleConfigured = Boolean(
    process.env.GOOGLE_CLIENT_ID?.trim() && process.env.GOOGLE_CLIENT_SECRET?.trim(),
  );
  return res.json({ googleEnabled: googleConfigured });
});

router.post("/auth/login", async (req, res) => {
  const parsed = LoginBody.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Enter a valid email and password." });
  const email = normalizeEmail(parsed.data.email);
  const password = parsed.data.password;

  const clientIp = getClientIp(req);
  const ipLimit = await checkDbRateLimit({
    key: `login:ip:${clientIp}`,
    maxAttempts: 40,
    windowMs: 15 * 60 * 1000,
  });
  if (!ipLimit.allowed) {
    return res.status(429).json({
      error: `Too many sign-in attempts. Please wait ${ipLimit.retryAfterSeconds} seconds before trying again.`,
      retryAfterSeconds: ipLimit.retryAfterSeconds,
    });
  }

  const emailLimit = await checkDbRateLimit({
    key: `login:email:${email}`,
    maxAttempts: 10,
    windowMs: 15 * 60 * 1000,
  });
  if (!emailLimit.allowed) {
    return res.status(429).json({
      error: `Too many failed sign-in attempts for this account. Please wait ${emailLimit.retryAfterSeconds} seconds or use Forgot password.`,
      retryAfterSeconds: emailLimit.retryAfterSeconds,
    });
  }

  const [existing] = await db
    .select()
    .from(libraryUsers)
    .where(eq(libraryUsers.email, email))
    .limit(1);
  if (!existing) return res.status(401).json({ error: "Invalid email or password." });

  const { valid, needsRehash } = verifyPassword(password, existing.passwordHash);
  if (!valid) {
    return res.status(401).json({ error: "Invalid email or password." });
  }

  // Clear per-email failure counter once password succeeds so normal users are never locked out
  await db.delete(libraryRateLimits).where(eq(libraryRateLimits.key, `login:email:${email}`)).catch(() => undefined);

  if (needsRehash) {
    try {
      await db
        .update(libraryUsers)
        .set({ passwordHash: hashPassword(password) })
        .where(eq(libraryUsers.id, existing.id));
    } catch {
      // Non-fatal if transparent hash upgrade fails
    }
  }

  const token = await createAndAttachSession(req, res, existing);
  return res.json({ user: publicUser(existing), token });
});

async function handleGoogleOAuthStart(req: Request, res: Response) {
  const mode = req.query.mode === "register" ? "register" : "login";
  const frontendOrigin = resolveAllowedFrontendOrigin(req);
  const { clientId, clientSecret, callbackUrl } = getGoogleOAuthConfig(req);

  if (!clientId || !clientSecret) {
    const targetPath = mode === "register" ? "/register" : "/login";
    return res.redirect(
      `${frontendOrigin}${targetPath}?oauth_error=${encodeURIComponent(
        "Google OAuth is not configured yet on the server (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET missing).",
      )}`,
    );
  }

  const state = crypto.randomBytes(32).toString("hex");
  const nonce = crypto.randomBytes(32).toString("hex");
  const { codeVerifier, codeChallenge } = generatePkcePair();

  await db.insert(libraryOAuthStates).values({
    stateHash: hashOpaqueToken(state),
    kind: "oauth_state",
    nonce,
    codeVerifier,
    redirectOrigin: frontendOrigin,
    mode,
    expiresAt: new Date(Date.now() + OAUTH_STATE_EXPIRY_MS),
  });

  const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", callbackUrl);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", "openid email profile");
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("nonce", nonce);
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("prompt", "select_account");
  authUrl.searchParams.set("access_type", "online");

  return res.redirect(authUrl.toString());
}

router.get("/auth/google/start", handleGoogleOAuthStart);
router.get("/auth/google", handleGoogleOAuthStart);

router.get("/auth/google/callback", async (req, res) => {
  const fallbackOrigin = resolveAllowedFrontendOrigin(req);
  const rawState = typeof req.query.state === "string" ? req.query.state : "";
  const rawCode = typeof req.query.code === "string" ? req.query.code : "";
  const oauthError = typeof req.query.error === "string" ? req.query.error : "";

  const redirectError = (origin: string, mode: string | null | undefined, msg: string) => {
    const pathTarget = mode === "register" ? "/register" : "/login";
    return res.redirect(`${origin}${pathTarget}?oauth_error=${encodeURIComponent(msg)}`);
  };

  if (!rawState) {
    return redirectError(fallbackOrigin, "login", "Invalid Google authentication state. Please try again.");
  }

  const nowDate = new Date();
  const [stateRow] = await db
    .update(libraryOAuthStates)
    .set({ consumedAt: nowDate })
    .where(
      and(
        eq(libraryOAuthStates.stateHash, hashOpaqueToken(rawState)),
        eq(libraryOAuthStates.kind, "oauth_state"),
        isNull(libraryOAuthStates.consumedAt),
        gt(libraryOAuthStates.expiresAt, nowDate),
      ),
    )
    .returning();

  if (!stateRow) {
    return redirectError(
      fallbackOrigin,
      "login",
      "Your Google sign-in session expired or was already used. Please try again.",
    );
  }

  const frontendOrigin = stateRow.redirectOrigin || fallbackOrigin;
  const mode = stateRow.mode || "login";

  if (oauthError) {
    return redirectError(
      frontendOrigin,
      mode,
      oauthError === "access_denied"
        ? "Google sign-in was cancelled."
        : "Google sign-in could not be completed. Please try again.",
    );
  }

  if (!rawCode) {
    return redirectError(frontendOrigin, mode, "Google did not return an authorization code.");
  }

  const { clientId, clientSecret, callbackUrl } = getGoogleOAuthConfig(req);
  if (!clientId || !clientSecret) {
    return redirectError(frontendOrigin, mode, "Google OAuth is not configured on the server.");
  }

  try {
    const oauthClient = new OAuth2Client(clientId, clientSecret, callbackUrl);
    const { tokens } = await oauthClient.getToken({
      code: rawCode,
      codeVerifier: stateRow.codeVerifier || undefined,
      redirect_uri: callbackUrl,
    });

    if (!tokens.id_token) {
      return redirectError(frontendOrigin, mode, "Google did not return a verified identity token.");
    }

    const identity = await verifyGoogleIdentityToken(tokens.id_token, stateRow.nonce);
    const { user, conflictError } = await resolveOrBindGoogleUser(identity);

    if (conflictError) {
      return redirectError(frontendOrigin, mode, conflictError);
    }

    if (user) {
      const loginCode = crypto.randomBytes(32).toString("hex");
      await db.insert(libraryOAuthStates).values({
        stateHash: hashOpaqueToken(loginCode),
        kind: "oauth_login_code",
        userId: user.id,
        expiresAt: new Date(Date.now() + OAUTH_LOGIN_CODE_EXPIRY_MS),
      });
      return res.redirect(`${frontendOrigin}/auth/google/callback?code=${encodeURIComponent(loginCode)}`);
    }

    // New verified Gmail user: issue a short-lived registration ticket so profile details + password can be completed
    const registerTicket = crypto.randomBytes(32).toString("hex");
    await db.insert(libraryOAuthStates).values({
      stateHash: hashOpaqueToken(registerTicket),
      kind: "oauth_register_ticket",
      googleSub: identity.sub,
      googleEmail: identity.email,
      googleName: identity.name,
      expiresAt: new Date(Date.now() + OAUTH_REGISTER_TICKET_EXPIRY_MS),
    });

    return res.redirect(`${frontendOrigin}/register?googleTicket=${encodeURIComponent(registerTicket)}`);
  } catch (err: any) {
    const msg =
      typeof err?.message === "string" && err.message
        ? err.message
        : "Google authentication failed. Please use a verified personal @gmail.com account.";
    return redirectError(frontendOrigin, mode, msg);
  }
});

router.post("/auth/google/exchange", async (req, res) => {
  const ipLimit = await checkDbRateLimit({
    key: `oauth_exch:ip:${getClientIp(req)}`,
    maxAttempts: 30,
    windowMs: 15 * 60 * 1000,
  });
  if (!ipLimit.allowed) {
    return res.status(429).json({ error: "Too many sign-in attempts. Please try again shortly." });
  }

  const code = typeof req.body?.code === "string" ? req.body.code.trim() : "";
  if (!code) {
    return res.status(400).json({ error: "Missing Google login exchange code." });
  }

  const nowDate = new Date();
  const [ticketRow] = await db
    .update(libraryOAuthStates)
    .set({ consumedAt: nowDate })
    .where(
      and(
        eq(libraryOAuthStates.stateHash, hashOpaqueToken(code)),
        eq(libraryOAuthStates.kind, "oauth_login_code"),
        isNull(libraryOAuthStates.consumedAt),
        gt(libraryOAuthStates.expiresAt, nowDate),
      ),
    )
    .returning();

  if (!ticketRow?.userId) {
    return res.status(401).json({ error: "Google login link expired or invalid. Please sign in again." });
  }

  const [user] = await db
    .select()
    .from(libraryUsers)
    .where(eq(libraryUsers.id, ticketRow.userId))
    .limit(1);

  if (!user) {
    return res.status(401).json({ error: "Account not found." });
  }

  const token = await createAndAttachSession(req, res, user);
  return res.json({ user: publicUser(user), token });
});

router.get("/auth/google/register-ticket/:ticket", async (req, res) => {
  const ipLimit = await checkDbRateLimit({
    key: `oauth_tkt:ip:${getClientIp(req)}`,
    maxAttempts: 40,
    windowMs: 15 * 60 * 1000,
  });
  if (!ipLimit.allowed) {
    return res.status(429).json({ error: "Too many verification checks. Please wait a moment." });
  }

  const rawTicket = typeof req.params.ticket === "string" ? req.params.ticket.trim() : "";
  if (!rawTicket) {
    return res.status(400).json({ error: "Missing verification ticket." });
  }

  const [ticketRow] = await db
    .select()
    .from(libraryOAuthStates)
    .where(
      and(
        eq(libraryOAuthStates.stateHash, hashOpaqueToken(rawTicket)),
        eq(libraryOAuthStates.kind, "oauth_register_ticket"),
        isNull(libraryOAuthStates.consumedAt),
        gt(libraryOAuthStates.expiresAt, new Date()),
      ),
    )
    .limit(1);

  if (!ticketRow || !ticketRow.googleEmail || !ticketRow.googleSub) {
    return res.status(400).json({ error: "Google verification session expired. Please continue with Google again." });
  }

  return res.json({
    email: ticketRow.googleEmail,
    name: ticketRow.googleName || "",
    emailVerified: true,
  });
});

router.post("/auth/register", async (req, res) => {
  const ipLimit = await checkDbRateLimit({
    key: `reg:ip:${getClientIp(req)}`,
    maxAttempts: 20,
    windowMs: 15 * 60 * 1000,
  });
  if (!ipLimit.allowed) {
    return res.status(429).json({ error: "Too many registration attempts. Please try again later." });
  }

  const parsed = RegisterBody.safeParse(req.body);
  if (!parsed.success) {
    const errorDetails = parsed.error.issues
      .map((i: { path: ReadonlyArray<PropertyKey>; message: string }) => `${i.path.join(".")}: ${i.message}`)
      .join(", ");
    return res.status(400).json({ error: `Please complete all required fields. (${errorDetails})` });
  }

  const { googleTicket, credential } = parsed.data;
  const name = parsed.data.name.trim();
  const phone = parsed.data.phone.trim();
  const department = parsed.data.department.trim();
  const schoolYear = parsed.data.schoolYear.trim();
  const password = parsed.data.password;

  if (
    name.length < 2 ||
    name.length > 100 ||
    phone.length < 7 ||
    phone.length > 20 ||
    department.length < 2 ||
    department.length > 30 ||
    schoolYear.length < 1 ||
    schoolYear.length > 20 ||
    password.length > 128
  ) {
    return res.status(400).json({ error: "Please ensure all registration fields have valid lengths." });
  }

  // Validate form fields before checking or consuming the single-use Google verification ticket
  if (!/^09\d{8}$/.test(phone)) {
    return res.status(400).json({
      error: "Phone number must start with 09 and be exactly 10 digits (e.g. 0987654321).",
    });
  }

  const yearNumbers = schoolYear.match(/\d+/g);
  const yearNum = yearNumbers && yearNumbers.length === 1 ? Number(yearNumbers[0]) : NaN;
  if (isNaN(yearNum) || yearNum < 1 || yearNum > 8) {
    return res.status(400).json({
      error: "School year must be in the range of 1 to 8 (e.g. Year 1 - Year 8).",
    });
  }

  if (department.length > 30) {
    return res.status(400).json({ error: "Department name must be at most 30 characters." });
  }

  const basicStrengthError = validatePasswordStrength(password);
  if (basicStrengthError) {
    return res.status(400).json({ error: basicStrengthError });
  }

  // Never trust an email address submitted by the frontend: identity must come from verified Google OAuth
  let verifiedSub = "";
  let verifiedEmail = "";
  let pendingTicketId: number | null = null;
  const nowDate = new Date();

  if (googleTicket) {
    const [ticketRow] = await db
      .select()
      .from(libraryOAuthStates)
      .where(
        and(
          eq(libraryOAuthStates.stateHash, hashOpaqueToken(googleTicket)),
          eq(libraryOAuthStates.kind, "oauth_register_ticket"),
          isNull(libraryOAuthStates.consumedAt),
          gt(libraryOAuthStates.expiresAt, nowDate),
        ),
      )
      .limit(1);

    if (!ticketRow?.googleSub || !ticketRow.googleEmail) {
      return res.status(400).json({
        error: "Your Google verification expired or was already used. Please click Continue with Google again.",
      });
    }
    pendingTicketId = ticketRow.id;
    verifiedSub = ticketRow.googleSub;
    verifiedEmail = normalizeEmail(ticketRow.googleEmail);
  } else if (credential) {
    try {
      const identity = await verifyGoogleIdentityToken(credential);
      verifiedSub = identity.sub;
      verifiedEmail = identity.email;
    } catch (err: any) {
      return res.status(401).json({
        error: err?.message || "Invalid Google identity token.",
      });
    }
  } else {
    return res.status(400).json({
      error: "Registration requires Google verification. Please use Continue with Google with your @gmail.com account.",
    });
  }

  if (!isPersonalGmailAddress(verifiedEmail)) {
    return res.status(400).json({
      error: "Only verified personal Gmail addresses (@gmail.com) are allowed to register.",
    });
  }

  const strengthError = validatePasswordStrength(password, verifiedEmail);
  if (strengthError) {
    return res.status(400).json({ error: strengthError });
  }

  const [existing] = await db
    .select({ id: libraryUsers.id })
    .from(libraryUsers)
    .where(or(eq(libraryUsers.googleSub, verifiedSub), eq(libraryUsers.email, verifiedEmail)))
    .limit(1);

  if (existing) {
    return res.status(409).json({
      error: "This Gmail account is already registered. Please sign in or use Forgot Password.",
    });
  }

  if (pendingTicketId !== null) {
    const [consumed] = await db
      .update(libraryOAuthStates)
      .set({ consumedAt: new Date() })
      .where(and(eq(libraryOAuthStates.id, pendingTicketId), isNull(libraryOAuthStates.consumedAt)))
      .returning({ id: libraryOAuthStates.id });

    if (!consumed) {
      return res.status(400).json({
        error: "Your Google verification expired or was already used. Please click Continue with Google again.",
      });
    }
  }

  const [member] = await db
    .insert(libraryUsers)
    .values({
      name,
      email: verifiedEmail,
      googleSub: verifiedSub,
      role: "member",
      phone,
      department,
      schoolYear,
      emailVerified: true,
      passwordHash: hashPassword(password),
    })
    .onConflictDoNothing()
    .returning();

  if (!member) {
    return res.status(409).json({
      error: "This Gmail account is already registered. Please sign in or use Forgot Password.",
    });
  }

  const token = await createAndAttachSession(req, res, member);
  return res.status(201).json({ user: publicUser(member), token });
});

router.post("/auth/google", async (req, res) => {
  const ipLimit = await checkDbRateLimit({
    key: `oauth_tok:ip:${getClientIp(req)}`,
    maxAttempts: 30,
    windowMs: 15 * 60 * 1000,
  });
  if (!ipLimit.allowed) {
    return res.status(429).json({ error: "Too many Google authentication requests. Please try again shortly." });
  }

  const credential = typeof req.body?.credential === "string" ? req.body.credential.trim() : "";
  if (!credential) {
    return res.status(400).json({ error: "Missing Google identity credential." });
  }

  let identity;
  try {
    identity = await verifyGoogleIdentityToken(credential);
  } catch (err: any) {
    return res.status(401).json({ error: err?.message || "Invalid or expired Google token." });
  }

  const { user, conflictError } = await resolveOrBindGoogleUser(identity);
  if (conflictError) {
    return res.status(409).json({ error: conflictError });
  }

  if (!user) {
    const registerTicket = crypto.randomBytes(32).toString("hex");
    await db.insert(libraryOAuthStates).values({
      stateHash: hashOpaqueToken(registerTicket),
      kind: "oauth_register_ticket",
      googleSub: identity.sub,
      googleEmail: identity.email,
      googleName: identity.name,
      expiresAt: new Date(Date.now() + OAUTH_REGISTER_TICKET_EXPIRY_MS),
    });

    return res.status(200).json({
      needsRegistration: true,
      googleTicket: registerTicket,
      email: identity.email,
      name: identity.name,
    });
  }

  const token = await createAndAttachSession(req, res, user);
  return res.json({
    user: publicUser(user),
    token,
    message: `Successfully authenticated with Google as ${identity.email}`,
  });
});

router.post("/auth/request-password-reset", async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  if (!isPersonalGmailAddress(email)) {
    return res.status(400).json({
      error: "Please enter a valid personal Gmail address (@gmail.com).",
    });
  }

  const clientIp = getClientIp(req);

  // IP-level rate limit: max 10 requests per 15 minutes
  const ipLimit = await checkDbRateLimit({
    key: `otp_req:ip:${clientIp}`,
    maxAttempts: 10,
    windowMs: 15 * 60 * 1000,
  });
  if (!ipLimit.allowed) {
    return res.status(429).json({
      error: `Too many password recovery requests. Please wait ${ipLimit.retryAfterSeconds} seconds before trying again.`,
      retryAfterSeconds: ipLimit.retryAfterSeconds,
    });
  }

  // Email-level rate limit + 60s resend cooldown
  const emailLimit = await checkDbRateLimit({
    key: `otp_req:email:${email}`,
    maxAttempts: 5,
    windowMs: 15 * 60 * 1000,
    cooldownMs: OTP_RESEND_COOLDOWN_MS,
  });
  if (!emailLimit.allowed) {
    return res.status(429).json({
      error: `Please wait ${emailLimit.retryAfterSeconds} seconds before requesting another verification code.`,
      retryAfterSeconds: emailLimit.retryAfterSeconds,
    });
  }

  // Strictly lookup existing account — never create a new user from password recovery
  const [user] = await db
    .select({ id: libraryUsers.id, name: libraryUsers.name, email: libraryUsers.email })
    .from(libraryUsers)
    .where(eq(libraryUsers.email, email))
    .limit(1);

  if (!user) {
    return res.status(200).json({
      message:
        "If an account exists for this Gmail address, a 6-digit verification code has been sent to your inbox.",
      expiresInMinutes: 5,
      cooldownSeconds: 60,
    });
  }

  const nowDate = new Date();
  // Invalidate any previous unused OTP records for this member
  await db
    .update(libraryPasswordResetOtps)
    .set({ usedAt: nowDate })
    .where(and(eq(libraryPasswordResetOtps.userId, user.id), isNull(libraryPasswordResetOtps.usedAt)));

  const code = crypto.randomInt(100000, 1000000).toString();
  const codeSalt = crypto.randomBytes(16).toString("hex");
  const codeHash = hashOtpCode(user.id, user.email, codeSalt, code);
  const expiresAt = new Date(nowDate.getTime() + OTP_EXPIRY_MS);

  const [otpRecord] = await db
    .insert(libraryPasswordResetOtps)
    .values({
      userId: user.id,
      email: user.email,
      codeHash,
      codeSalt,
      attempts: 0,
      maxAttempts: 5,
      expiresAt,
      requestedIp: clientIp,
    })
    .returning({ id: libraryPasswordResetOtps.id });

  const sendRes = await sendPasswordResetEmail({
    to: user.email,
    name: user.name,
    code,
    expiresInMinutes: 5,
  });

  if (!sendRes.sent) {
    // Do not keep an undelivered OTP active and never fake email delivery
    await db
      .update(libraryPasswordResetOtps)
      .set({ usedAt: new Date() })
      .where(eq(libraryPasswordResetOtps.id, otpRecord.id));
    return res.status(502).json({
      error: "We could not send the verification email right now. Please try again later or contact support.",
    });
  }

  return res.status(200).json({
    message: `A 6-digit verification code has been sent to ${user.email}. It expires in 5 minutes.`,
    emailDelivered: true,
    expiresInMinutes: 5,
    cooldownSeconds: 60,
  });
});

router.post("/auth/verify-reset-otp", async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const code = typeof req.body?.code === "string" ? req.body.code.trim() : "";

  if (!isPersonalGmailAddress(email) || !/^\d{6}$/.test(code)) {
    return res.status(400).json({
      error: "Enter your registered @gmail.com address and the 6-digit verification code.",
    });
  }

  const clientIp = getClientIp(req);
  const ipLimit = await checkDbRateLimit({
    key: `otp_verify:ip:${clientIp}`,
    maxAttempts: 20,
    windowMs: 15 * 60 * 1000,
  });
  if (!ipLimit.allowed) {
    return res.status(429).json({
      error: `Too many verification attempts. Please wait ${ipLimit.retryAfterSeconds} seconds.`,
      retryAfterSeconds: ipLimit.retryAfterSeconds,
    });
  }

  const nowDate = new Date();
  const outcome = await db.transaction(async (tx) => {
    const [otpRow] = await tx
      .select()
      .from(libraryPasswordResetOtps)
      .where(
        and(
          eq(libraryPasswordResetOtps.email, email),
          isNull(libraryPasswordResetOtps.usedAt),
          isNull(libraryPasswordResetOtps.verifiedAt),
        ),
      )
      .orderBy(desc(libraryPasswordResetOtps.id))
      .for("update")
      .limit(1);

    if (!otpRow) {
      return { status: 400 as const, body: { error: "Verification code is invalid or expired." } };
    }

    if (otpRow.expiresAt.getTime() <= nowDate.getTime()) {
      await tx
        .update(libraryPasswordResetOtps)
        .set({ usedAt: nowDate })
        .where(eq(libraryPasswordResetOtps.id, otpRow.id));
      return {
        status: 400 as const,
        body: { error: "This verification code has expired. Please request a new code." },
      };
    }

    if (otpRow.attempts >= otpRow.maxAttempts) {
      await tx
        .update(libraryPasswordResetOtps)
        .set({ usedAt: nowDate })
        .where(eq(libraryPasswordResetOtps.id, otpRow.id));
      return {
        status: 429 as const,
        body: { error: "Maximum verification attempts exceeded. Please request a new code." },
      };
    }

    const isMatch = verifyOtpHash(otpRow.userId, email, otpRow.codeSalt, code, otpRow.codeHash);
    if (!isMatch) {
      const nextAttempts = otpRow.attempts + 1;
      const exhausted = nextAttempts >= otpRow.maxAttempts;
      await tx
        .update(libraryPasswordResetOtps)
        .set({
          attempts: nextAttempts,
          ...(exhausted ? { usedAt: nowDate } : {}),
        })
        .where(eq(libraryPasswordResetOtps.id, otpRow.id));

      if (exhausted) {
        return {
          status: 429 as const,
          body: { error: "Too many incorrect codes entered. Please request a new verification code." },
        };
      }
      const remainingAttempts = otpRow.maxAttempts - nextAttempts;
      return {
        status: 400 as const,
        body: {
          error: `Invalid verification code. ${remainingAttempts} attempt${remainingAttempts === 1 ? "" : "s"} remaining.`,
        },
      };
    }

    const resetToken = crypto.randomBytes(32).toString("hex");
    const resetTokenHash = hashResetToken(resetToken);
    const resetTokenExpiresAt = new Date(nowDate.getTime() + RESET_TOKEN_EXPIRY_MS);

    await tx
      .update(libraryPasswordResetOtps)
      .set({
        verifiedAt: nowDate,
        resetTokenHash,
        resetTokenExpiresAt,
      })
      .where(eq(libraryPasswordResetOtps.id, otpRow.id));

    return {
      status: 200 as const,
      body: {
        verified: true,
        resetToken,
        message: "Verification code confirmed. You can now set a new password.",
      },
    };
  });

  return res.status(outcome.status).json(outcome.body);
});

router.post("/auth/reset-password", async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const resetToken = typeof req.body?.resetToken === "string" ? req.body.resetToken.trim() : "";
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  const confirmPassword =
    typeof req.body?.confirmPassword === "string" ? req.body.confirmPassword : password;

  if (!isPersonalGmailAddress(email) || !resetToken) {
    return res.status(400).json({
      error: "Please verify your 6-digit Gmail OTP code before resetting your password.",
    });
  }

  if (password !== confirmPassword) {
    return res.status(400).json({ error: "Password and confirmation password do not match." });
  }

  const strengthError = validatePasswordStrength(password, email);
  if (strengthError) {
    return res.status(400).json({ error: strengthError });
  }

  const nowDate = new Date();
  const tokenHash = hashResetToken(resetToken);

  const [consumedOtp] = await db
    .update(libraryPasswordResetOtps)
    .set({ usedAt: nowDate })
    .where(
      and(
        eq(libraryPasswordResetOtps.email, email),
        eq(libraryPasswordResetOtps.resetTokenHash, tokenHash),
        isNull(libraryPasswordResetOtps.usedAt),
        gt(libraryPasswordResetOtps.resetTokenExpiresAt, nowDate),
      ),
    )
    .returning();

  if (!consumedOtp || !consumedOtp.verifiedAt) {
    return res.status(400).json({
      error: "Your verification session is invalid or has expired. Please request a new code.",
    });
  }

  const [updatedUser] = await db
    .update(libraryUsers)
    .set({
      passwordHash: hashPassword(password),
      emailVerified: true,
    })
    .where(eq(libraryUsers.id, consumedOtp.userId))
    .returning();

  if (!updatedUser) {
    return res.status(404).json({ error: "Account not found." });
  }

  // Revoke all existing sessions for this user across all devices
  await db.delete(librarySessions).where(eq(librarySessions.userId, updatedUser.id));

  // Notify member via email (non-blocking if notification fails, but awaited cleanly for serverless)
  await sendPasswordChangedEmail({
    to: updatedUser.email,
    name: updatedUser.name,
  }).catch(() => undefined);

  return res.json({
    message: "Your password has been reset. You can now sign in with your new password.",
  });
});

router.post("/auth/change-password", async (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;

  const limit = await checkDbRateLimit({
    key: `chgpwd:user:${user.id}`,
    maxAttempts: 10,
    windowMs: 15 * 60 * 1000,
  });
  if (!limit.allowed) {
    return res.status(429).json({
      error: `Too many password change attempts. Please wait ${limit.retryAfterSeconds} seconds.`,
    });
  }

  const currentPassword =
    typeof req.body?.currentPassword === "string" ? req.body.currentPassword : "";
  const newPassword = typeof req.body?.newPassword === "string" ? req.body.newPassword : "";

  const [dbUser] = await db
    .select()
    .from(libraryUsers)
    .where(eq(libraryUsers.id, user.id))
    .limit(1);

  if (!dbUser) {
    return res.status(404).json({ error: "User not found." });
  }

  const strengthError = validatePasswordStrength(newPassword, dbUser.email);
  if (strengthError) {
    return res.status(400).json({ error: strengthError });
  }

  if (!currentPassword) {
    return res.status(400).json({ error: "Enter your current password." });
  }

  const { valid } = verifyPassword(currentPassword, dbUser.passwordHash);
  if (!valid) {
    return res.status(400).json({ error: "Current password does not match our records." });
  }

  const newHash = hashPassword(newPassword);
  await db
    .update(libraryUsers)
    .set({ passwordHash: newHash })
    .where(eq(libraryUsers.id, user.id));

  // Revoke other active sessions if any, keeping current session intact
  const currentToken = extractSessionToken(req);
  const currentSessionKey = (req as any).sessionRecordKey || (currentToken ? hashOpaqueToken(currentToken) : null);
  if (currentSessionKey) {
    await db
      .delete(librarySessions)
      .where(and(eq(librarySessions.userId, user.id), ne(librarySessions.token, currentSessionKey)));
  } else {
    await db.delete(librarySessions).where(eq(librarySessions.userId, user.id));
  }

  await sendPasswordChangedEmail({
    to: dbUser.email,
    name: dbUser.name,
  }).catch(() => undefined);

  user.passwordHash = newHash;
  return res.json({ message: "Password updated successfully." });
});

router.post("/auth/logout", async (req, res) => {
  const token = extractSessionToken(req);
  if (token) {
    const tokenHash = hashOpaqueToken(token);
    try {
      await db
        .delete(librarySessions)
        .where(or(eq(librarySessions.token, tokenHash), eq(librarySessions.token, token)));
    } catch {}
  }
  res.clearCookie("hu_session", sessionCookieOptions(req));
  return res.status(204).send();
});

const LOCAL_UPLOADS_DIR = path.resolve(process.cwd(), "uploads");
const LEGACY_LOCAL_ASSET_RE = /^\/?(?:api\/storage\/)?uploads\/file\/([a-zA-Z0-9_-]{4,80})\/([^/?#\\]+)$/;

function isAllowedStoredAssetRef(ref?: string | null): boolean {
  if (!ref) return true;
  if (typeof ref !== "string" || ref.length > 500 || ref.includes("..")) return false;
  if (isB2ObjectKey(ref)) return true;
  return LEGACY_LOCAL_ASSET_RE.test(ref);
}

async function deleteStoredFile(fileRef?: string | null): Promise<void> {
  if (!fileRef) return;
  if (isB2ObjectKey(fileRef)) {
    await deleteObjectFromB2(fileRef);
    return;
  }
  try {
    const match = fileRef.match(LEGACY_LOCAL_ASSET_RE);
    if (match?.[1]) {
      const fileDir = path.resolve(LOCAL_UPLOADS_DIR, match[1]);
      if (fileDir.startsWith(LOCAL_UPLOADS_DIR + path.sep) && fs.existsSync(fileDir)) {
        fs.rmSync(fileDir, { recursive: true, force: true });
      }
    }
  } catch (err) {
    console.warn("Failed to delete local stored file:", err);
  }
}

async function serveStoredObject({
  req,
  res,
  fileRef,
  download,
  asJson = false,
  fallbackFilename,
}: {
  req: Request;
  res: Response;
  fileRef: string;
  download: boolean;
  asJson?: boolean;
  fallbackFilename?: string;
}) {
  const wantsJson = asJson || req.query.format === "json";

  if (isB2ObjectKey(fileRef)) {
    if (!isB2Configured()) {
      return res.status(503).json({ error: "Backblaze B2 storage is not configured." });
    }
    const signed = await createPresignedDownloadUrl(fileRef, {
      expiresInSeconds: 300,
      download,
      filename: fallbackFilename,
    });
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    if (wantsJson) {
      return res.json(signed);
    }
    return res.redirect(302, signed.url);
  }

  const match = fileRef.match(LEGACY_LOCAL_ASSET_RE);
  if (!match?.[1] || !match?.[2]) {
    return res.status(404).json({ error: "Stored file could not be resolved." });
  }
  const fileId = match[1].replace(/[^a-zA-Z0-9_-]/g, "");
  const decodedRaw = safeDecodeURIComponent(match[2]);
  if (!decodedRaw) {
    return res.status(400).json({ error: "Invalid stored filename." });
  }
  const decoded = path.basename(decodedRaw);
  const targetPath = path.resolve(LOCAL_UPLOADS_DIR, fileId, decoded);
  if (!fileId || !decoded || !targetPath.startsWith(LOCAL_UPLOADS_DIR + path.sep) || !fs.existsSync(targetPath)) {
    return res.status(404).json({ error: "File not found." });
  }
  if (wantsJson) {
    const legacyUrl = `/api/storage/uploads/file/${fileId}/${encodeURIComponent(decoded)}${download ? "?download=1" : ""}`;
    return res.json({ url: legacyUrl, expiresIn: null, objectKey: null, filename: decoded });
  }
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (download) {
    return res.download(targetPath, decoded);
  }
  res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(decoded)}"`);
  return res.sendFile(targetPath);
}

async function ensureCategoryExists(rawName: string): Promise<string> {
  const name = rawName.trim();
  const existingCategories = await db
    .select({ name: libraryCategories.name })
    .from(libraryCategories);
  const existing = existingCategories.find(
    (item) => item.name.trim().toLocaleLowerCase() === name.toLocaleLowerCase(),
  );
  if (existing) return existing.name;

  await db
    .insert(libraryCategories)
    .values({ name })
    .onConflictDoNothing({ target: libraryCategories.name });
  return name;
}

router.get("/books", async (req, res) => {
  const parsed = ListBooksQueryParams.safeParse(req.query);
  const query = parsed.success ? parsed.data : { search: "", category: "", language: "", type: "all" as const };
  const search = (query.search ?? "").toLowerCase();
  const requestedCategory = (query.category ?? "").trim().toLocaleLowerCase();
  const requestedLanguage = (query.language ?? "").trim().toLocaleLowerCase();
  const isAuthed = Boolean(currentUser(req));
  const rows = await db.select().from(libraryBooks);
  const filtered = rows.map((row) => publicBook(row, isAuthed)).filter((book) => {
    const matchesSearch =
      !search ||
      `${book.title} ${book.author} ${book.category} ${book.language ?? ""}`.toLowerCase().includes(search);
    const matchesCategory = !requestedCategory || book.category.trim().toLocaleLowerCase() === requestedCategory;
    const matchesLanguage =
      !requestedLanguage || (book.language ?? "").trim().toLocaleLowerCase() === requestedLanguage;
    const matchesType = query.type === "all" || book.type === query.type;
    return matchesSearch && matchesCategory && matchesLanguage && matchesType;
  });
  return res.json(filtered);
});

router.get("/books/:id", async (req, res) => {
  const id = parsePositiveIntId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid book ID." });
  const isAuthed = Boolean(currentUser(req));
  const book = await getBookById(id);
  if (!book) return res.status(404).json({ error: "Book not found." });
  return res.json({ ...book, fileUrl: isAuthed ? book.fileUrl : null });
});

/**
 * GET /books/:id/cover
 * Serves book cover thumbnails via short-lived Backblaze B2 presigned URL (or legacy local fallback).
 */
router.get("/books/:id/cover", async (req, res) => {
  const id = parsePositiveIntId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid book ID." });
  const book = await getBookById(id);
  if (!book || !book.coverUrl) {
    return res.status(404).json({ error: "Book cover not found." });
  }
  try {
    return await serveStoredObject({
      req,
      res,
      fileRef: book.coverUrl,
      download: false,
    });
  } catch (err) {
    req.log.error({ err }, "Failed to serve book cover");
    return res.status(500).json({ error: "Failed to load book cover." });
  }
});

/**
 * GET /books/:id/file
 * Authorized-only endpoint for reading or downloading softcopy book PDFs via temporary B2 presigned URLs.
 */
router.get("/books/:id/file", async (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;

  const id = parsePositiveIntId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid book ID." });
  const book = await getBookById(id);
  if (!book || !book.fileUrl) {
    return res.status(404).json({ error: "Book file not found." });
  }

  const isDownload = req.query.download === "1" || req.query.download === "true";
  try {
    return await serveStoredObject({
      req,
      res,
      fileRef: book.fileUrl,
      download: isDownload,
    });
  } catch (err) {
    req.log.error({ err }, "Failed to generate book access URL");
    return res.status(500).json({ error: "Failed to access book file." });
  }
});

/**
 * GET /books/:id/download-url
 * Returns a JSON payload containing a temporary presigned download URL for authorized members/admins.
 */
router.get("/books/:id/download-url", async (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;

  const id = parsePositiveIntId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid book ID." });
  const book = await getBookById(id);
  if (!book || !book.fileUrl) {
    return res.status(404).json({ error: "Book file not found." });
  }

  const isDownload = req.query.download !== "0" && req.query.download !== "false";
  try {
    return await serveStoredObject({
      req,
      res,
      fileRef: book.fileUrl,
      download: isDownload,
      asJson: true,
    });
  } catch (err) {
    req.log.error({ err }, "Failed to generate presigned download URL");
    return res.status(500).json({ error: "Failed to generate temporary download URL." });
  }
});

router.post("/books", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const parsed = CreateBookBody.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Complete the required book fields." });
  const rawCategory = parsed.data.category.trim();
  if (rawCategory.length < 2 || rawCategory.length > 80) {
    return res.status(400).json({ error: "Enter a category name between 2 and 80 characters." });
  }
  if (!isAllowedStoredAssetRef(parsed.data.coverUrl) || !isAllowedStoredAssetRef(parsed.data.fileUrl)) {
    return res.status(400).json({ error: "Invalid stored file reference." });
  }
  if (parsed.data.total < 0 || parsed.data.total > 10000) {
    return res.status(400).json({ error: "Total copies must be between 0 and 10,000." });
  }
  const category = await ensureCategoryExists(rawCategory);
  const rawLanguage = parsed.data.language?.trim() || "";
  if (rawLanguage.length > 40) {
    return res.status(400).json({ error: "Language name must be 40 characters or fewer." });
  }
  const language = rawLanguage || null;
  const fileUrl = parsed.data.type === "softcopy" ? (parsed.data.fileUrl ?? null) : null;
  const [row] = await db
    .insert(libraryBooks)
    .values({
      ...parsed.data,
      category,
      language,
      isbn: parsed.data.isbn ?? null,
      publisher: parsed.data.publisher ?? null,
      year: parsed.data.year ?? null,
      coverUrl: parsed.data.coverUrl ?? null,
      fileUrl,
      available: parsed.data.total,
      featured: parsed.data.featured ?? false,
    })
    .returning();
  const book = publicBook(row);
  return res.status(201).json(book);
});

router.put("/books/:id", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const id = parsePositiveIntId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid book ID." });
  const existing = await getBookById(id);
  if (!existing) return res.status(404).json({ error: "Book not found." });
  const parsed = CreateBookBody.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Complete the required book fields." });
  const rawCategory = parsed.data.category.trim();
  if (rawCategory.length < 2 || rawCategory.length > 80) {
    return res.status(400).json({ error: "Enter a category name between 2 and 80 characters." });
  }
  if (!isAllowedStoredAssetRef(parsed.data.coverUrl) || !isAllowedStoredAssetRef(parsed.data.fileUrl)) {
    return res.status(400).json({ error: "Invalid stored file reference." });
  }
  if (parsed.data.total < 0 || parsed.data.total > 10000) {
    return res.status(400).json({ error: "Total copies must be between 0 and 10,000." });
  }
  const category = await ensureCategoryExists(rawCategory);
  const rawLanguage = parsed.data.language?.trim() || "";
  if (rawLanguage.length > 40) {
    return res.status(400).json({ error: "Language name must be 40 characters or fewer." });
  }
  const language = rawLanguage || null;
  const available = typeof req.body?.available === "number"
    ? Math.max(0, Math.min(parsed.data.total, Math.floor(req.body.available)))
    : Math.min(existing.available, parsed.data.total);
  const nextCoverUrl = parsed.data.coverUrl ?? null;
  const nextFileUrl = parsed.data.type === "softcopy" ? (parsed.data.fileUrl ?? null) : null;

  const [row] = await db
    .update(libraryBooks)
    .set({
      ...parsed.data,
      category,
      language,
      isbn: parsed.data.isbn ?? null,
      publisher: parsed.data.publisher ?? null,
      year: parsed.data.year ?? null,
      coverUrl: nextCoverUrl,
      fileUrl: nextFileUrl,
      available,
      featured: parsed.data.featured ?? false,
    })
    .where(eq(libraryBooks.id, id))
    .returning();

  if (existing.coverUrl && existing.coverUrl !== nextCoverUrl) {
    await deleteStoredFile(existing.coverUrl);
  }
  if (existing.fileUrl && existing.fileUrl !== nextFileUrl) {
    await deleteStoredFile(existing.fileUrl);
  }

  return res.json(publicBook(row));
});

router.put("/books/:id/availability", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const id = parsePositiveIntId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid book ID." });
  const existing = await getBookById(id);
  if (!existing) return res.status(404).json({ error: "Book not found." });
  const rawAvail = req.body?.available;
  if (typeof rawAvail !== "number" || !Number.isFinite(rawAvail)) {
    return res.status(400).json({ error: "Available copies must be a valid number." });
  }
  const newAvailable = Math.max(0, Math.min(existing.total, Math.floor(rawAvail)));
  const [row] = await db
    .update(libraryBooks)
    .set({ available: newAvailable })
    .where(eq(libraryBooks.id, id))
    .returning();
  return res.json(publicBook(row));
});

router.delete("/books/:id", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const id = parsePositiveIntId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid book ID." });
  const [book] = await db
    .select()
    .from(libraryBooks)
    .where(eq(libraryBooks.id, id))
    .limit(1);
  if (!book) return res.status(404).json({ error: "Book not found." });

  await Promise.all([
    deleteStoredFile(book.coverUrl),
    deleteStoredFile(book.fileUrl),
  ]);

  await db
    .delete(libraryBooks)
    .where(eq(libraryBooks.id, id));

  return res.status(204).send();
});

router.get("/categories", async (_req, res) => {
  const bookRows = await db.select({ category: libraryBooks.category }).from(libraryBooks);
  const existingCategoryRows = await db.select().from(libraryCategories);
  const knownLower = new Set(
    existingCategoryRows.map((c) => c.name.trim().toLocaleLowerCase()),
  );

  let insertedMissing = false;
  for (const book of bookRows) {
    const trimmed = book.category?.trim();
    if (trimmed && trimmed.length >= 2 && !knownLower.has(trimmed.toLocaleLowerCase())) {
      knownLower.add(trimmed.toLocaleLowerCase());
      await db
        .insert(libraryCategories)
        .values({ name: trimmed })
        .onConflictDoNothing({ target: libraryCategories.name });
      insertedMissing = true;
    }
  }

  const categoryRows = insertedMissing
    ? await db.select().from(libraryCategories)
    : existingCategoryRows;

  const counts = new Map<string, number>();
  for (const book of bookRows) {
    const key = book.category?.trim().toLocaleLowerCase();
    if (key) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }

  const result = categoryRows
    .map((category) => ({
      ...category,
      bookCount: counts.get(category.name.trim().toLocaleLowerCase()) ?? 0,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  return res.json(result);
});

router.post("/categories", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const parsed = CreateCategoryBody.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Enter a category name." });
  const name = parsed.data.name.trim();
  if (name.length < 2) return res.status(400).json({ error: "Enter a category name with at least two characters." });
  const existingCategories = await db
    .select({ name: libraryCategories.name })
    .from(libraryCategories);
  if (existingCategories.some((item) => item.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
    return res.status(409).json({ error: "A category with that name already exists." });
  }
  const [category] = await db
    .insert(libraryCategories)
    .values({ name })
    .onConflictDoNothing({ target: libraryCategories.name })
    .returning();
  if (!category) return res.status(409).json({ error: "This category already exists." });
  const bookRows = await db
    .select({ id: libraryBooks.id })
    .from(libraryBooks)
    .where(eq(libraryBooks.category, name));
  return res.status(201).json({ ...category, bookCount: bookRows.length });
});

router.get("/borrowing-requests", async (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  const rows = await db.select().from(libraryBorrowingRequests);
  const allBooks = await db.select().from(libraryBooks);
  const bookMap = new Map(allBooks.map((b) => [b.id, publicBook(b)]));

  const mapped = rows.map((r) => ({
    id: r.id,
    book: bookMap.get(r.bookId) || { id: r.bookId, title: "Book #" + r.bookId, author: "Unknown", available: 1, total: 1, type: "hardcopy" as const },
    member: { id: r.memberId, name: r.memberName, email: r.memberEmail, role: "member" },
    status: r.status as "pending" | "approved" | "rejected",
    requestedAt: r.requestedAt ? new Date(r.requestedAt).toISOString() : now(),
    rejectionReason: r.rejectionReason ?? null,
  }));

  const filtered = user.role === "admin"
    ? mapped
    : mapped.filter((item) => item.member.id === user.id);
  return res.json(filtered.sort((a, b) => b.id - a.id));
});

router.post("/borrowing-requests", async (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  const parsed = CreateBorrowingRequestBody.safeParse(req.body);
  if (!parsed.success || !parsePositiveIntId(parsed.data.bookId)) {
    return res.status(400).json({ error: "Select a book to borrow." });
  }

  const outcome = await db.transaction(async (tx) => {
    const [bookRow] = await tx
      .select()
      .from(libraryBooks)
      .where(eq(libraryBooks.id, parsed.data.bookId))
      .limit(1);

    if (!bookRow) {
      return { status: 404 as const, body: { error: "Book not found." } };
    }
    if (bookRow.type !== "hardcopy") {
      return { status: 409 as const, body: { error: "This book is not currently available." } };
    }

    const [updatedBook] = await tx
      .update(libraryBooks)
      .set({ available: sql`${libraryBooks.available} - 1` })
      .where(and(eq(libraryBooks.id, bookRow.id), gt(libraryBooks.available, 0)))
      .returning();

    if (!updatedBook) {
      return { status: 409 as const, body: { error: "This book is not currently available." } };
    }

    const [created] = await tx
      .insert(libraryBorrowingRequests)
      .values({
        bookId: updatedBook.id,
        memberId: user.id,
        memberName: user.name,
        memberEmail: user.email,
        status: "pending",
        rejectionReason: null,
      })
      .returning();

    return {
      status: 201 as const,
      body: {
        id: created.id,
        book: publicBook(updatedBook),
        member: publicUser(user),
        status: "pending" as const,
        requestedAt: created.requestedAt ? new Date(created.requestedAt).toISOString() : now(),
        rejectionReason: null,
      },
    };
  });

  return res.status(outcome.status).json(outcome.body);
});

router.put("/borrowing-requests/:id/approve", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const id = parsePositiveIntId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid request ID." });

  const rawDays = req.body?.days;
  const days = (typeof rawDays === "number" && rawDays > 0)
    ? Math.min(365, Math.floor(rawDays))
    : (Number(rawDays) > 0 ? Math.min(365, Math.floor(Number(rawDays))) : 14);

  const outcome = await db.transaction(async (tx) => {
    const [requestRow] = await tx
      .update(libraryBorrowingRequests)
      .set({ status: "approved" })
      .where(and(eq(libraryBorrowingRequests.id, id), eq(libraryBorrowingRequests.status, "pending")))
      .returning();

    if (!requestRow) {
      const [exists] = await tx
        .select({ id: libraryBorrowingRequests.id })
        .from(libraryBorrowingRequests)
        .where(eq(libraryBorrowingRequests.id, id))
        .limit(1);
      return exists
        ? { status: 409 as const, body: { error: "This request has already been processed." } }
        : { status: 404 as const, body: { error: "Borrowing request not found." } };
    }

    const due = new Date();
    due.setDate(due.getDate() + days);
    const dueDateStr = due.toISOString().slice(0, 10);

    const [borrowingRow] = await tx
      .insert(libraryBorrowings)
      .values({
        bookId: requestRow.bookId,
        memberId: requestRow.memberId,
        memberName: requestRow.memberName,
        memberEmail: requestRow.memberEmail,
        dueDate: dueDateStr,
        loanDays: days,
        status: "borrowed",
        borrowedAt: new Date(),
        returnedAt: null,
      })
      .returning();

    const [bookRow] = await tx
      .select()
      .from(libraryBooks)
      .where(eq(libraryBooks.id, requestRow.bookId))
      .limit(1);

    return {
      status: 200 as const,
      body: {
        id: requestRow.id,
        book: bookRow ? publicBook(bookRow) : { id: requestRow.bookId, title: "Book #" + requestRow.bookId },
        member: { id: requestRow.memberId, name: requestRow.memberName, email: requestRow.memberEmail },
        status: "approved",
        loanDays: days,
        dueDate: dueDateStr,
        borrowingId: borrowingRow.id,
      },
    };
  });

  return res.status(outcome.status).json(outcome.body);
});

async function cancelOrDeleteBorrowingRequest(req: Request, res: Response, asJson: boolean) {
  const user = requireUser(req, res);
  if (!user) return;
  const id = parsePositiveIntId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid request ID." });

  const outcome = await db.transaction(async (tx) => {
    const [requestRow] = await tx
      .select()
      .from(libraryBorrowingRequests)
      .where(eq(libraryBorrowingRequests.id, id))
      .for("update")
      .limit(1);

    if (!requestRow) return { status: 404 as const, body: { error: "Borrowing request not found." } };
    if (user.role !== "admin" && requestRow.memberId !== user.id) {
      return { status: 403 as const, body: { error: "You cannot cancel another member's request." } };
    }

    if (requestRow.status === "pending") {
      await tx
        .update(libraryBooks)
        .set({ available: sql`LEAST(${libraryBooks.total}, ${libraryBooks.available} + 1)` })
        .where(eq(libraryBooks.id, requestRow.bookId));
    }

    await tx.delete(libraryBorrowingRequests).where(eq(libraryBorrowingRequests.id, id));
    return { status: (asJson ? 200 : 204) as 200 | 204, body: asJson ? { message: "Borrowing request cancelled successfully." } : null };
  });

  if (outcome.status === 204) return res.status(204).send();
  return res.status(outcome.status).json(outcome.body);
}

router.delete("/borrowing-requests/:id", async (req, res) => cancelOrDeleteBorrowingRequest(req, res, false));
router.put("/borrowing-requests/:id/cancel", async (req, res) => cancelOrDeleteBorrowingRequest(req, res, true));

router.put("/borrowing-requests/:id/reject", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const id = parsePositiveIntId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid request ID." });

  const parsed = RejectBorrowingRequestBody.safeParse(req.body ?? {});
  const reason = parsed.success ? (parsed.data.reason ?? null) : null;

  const outcome = await db.transaction(async (tx) => {
    const [requestRow] = await tx
      .update(libraryBorrowingRequests)
      .set({ status: "rejected", rejectionReason: reason })
      .where(and(eq(libraryBorrowingRequests.id, id), eq(libraryBorrowingRequests.status, "pending")))
      .returning();

    if (!requestRow) {
      const [exists] = await tx
        .select({ id: libraryBorrowingRequests.id })
        .from(libraryBorrowingRequests)
        .where(eq(libraryBorrowingRequests.id, id))
        .limit(1);
      return exists
        ? { status: 409 as const, body: { error: "This request has already been processed." } }
        : { status: 404 as const, body: { error: "Borrowing request not found." } };
    }

    await tx
      .update(libraryBooks)
      .set({ available: sql`LEAST(${libraryBooks.total}, ${libraryBooks.available} + 1)` })
      .where(eq(libraryBooks.id, requestRow.bookId));

    return { status: 200 as const, body: { id, status: "rejected", rejectionReason: reason } };
  });

  return res.status(outcome.status).json(outcome.body);
});

router.get("/borrowings", async (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  const rows = await db.select().from(libraryBorrowings);
  const allBooks = await db.select().from(libraryBooks);
  const bookMap = new Map(allBooks.map((b) => [b.id, publicBook(b)]));

  const mapped = rows.map((b) => ({
    id: b.id,
    book: bookMap.get(b.bookId) || { id: b.bookId, title: "Book #" + b.bookId, author: "Unknown", available: 1, total: 1, type: "hardcopy" as const, category: "General", description: "" },
    member: { id: b.memberId, name: b.memberName, email: b.memberEmail },
    dueDate: b.dueDate,
    loanDays: b.loanDays,
    status: b.status as "borrowed" | "returned" | "return_pending",
    borrowedAt: b.borrowedAt ? new Date(b.borrowedAt).toISOString() : now(),
    returnedAt: b.returnedAt ? new Date(b.returnedAt).toISOString() : null,
  }));

  const filtered = user.role === "admin"
    ? mapped
    : mapped.filter((item) => item.member.id === user.id);
  return res.json(filtered.sort((a, b) => b.id - a.id));
});

router.put("/borrowings/:id/return", async (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  const id = parsePositiveIntId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid borrowing ID." });

  const outcome = await db.transaction(async (tx) => {
    const [borrowing] = await tx
      .select()
      .from(libraryBorrowings)
      .where(eq(libraryBorrowings.id, id))
      .for("update")
      .limit(1);

    if (!borrowing) return { status: 404 as const, body: { error: "Borrowing record not found." } };
    if (user.role !== "admin" && borrowing.memberId !== user.id) {
      return { status: 403 as const, body: { error: "Unauthorized." } };
    }
    if (borrowing.status === "returned") {
      return { status: 400 as const, body: { error: "This book has already been returned." } };
    }

    if (user.role === "admin") {
      const returnDate = new Date();
      await tx.update(libraryBorrowings).set({ status: "returned", returnedAt: returnDate }).where(eq(libraryBorrowings.id, id));
      await tx
        .update(libraryBooks)
        .set({ available: sql`LEAST(${libraryBooks.total}, ${libraryBooks.available} + 1)` })
        .where(eq(libraryBooks.id, borrowing.bookId));
      return {
        status: 200 as const,
        body: { message: "Book return confirmed and availability updated.", status: "returned", returnedAt: returnDate.toISOString() },
      };
    }

    await tx.update(libraryBorrowings).set({ status: "return_pending" }).where(eq(libraryBorrowings.id, id));
    return {
      status: 200 as const,
      body: { message: "Return requested. Waiting for steward confirmation.", status: "return_pending" },
    };
  });

  return res.status(outcome.status).json(outcome.body);
});

router.put("/borrowings/:id/confirm-return", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const id = parsePositiveIntId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid borrowing ID." });

  const outcome = await db.transaction(async (tx) => {
    const returnDate = new Date();
    const [borrowing] = await tx
      .update(libraryBorrowings)
      .set({ status: "returned", returnedAt: returnDate })
      .where(and(eq(libraryBorrowings.id, id), ne(libraryBorrowings.status, "returned")))
      .returning();

    if (!borrowing) {
      const [exists] = await tx
        .select({ id: libraryBorrowings.id })
        .from(libraryBorrowings)
        .where(eq(libraryBorrowings.id, id))
        .limit(1);
      return exists
        ? { status: 400 as const, body: { error: "This book has already been returned." } }
        : { status: 404 as const, body: { error: "Borrowing record not found." } };
    }

    await tx
      .update(libraryBooks)
      .set({ available: sql`LEAST(${libraryBooks.total}, ${libraryBooks.available} + 1)` })
      .where(eq(libraryBooks.id, borrowing.bookId));

    return {
      status: 200 as const,
      body: { message: "Book return confirmed and availability updated.", status: "returned", returnedAt: returnDate.toISOString() },
    };
  });

  return res.status(outcome.status).json(outcome.body);
});

router.get("/study-notes", async (req, res) => {
  const parsed = ListStudyNotesQueryParams.safeParse(req.query);
  const search = parsed.success ? (parsed.data.search ?? "").toLowerCase() : "";
  const user = currentUser(req);
  const rows = await db.select().from(libraryStudyNotes);
  const notes = rows.map((row) => publicStudyNote(row, Boolean(user)));
  return res.json(
    notes.filter(
      (note) =>
        (user?.role === "admin" || note.status === "approved") &&
        (!search ||
          `${note.title} ${note.author}`.toLowerCase().includes(search)),
    ),
  );
});

async function loadAuthorizedStudyNote(req: Request, res: Response) {
  const user = requireUser(req, res);
  if (!user) return undefined;

  const id = parsePositiveIntId(req.params.id);
  if (!id) {
    res.status(400).json({ error: "Invalid study note ID." });
    return undefined;
  }
  const [note] = await db
    .select()
    .from(libraryStudyNotes)
    .where(eq(libraryStudyNotes.id, id))
    .limit(1);
  if (!note || !note.fileUrl) {
    res.status(404).json({ error: "Study note file not found." });
    return undefined;
  }

  if (note.status !== "approved" && user.role !== "admin" && note.authorUserId !== user.id) {
    res.status(403).json({ error: "You are not authorized to access this study note." });
    return undefined;
  }

  return note;
}

/**
 * GET /study-notes/:id/file
 * Authorized-only endpoint for viewing or downloading study notes via temporary B2 presigned URLs.
 */
router.get("/study-notes/:id/file", async (req, res) => {
  const note = await loadAuthorizedStudyNote(req, res);
  if (!note?.fileUrl) return;

  const isDownload = req.query.download === "1" || req.query.download === "true";
  try {
    return await serveStoredObject({
      req,
      res,
      fileRef: note.fileUrl,
      download: isDownload,
    });
  } catch (err) {
    req.log.error({ err }, "Failed to access study note file");
    return res.status(500).json({ error: "Failed to access study note file." });
  }
});

/**
 * GET /study-notes/:id/download-url
 * Returns a JSON payload containing a temporary presigned URL for reading or downloading an authorized study note.
 */
router.get("/study-notes/:id/download-url", async (req, res) => {
  const note = await loadAuthorizedStudyNote(req, res);
  if (!note?.fileUrl) return;

  const isDownload = req.query.download !== "0" && req.query.download !== "false";
  try {
    return await serveStoredObject({
      req,
      res,
      fileRef: note.fileUrl,
      download: isDownload,
      asJson: true,
    });
  } catch (err) {
    req.log.error({ err }, "Failed to generate study note access URL");
    return res.status(500).json({ error: "Failed to generate temporary download URL." });
  }
});

router.post("/study-notes", async (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  const parsed = CreateStudyNoteBody.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Complete the note title and description." });

  // Only administrators can add summer study notes; members can only submit personal study notes
  if (user.role !== "admin" && parsed.data.type === "summer") {
    return res.status(403).json({ error: "Only administrators can publish summer study notes. Members can upload personal study notes." });
  }
  if (!isAllowedStoredAssetRef(parsed.data.fileUrl)) {
    return res.status(400).json({ error: "Invalid study note file reference." });
  }

  const noteType = user.role === "admin" ? parsed.data.type : "personal";

  const [note] = await db
    .insert(libraryStudyNotes)
    .values({
      title: parsed.data.title,
      description: parsed.data.description,
      type: noteType,
      author: user.name,
      authorUserId: user.id,
      status: user.role === "admin" ? "approved" : "pending",
      fileUrl: parsed.data.fileUrl ?? null,
    })
    .returning();
  return res.status(201).json(publicStudyNote(note));
});

router.put("/study-notes/:id/approve", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const id = parsePositiveIntId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid study note ID." });
  const [note] = await db
    .update(libraryStudyNotes)
    .set({ status: "approved" })
    .where(eq(libraryStudyNotes.id, id))
    .returning();
  if (!note) return res.status(404).json({ error: "Study note not found." });
  return res.json(publicStudyNote(note));
});

router.put("/study-notes/:id/reject", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const id = parsePositiveIntId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid study note ID." });
  const [existing] = await db
    .select()
    .from(libraryStudyNotes)
    .where(eq(libraryStudyNotes.id, id))
    .limit(1);
  if (!existing) return res.status(404).json({ error: "Study note not found." });
  const parsed = RejectStudyNoteBody.safeParse(req.body ?? {});
  const description =
    parsed.success && parsed.data.reason
      ? `${existing.description}\n\nRejection reason: ${parsed.data.reason}`
      : existing.description;
  const [note] = await db
    .update(libraryStudyNotes)
    .set({ status: "rejected", description })
    .where(eq(libraryStudyNotes.id, id))
    .returning();
  return res.json(publicStudyNote(note));
});

const handleDeleteStudyNote = async (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  const id = parsePositiveIntId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid study note ID." });
  const [existing] = await db
    .select()
    .from(libraryStudyNotes)
    .where(eq(libraryStudyNotes.id, id))
    .limit(1);
  if (!existing) return res.status(404).json({ error: "Study note not found." });

  await deleteStoredFile(existing.fileUrl);

  await db
    .delete(libraryStudyNotes)
    .where(eq(libraryStudyNotes.id, id));

  return res.status(204).send();
};

router.delete("/study-notes/:id", handleDeleteStudyNote);
router.delete("/study-notes/:id/reject", handleDeleteStudyNote);

// Questions & Answers (Fellowship Bible & Spiritual Q&A)
router.get("/questions", async (req, res) => {
  const user = currentUser(req);
  try {
    const rows = await db
      .select()
      .from(libraryQuestions)
      .orderBy(libraryQuestions.createdAt);

    const filtered = rows.filter((q) => {
      if (user?.role === "admin") return true;
      if (q.status === "answered") return true;
      if (user && q.memberId === user.id) return true;
      return false;
    });

    return res.json(
      filtered.map((q) => ({
        id: q.id,
        memberId: q.memberId,
        memberName: q.memberName,
        category: q.category,
        question: q.question,
        details: q.details,
        answer: q.answer,
        answeredBy: q.answeredBy,
        status: q.status,
        createdAt: q.createdAt.toISOString(),
        answeredAt: q.answeredAt ? q.answeredAt.toISOString() : null,
      }))
    );
  } catch (error) {
    return res.json([]);
  }
});

router.post("/questions", async (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;

  const limit = await checkDbRateLimit({
    key: `question:user:${user.id}`,
    maxAttempts: 15,
    windowMs: 15 * 60 * 1000,
  });
  if (!limit.allowed) {
    return res.status(429).json({
      error: `Too many questions submitted recently. Please wait ${limit.retryAfterSeconds} seconds.`,
    });
  }

  const { question, details, category } = req.body ?? {};
  const cleanQuestion = typeof question === "string" ? question.trim() : "";
  const cleanDetails = typeof details === "string" ? details.trim() : "";
  const cleanCategory = typeof category === "string" && category.trim() ? category.trim() : "Bible Study";
  if (cleanQuestion.length < 5 || cleanQuestion.length > 500) {
    return res.status(400).json({ error: "Please enter a question between 5 and 500 characters." });
  }
  if (cleanDetails.length > 2000) {
    return res.status(400).json({ error: "Details must be 2000 characters or fewer." });
  }
  if (cleanCategory.length < 2 || cleanCategory.length > 80) {
    return res.status(400).json({ error: "Category name must be between 2 and 80 characters." });
  }

  const [created] = await db
    .insert(libraryQuestions)
    .values({
      memberId: user.id,
      memberName: user.name,
      memberEmail: user.email,
      category: cleanCategory,
      question: cleanQuestion,
      details: cleanDetails || null,
      status: "pending",
    })
    .returning();

  return res.status(201).json({
    id: created.id,
    memberId: created.memberId,
    memberName: created.memberName,
    category: created.category,
    question: created.question,
    details: created.details,
    answer: created.answer,
    answeredBy: created.answeredBy,
    status: created.status,
    createdAt: created.createdAt.toISOString(),
    answeredAt: null,
  });
});

router.put("/questions/:id/reply", async (req, res) => {
  const user = requireAdmin(req, res);
  if (!user) return;

  const id = parsePositiveIntId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid question ID." });
  const { answer } = req.body ?? {};
  const cleanAnswer = typeof answer === "string" ? answer.trim() : "";
  if (cleanAnswer.length < 2 || cleanAnswer.length > 5000) {
    return res.status(400).json({ error: "Please write an answer between 2 and 5000 characters." });
  }

  const [updated] = await db
    .update(libraryQuestions)
    .set({
      answer: cleanAnswer,
      answeredBy: user.name,
      status: "answered",
      answeredAt: new Date(),
    })
    .where(eq(libraryQuestions.id, id))
    .returning();

  if (!updated) return res.status(404).json({ error: "Question not found." });

  return res.json({
    id: updated.id,
    memberId: updated.memberId,
    memberName: updated.memberName,
    category: updated.category,
    question: updated.question,
    details: updated.details,
    answer: updated.answer,
    answeredBy: updated.answeredBy,
    status: updated.status,
    createdAt: updated.createdAt.toISOString(),
    answeredAt: updated.answeredAt ? updated.answeredAt.toISOString() : null,
  });
});

router.delete("/questions/:id", async (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;

  const id = parsePositiveIntId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid question ID." });
  const [existing] = await db.select().from(libraryQuestions).where(eq(libraryQuestions.id, id)).limit(1);
  if (!existing) return res.status(404).json({ error: "Question not found." });

  if (user.role !== "admin" && existing.memberId !== user.id) {
    return res.status(403).json({ error: "You can only delete your own questions." });
  }

  await db.delete(libraryQuestions).where(eq(libraryQuestions.id, id));
  return res.status(204).send();
});

router.get("/dashboard/summary", async (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  const [bookRows, approvedNotes, activeBorrowings, pendingRequests] = await Promise.all([
    db.select({ id: libraryBooks.id }).from(libraryBooks),
    db
      .select({ id: libraryStudyNotes.id })
      .from(libraryStudyNotes)
      .where(eq(libraryStudyNotes.status, "approved")),
    db
      .select({ id: libraryBorrowings.id })
      .from(libraryBorrowings)
      .where(eq(libraryBorrowings.status, "borrowed")),
    db
      .select({ id: libraryBorrowingRequests.id })
      .from(libraryBorrowingRequests)
      .where(eq(libraryBorrowingRequests.status, "pending")),
  ]);
  if (user.role !== "admin") {
    return res.json({
      books: bookRows.length,
      studyNotes: approvedNotes.length,
      activeBorrowings: 0,
      pendingRequests: 0,
    });
  }
  return res.json({
    books: bookRows.length,
    studyNotes: approvedNotes.length,
    activeBorrowings: activeBorrowings.length,
    pendingRequests: pendingRequests.length,
  });
});

export default router;