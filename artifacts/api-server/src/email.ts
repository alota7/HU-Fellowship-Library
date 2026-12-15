import nodemailer from "nodemailer";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

interface EmailDeliveryResult {
  sent: boolean;
  provider: string;
  error?: string;
}

async function dispatchEmail({
  to,
  subject,
  html,
  text,
}: {
  to: string;
  subject: string;
  html: string;
  text: string;
}): Promise<EmailDeliveryResult> {
  const customSmtpHost = process.env.EMAIL_HOST?.trim() || process.env.SMTP_HOST?.trim();
  const explicitGmailUser = process.env.GMAIL_USER?.trim();
  const explicitGmailPass = process.env.GMAIL_APP_PASSWORD?.trim();

  // 1. Try Gmail (Google Mail) when Gmail credentials are provided (and not overridden by a non-Gmail EMAIL_HOST)
  const gmailUser =
    explicitGmailUser ||
    ((!customSmtpHost || customSmtpHost === "smtp.gmail.com")
      ? (process.env.EMAIL_USER?.includes("@gmail.com") ? process.env.EMAIL_USER.trim() : undefined) ||
        (process.env.SMTP_USER?.includes("@gmail.com") ? process.env.SMTP_USER.trim() : undefined)
      : undefined);
  const gmailPass =
    explicitGmailPass ||
    (!customSmtpHost || customSmtpHost === "smtp.gmail.com"
      ? process.env.EMAIL_PASSWORD?.trim() || process.env.SMTP_PASS?.trim()
      : undefined);
  const googleClientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const googleClientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  const googleRefreshToken = process.env.GOOGLE_REFRESH_TOKEN?.trim();
  const hasGmailOAuth = Boolean(explicitGmailUser && googleClientId && googleClientSecret && googleRefreshToken);
  const hasExplicitGmailCreds = Boolean(explicitGmailUser && explicitGmailPass) || hasGmailOAuth;

  if (gmailUser && (hasExplicitGmailCreds || ((!customSmtpHost || customSmtpHost === "smtp.gmail.com") && gmailPass))) {
    try {
      const authConfig =
        googleClientId && googleClientSecret && googleRefreshToken
          ? {
              type: "OAuth2" as const,
              user: gmailUser,
              clientId: googleClientId,
              clientSecret: googleClientSecret,
              refreshToken: googleRefreshToken,
            }
          : {
              user: gmailUser,
              pass: (gmailPass || "").replace(/\s+/g, ""),
            };

      const transporter = nodemailer.createTransport({
        host: "smtp.gmail.com",
        port: 465,
        secure: true,
        connectionTimeout: 8000,
        greetingTimeout: 8000,
        socketTimeout: 10000,
        auth: authConfig,
      });

      const fromAddress = process.env.EMAIL_FROM?.trim() || `LOGOS Library <${gmailUser}>`;
      await transporter.sendMail({
        from: fromAddress,
        to,
        subject,
        html,
        text,
      });

      console.log(`[AUTH-EMAIL] Email "${subject}" delivered via Gmail SMTP to ${to}`);
      return { sent: true, provider: "gmail" };
    } catch (err: any) {
      console.warn("[AUTH-EMAIL] Google Mail error:", err?.message);
    }
  }

  // 2. Try Resend HTTP API (recommended for Vercel serverless functions)
  if (process.env.RESEND_API_KEY?.trim()) {
    try {
      const fromEmail =
        process.env.RESEND_FROM_EMAIL?.trim() ||
        process.env.EMAIL_FROM?.trim() ||
        "LOGOS Library <onboarding@resend.dev>";
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${process.env.RESEND_API_KEY.trim()}`,
        },
        signal: AbortSignal.timeout(8000),
        body: JSON.stringify({
          from: fromEmail,
          to: [to],
          subject,
          html,
          text,
        }),
      });

      if (res.ok) {
        console.log(`[AUTH-EMAIL] Email "${subject}" dispatched via Resend to ${to}`);
        return { sent: true, provider: "resend" };
      }
      const data = await res.json().catch(() => ({}));
      console.warn(`[AUTH-EMAIL] Resend returned status ${res.status}:`, data);
    } catch (err: any) {
      console.warn("[AUTH-EMAIL] Resend fetch error:", err?.message);
    }
  }

  // 3. Try standard custom SMTP (EMAIL_HOST or SMTP_HOST)
  const smtpHost = customSmtpHost;
  if (smtpHost) {
    try {
      const portRaw = process.env.EMAIL_PORT?.trim() || process.env.SMTP_PORT?.trim();
      const port = Number(portRaw || (process.env.SMTP_SECURE === "true" ? 465 : 587));
      const secure = process.env.SMTP_SECURE === "true" || port === 465;
      const smtpUser = process.env.EMAIL_USER?.trim() || process.env.SMTP_USER?.trim();
      const smtpPass = process.env.EMAIL_PASSWORD?.trim() || process.env.SMTP_PASS?.trim();

      const transporter = nodemailer.createTransport({
        host: smtpHost,
        port,
        secure,
        connectionTimeout: 8000,
        greetingTimeout: 8000,
        socketTimeout: 10000,
        auth:
          smtpUser && smtpPass
            ? {
                user: smtpUser,
                pass: smtpPass,
              }
            : undefined,
      });

      const fromAddress =
        process.env.EMAIL_FROM?.trim() ||
        process.env.SMTP_FROM?.trim() ||
        smtpUser ||
        "LOGOS Library <noreply@logoslibrary.org>";
      await transporter.sendMail({
        from: fromAddress,
        to,
        subject,
        html,
        text,
      });

      console.log(`[AUTH-EMAIL] Email "${subject}" dispatched via SMTP to ${to}`);
      return { sent: true, provider: "smtp" };
    } catch (err: any) {
      console.warn("[AUTH-EMAIL] Custom SMTP error:", err?.message);
      return { sent: false, provider: "smtp", error: err?.message };
    }
  }

  console.warn(`[AUTH-EMAIL] No email provider succeeded for ${to}`);
  return { sent: false, provider: "none", error: "No email service configured" };
}

interface SendPasswordResetParams {
  to: string;
  name?: string | null;
  code: string;
  expiresInMinutes?: number;
}

export async function sendPasswordResetEmail({
  to,
  name,
  code,
  expiresInMinutes = 5,
}: SendPasswordResetParams): Promise<EmailDeliveryResult> {
  const safeName = escapeHtml(name?.trim() || "Fellowship Member");
  const safeEmail = escapeHtml(to);
  const safeCode = escapeHtml(code);
  const subject = "LOGOS Library - Your Password Recovery Code";

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${subject}</title>
</head>
<body style="margin: 0; padding: 24px 12px; background-color: #09090b; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #ffffff;">
  <div style="max-width: 520px; margin: 0 auto; background-color: #111114; border: 1px solid #27272a; border-radius: 16px; padding: 36px 28px; box-shadow: 0 16px 40px rgba(0,0,0,0.65);">
    <div style="text-align: center; margin-bottom: 28px; border-bottom: 1px solid #27272a; padding-bottom: 20px;">
      <h1 style="margin: 0; font-size: 24px; font-weight: 800; letter-spacing: -0.5px; color: #ffffff;">LOGOS Library</h1>
      <p style="margin: 6px 0 0; font-size: 11px; text-transform: uppercase; letter-spacing: 2px; color: #a1a1aa;">Hawassa University Fellowship</p>
    </div>

    <p style="margin: 0 0 16px; font-size: 15px; color: #f4f4f5; line-height: 1.6;">
      Hello <strong>${safeName}</strong>,
    </p>

    <p style="margin: 0 0 20px; font-size: 14px; color: #a1a1aa; line-height: 1.6;">
      We received a request to recover access to your LOGOS Library account registered under <strong style="color: #e4e4e7;">${safeEmail}</strong>. Enter the 6-digit verification code below to continue:
    </p>

    <div style="text-align: center; margin: 28px 0; padding: 20px 16px; background-color: #09090b; border: 1px solid #3f3f46; border-radius: 12px;">
      <span style="font-family: 'Courier New', Courier, monospace; font-size: 36px; font-weight: 800; letter-spacing: 10px; color: #ffffff; display: inline-block;">${safeCode}</span>
    </div>

    <p style="margin: 0 0 12px; font-size: 13px; color: #d4d4d8; line-height: 1.5;">
      This code expires in <strong>${expiresInMinutes} minutes</strong> and can only be used once.
    </p>

    <p style="margin: 0; font-size: 12px; color: #71717a; line-height: 1.6; border-top: 1px solid #27272a; padding-top: 20px;">
      If you did not request this verification code, please ignore this message. Never share this code with anyone.
    </p>
  </div>
</body>
</html>`;

  const text = `LOGOS Library - Password Recovery Code

Hello ${name?.trim() || "Fellowship Member"},

We received a request to recover your LOGOS Library account (${to}).
Your 6-digit verification code is:

${code}

This code expires in ${expiresInMinutes} minutes and can only be used once.
If you did not request this, please ignore this email.`;

  return dispatchEmail({ to, subject, html, text });
}

export async function sendPasswordChangedEmail({
  to,
  name,
}: {
  to: string;
  name?: string | null;
}): Promise<EmailDeliveryResult> {
  const safeName = escapeHtml(name?.trim() || "Fellowship Member");
  const safeEmail = escapeHtml(to);
  const timestamp = new Date().toUTCString();
  const subject = "LOGOS Library - Your Password Was Changed";

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${subject}</title>
</head>
<body style="margin: 0; padding: 24px 12px; background-color: #09090b; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #ffffff;">
  <div style="max-width: 520px; margin: 0 auto; background-color: #111114; border: 1px solid #27272a; border-radius: 16px; padding: 36px 28px; box-shadow: 0 16px 40px rgba(0,0,0,0.65);">
    <div style="text-align: center; margin-bottom: 28px; border-bottom: 1px solid #27272a; padding-bottom: 20px;">
      <h1 style="margin: 0; font-size: 24px; font-weight: 800; letter-spacing: -0.5px; color: #ffffff;">LOGOS Library</h1>
      <p style="margin: 6px 0 0; font-size: 11px; text-transform: uppercase; letter-spacing: 2px; color: #a1a1aa;">Security Notification</p>
    </div>

    <p style="margin: 0 0 16px; font-size: 15px; color: #f4f4f5; line-height: 1.6;">
      Hello <strong>${safeName}</strong>,
    </p>

    <p style="margin: 0 0 16px; font-size: 14px; color: #a1a1aa; line-height: 1.6;">
      Your password for the LOGOS Library account (<strong style="color: #e4e4e7;">${safeEmail}</strong>) was successfully updated on <strong>${escapeHtml(timestamp)}</strong>.
    </p>

    <p style="margin: 0 0 16px; font-size: 13px; color: #d4d4d8; line-height: 1.6;">
      For your protection, all previous active sessions on other devices have been signed out. You can now sign in with your new password or Google account.
    </p>

    <p style="margin: 0; font-size: 12px; color: #71717a; line-height: 1.6; border-top: 1px solid #27272a; padding-top: 20px;">
      If you did not make this change, please contact a LOGOS Library steward immediately and reset your password.
    </p>
  </div>
</body>
</html>`;

  const text = `LOGOS Library - Password Changed Notification

Hello ${name?.trim() || "Fellowship Member"},

Your password for your LOGOS Library account (${to}) was successfully updated on ${timestamp}.
All previous active sessions have been signed out.

If you did not perform this change, please contact a LOGOS Library steward immediately.`;

  return dispatchEmail({ to, subject, html, text });
}
