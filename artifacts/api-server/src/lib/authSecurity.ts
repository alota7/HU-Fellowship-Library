import crypto from "node:crypto";
import { OAuth2Client } from "google-auth-library";

const LEGACY_SCRYPT_SALT = "hu-fellowship-admin-2026";
const PERSONAL_GMAIL_LOCAL_RE = /^[a-z0-9](?:[a-z0-9.+_-]{0,62}[a-z0-9])?$/;

export function normalizeEmail(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

/**
 * Strictly accepts only personal @gmail.com addresses.
 * Rejects Yahoo, Outlook, university domains, subdomains, and fake Gmail-looking domains.
 */
export function isPersonalGmailAddress(rawEmail: string): boolean {
  const email = normalizeEmail(rawEmail);
  const parts = email.split("@");
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  if (domain !== "gmail.com") return false;
  if (!local || local.length > 64) return false;
  if (local.includes("..")) return false;
  return PERSONAL_GMAIL_LOCAL_RE.test(local);
}

/**
 * Validates password strength for registration and password resets.
 */
export function validatePasswordStrength(password: string, email?: string): string | null {
  if (typeof password !== "string" || password.length < 8) {
    return "Password must be at least 8 characters long.";
  }
  if (password.length > 128) {
    return "Password must be 128 characters or fewer.";
  }
  if (!/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/[0-9]/.test(password)) {
    return "Password must include at least one uppercase letter, one lowercase letter, and one number.";
  }
  if (email) {
    const local = email.split("@")[0]?.toLowerCase() || "";
    if (local.length >= 4 && password.toLowerCase() === local) {
      return "Password cannot be identical to your Gmail username.";
    }
  }
  return null;
}

/**
 * Hashes a password with a unique per-user random salt using scrypt.
 */
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `scrypt$${salt}$${derived}`;
}

/**
 * Verifies a password against both salted (`scrypt$salt$hash`) and legacy static-salt hashes
 * using constant-time comparison.
 */
export function verifyPassword(
  password: string,
  storedHash: string,
): { valid: boolean; needsRehash: boolean } {
  if (!storedHash || typeof password !== "string" || password.length === 0 || password.length > 1024) {
    return { valid: false, needsRehash: false };
  }

  if (storedHash.startsWith("scrypt$")) {
    const parts = storedHash.split("$");
    if (parts.length !== 3) return { valid: false, needsRehash: false };
    const [, salt, expectedHex] = parts;
    if (!salt || !expectedHex) return { valid: false, needsRehash: false };
    const derived = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(expectedHex, "hex");
    if (derived.length !== expected.length) return { valid: false, needsRehash: false };
    return {
      valid: crypto.timingSafeEqual(derived, expected),
      needsRehash: false,
    };
  }

  // Legacy format: 128-char hex scrypt with static salt (preserved for existing DB users)
  const derivedLegacy = crypto.scryptSync(password, LEGACY_SCRYPT_SALT, 64);
  const expectedLegacy = Buffer.from(storedHash, "hex");
  if (derivedLegacy.length !== expectedLegacy.length) {
    return { valid: false, needsRehash: false };
  }
  const valid = crypto.timingSafeEqual(derivedLegacy, expectedLegacy);
  return { valid, needsRehash: valid };
}

function isProductionRuntime(): boolean {
  return process.env.VERCEL === "1" || process.env.NODE_ENV === "production";
}

let warnedMissingOtpSecret = false;
let warnedMissingResetSecret = false;

function deriveRuntimeFallbackSecret(purpose: string): string {
  const deploymentEntropy =
    process.env.GOOGLE_CLIENT_SECRET?.trim() ||
    process.env.B2_APPLICATION_KEY?.trim() ||
    process.env.DATABASE_URL?.trim();

  if (deploymentEntropy) {
    return crypto
      .createHmac("sha256", `logos-library:${purpose}`)
      .update(deploymentEntropy)
      .digest("hex");
  }

  if (isProductionRuntime()) {
    throw new Error(`Server misconfiguration: ${purpose} or SESSION_SECRET must be configured.`);
  }
  return `dev-only-${purpose}-change-in-production`;
}

