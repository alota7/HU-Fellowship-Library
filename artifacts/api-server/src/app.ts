import fs from "node:fs";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import cors from "cors";
import { pinoHttp } from "pino-http";
import cookieParser from "cookie-parser";
import router from "./routes";
import { logger } from "./lib/logger";
import { isAllowedOrigin } from "./lib/httpSecurity";

const app: Express = express();

app.disable("x-powered-by");
app.set("trust proxy", 1);

app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; img-src 'self' data: blob: https://*.backblazeb2.com; connect-src 'self' blob: https://*.backblazeb2.com; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
  );
  next();
});

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req: IncomingMessage) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res: ServerResponse) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || isAllowedOrigin(origin)) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
    credentials: true,
  }),
);
app.use(cookieParser());
app.use(express.json({ limit: "256kb" }));
app.use(express.urlencoded({ extended: true, limit: "256kb" }));

app.use("/api", router);

// Return JSON 404 for unknown API paths instead of falling through to the SPA shell
app.use("/api", (_req, res) => {
  res.status(404).json({ error: "API route not found." });
});

function resolveFrontendDistDir(): string | null {
  const candidates = [
    path.resolve(process.cwd(), "public"),
    path.resolve(process.cwd(), "../hu-fellowship-library/dist/public"),
    path.resolve(process.cwd(), "artifacts/hu-fellowship-library/dist/public"),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "index.html"))) {
      return dir;
    }
  }
  return null;
}

const frontendDistDir = resolveFrontendDistDir();
if (frontendDistDir) {
  app.use(
    express.static(frontendDistDir, {
      setHeaders(res, filePath) {
        if (filePath.endsWith("sw.js") || filePath.endsWith("index.html")) {
          res.setHeader("Cache-Control", "no-cache, must-revalidate");
        } else if (filePath.endsWith("manifest.webmanifest")) {
          res.setHeader("Content-Type", "application/manifest+json");
          res.setHeader("Cache-Control", "no-cache, must-revalidate");
        } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        }
      },
    }),
  );

  // SPA client-side routing fallback for all non-API GET/HEAD requests
  app.use((req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      return next();
    }
    res.setHeader("Cache-Control", "no-cache, must-revalidate");
    return res.sendFile(path.join(frontendDistDir, "index.html"));
  });
}

// Sanitized JSON error handler so malformed JSON or unhandled errors never leak stack traces
app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
  const statusErr = err as { status?: number; statusCode?: number; type?: string } | null;
  const status = statusErr?.status || statusErr?.statusCode || (statusErr?.type === "entity.parse.failed" ? 400 : 500);
  if (status >= 500) {
    req.log?.error({ err }, "Unhandled server error");
  }
  if (res.headersSent) return;
  res.status(status).json({
    error: status === 400 ? "Invalid request payload." : "An unexpected server error occurred.",
  });
});

export default app;
