import type { Request } from "express";

export const DEFAULT_FRONTEND_ORIGIN = "https://hu-fellowship-library-theta.vercel.app";
export const DEFAULT_BACKEND_ORIGIN = "https://hu-fellowship-library-dhk3.vercel.app";
export const RENAMED_BACKEND_ORIGIN = "https://logoslibrary.vercel.app";

function isLocalhostHttpOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    return (
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
    );
  } catch {
    return false;
  }
}

export function isNonProdRuntime(): boolean {
  return process.env.VERCEL !== "1" && process.env.NODE_ENV !== "production";
}

export function getAllowedOrigins(): string[] {
  const candidates = [
    DEFAULT_FRONTEND_ORIGIN,
    DEFAULT_BACKEND_ORIGIN,
    RENAMED_BACKEND_ORIGIN,
    process.env.APP_URL,
    ...(process.env.CORS_ORIGIN ? process.env.CORS_ORIGIN.split(",") : []),
    process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL.trim()}` : undefined,
    process.env.VERCEL_BRANCH_URL ? `https://${process.env.VERCEL_BRANCH_URL.trim()}` : undefined,
    process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL.trim()}`
      : undefined,
  ];

  const normalized = new Set<string>();
  for (const item of candidates) {
    const trimmed = item?.trim();
    if (!trimmed) continue;
    try {
      normalized.add(new URL(trimmed).origin);
    } catch {
      // Ignore malformed env origin entries
    }
  }
  return Array.from(normalized);
}

export function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  try {
    const normalized = new URL(origin.trim()).origin;
    if (getAllowedOrigins().includes(normalized)) return true;
    if (isNonProdRuntime() && isLocalhostHttpOrigin(normalized)) return true;
    return false;
  } catch {
    return false;
  }
}

export function getTrustedRequestOrigin(req: Request): string {
  const forwardedProto = req.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const forwardedHost = req.get("x-forwarded-host")?.split(",")[0]?.trim();
  const protocol = forwardedProto === "http" || forwardedProto === "https" ? forwardedProto : req.protocol || "https";
  const host = forwardedHost || req.get("host") || "";

  if (host) {
    const candidate = `${protocol}://${host}`;
    if (isAllowedOrigin(candidate)) {
      return new URL(candidate).origin;
    }
  }

  return process.env.APP_URL?.trim() || DEFAULT_FRONTEND_ORIGIN;
}

export function getClientIp(req: Request): string {
  const ip = req.ip?.trim() || req.socket?.remoteAddress?.trim() || "";
  return ip || "unknown";
}

export function safeDecodeURIComponent(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export function parsePositiveIntId(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const num = Number(trimmed);
    return Number.isSafeInteger(num) && num > 0 ? num : null;
  }
  return null;
}