function getOtpSecret(): string {
  const secret =
    process.env.OTP_HASH_SECRET?.trim() ||
    process.env.SESSION_SECRET?.trim();
  if (secret) return secret;
  if (isProductionRuntime() && !warnedMissingOtpSecret) {
    warnedMissingOtpSecret = true;
    console.warn("[SECURITY] OTP_HASH_SECRET / SESSION_SECRET is unset; set dedicated secrets in Vercel env.");
  }
  return deriveRuntimeFallbackSecret("otp-secret");
}

function getResetTokenSecret(): string {
  const secret =
    process.env.RESET_TOKEN_SECRET?.trim() ||
    process.env.SESSION_SECRET?.trim();
  if (secret) return secret;
  if (isProductionRuntime() && !warnedMissingResetSecret) {
    warnedMissingResetSecret = true;
    console.warn("[SECURITY] RESET_TOKEN_SECRET / SESSION_SECRET is unset; set dedicated secrets in Vercel env.");
  }
  return deriveRuntimeFallbackSecret("reset-token-secret");
}

export function hashOtpCode(userId: number, email: string, salt: string, code: string): string {
  return crypto
    .createHmac("sha256", getOtpSecret())
    .update(`${userId}:${normalizeEmail(email)}:${salt}:${code}`)
    .digest("hex");
}

export function verifyOtpHash(
  userId: number,
  email: string,
  salt: string,
  candidateCode: string,
  storedHash: string,
): boolean {
  const candidateHash = hashOtpCode(userId, email, salt, candidateCode);
  const a = Buffer.from(candidateHash, "hex");
  const b = Buffer.from(storedHash, "hex");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function hashResetToken(token: string): string {
  return crypto.createHmac("sha256", getResetTokenSecret()).update(token).digest("hex");
}

export function hashOpaqueToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export function generatePkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
  return { codeVerifier, codeChallenge };
}

export interface VerifiedGoogleIdentity {
  sub: string;
  email: string;
  name: string;
  emailVerified: true;
}

/**
 * Cryptographically verifies a Google OIDC ID token on the backend.
 * Validates signature, issuer, audience, expiration, optional nonce, verified email, and @gmail.com domain.
 */
export async function verifyGoogleIdentityToken(
  idToken: string,
  expectedNonce?: string | null,
): Promise<VerifiedGoogleIdentity> {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
  if (!clientId) {
    throw new Error("Google OAuth is not configured on the server (GOOGLE_CLIENT_ID missing).");
  }
  if (!idToken || typeof idToken !== "string") {
    throw new Error("Missing Google identity token.");
  }

  const client = new OAuth2Client(clientId);
  const ticket = await client.verifyIdToken({
    idToken,
    audience: clientId,
  });

  const payload = ticket.getPayload();
  if (!payload) {
    throw new Error("Invalid Google identity token payload.");
  }

  const validIssuers = new Set(["https://accounts.google.com", "accounts.google.com"]);
  if (!payload.iss || !validIssuers.has(payload.iss)) {
    throw new Error("Google identity token issuer is invalid.");
  }

  if (payload.aud !== clientId) {
    throw new Error("Google identity token audience mismatch.");
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (!payload.exp || payload.exp <= nowSeconds) {
    throw new Error("Google identity token has expired.");
  }

  if (expectedNonce && payload.nonce !== expectedNonce) {
    throw new Error("Google identity token nonce mismatch.");
  }

  if (!payload.sub || typeof payload.sub !== "string") {
    throw new Error("Google identity token is missing a stable subject identifier.");
  }

  if (payload.email_verified !== true) {
    throw new Error("Your Google account email must be verified before continuing.");
  }

  const email = normalizeEmail(payload.email);
  if (!isPersonalGmailAddress(email)) {
    throw new Error(
      "Only personal Gmail addresses (@gmail.com) are allowed. Institutional, Yahoo, Outlook, and custom domain emails are not accepted.",
    );
  }

  const name =
    typeof payload.name === "string" && payload.name.trim()
      ? payload.name.trim()
      : email.split("@")[0];

  return {
    sub: payload.sub,
    email,
    name,
    emailVerified: true,
  };
}
