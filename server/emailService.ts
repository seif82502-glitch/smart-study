import nodemailer from 'nodemailer';

interface SmtpSettings {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
  from: string;
}

interface LocalResetFallbackRequest {
  nodeEnv: string | undefined;
  remoteAddress: string | undefined;
  requestHost: string | undefined;
  appUrl: string | undefined;
}

export function isLocalPasswordResetFallbackAllowed({
  nodeEnv,
  remoteAddress,
  requestHost,
  appUrl,
}: LocalResetFallbackRequest): boolean {
  const loopbackAddresses = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
  const localHostnames = new Set(['localhost', '127.0.0.1', '::1']);
  const normalizedRequestHost = requestHost?.toLowerCase().replace(/^\[|\]$/g, '');

  if (
    nodeEnv === 'production' ||
    !remoteAddress ||
    !loopbackAddresses.has(remoteAddress) ||
    !normalizedRequestHost ||
    !localHostnames.has(normalizedRequestHost) ||
    !appUrl
  ) {
    return false;
  }

  try {
    const url = new URL(appUrl);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      localHostnames.has(url.hostname.toLowerCase().replace(/^\[|\]$/g, ''))
    );
  } catch {
    return false;
  }
}

function getSmtpSettings(): SmtpSettings {
  const host = process.env.SMTP_HOST?.trim();
  const user = process.env.SMTP_USER?.trim();
  const password = process.env.SMTP_PASSWORD;
  const from = process.env.SMTP_FROM?.trim();
  const port = Number(process.env.SMTP_PORT ?? 587);
  const secureValue = process.env.SMTP_SECURE?.trim().toLowerCase();

  if (!host || !user || !password || !from) {
    throw new Error('SMTP_HOST, SMTP_USER, SMTP_PASSWORD, and SMTP_FROM must be configured.');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('SMTP_PORT must be a valid TCP port.');
  }
  if (secureValue && secureValue !== 'true' && secureValue !== 'false') {
    throw new Error('SMTP_SECURE must be true or false.');
  }

  return {
    host,
    port,
    secure: secureValue ? secureValue === 'true' : port === 465,
    user,
    password,
    from,
  };
}

function getAppBaseUrl(): URL {
  const configuredUrl = process.env.APP_URL?.trim();
  if (!configuredUrl) throw new Error('APP_URL must be configured for password reset links.');

  const url = new URL(configuredUrl);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('APP_URL must use HTTP or HTTPS.');
  }
  if (process.env.NODE_ENV === 'production' && url.protocol !== 'https:') {
    throw new Error('APP_URL must use HTTPS in production.');
  }
  return url;
}

export function assertPasswordResetEmailConfigured(): void {
  getSmtpSettings();
  getAppBaseUrl();
}

export function createPasswordResetUrl(token: string): string {
  const url = new URL('/reset-password', getAppBaseUrl());
  url.searchParams.set('token', token);
  return url.toString();
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export async function sendPasswordResetEmail(to: string, resetUrl: string): Promise<void> {
  const settings = getSmtpSettings();
  const transporter = nodemailer.createTransport({
    host: settings.host,
    port: settings.port,
    secure: settings.secure,
    auth: { user: settings.user, pass: settings.password },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 10_000,
  });

  try {
    const safeUrl = escapeHtml(resetUrl);
    await transporter.sendMail({
      from: settings.from,
      to,
      subject: 'Reset your Smart Study password',
      text: [
        'We received a request to reset the password for your Smart Study account.',
        `Use this one-time link within 60 minutes: ${resetUrl}`,
        'If you did not request this change, you can ignore this message.',
        'طلبت إعادة تعيين كلمة المرور لحسابك في Smart Study.',
        'إذا لم تطلب ذلك، يمكنك تجاهل هذه الرسالة.',
      ].join('\n\n'),
      html: `<div><p>We received a request to reset your Smart Study password.</p><p><a href="${safeUrl}">Reset password</a></p><p>This one-time link expires in 60 minutes. If you did not request it, ignore this email.</p><hr><p dir="rtl">طلبت إعادة تعيين كلمة المرور. إذا لم تطلب ذلك، يمكنك تجاهل هذه الرسالة.</p></div>`,
    });
  } finally {
    transporter.close();
  }
}
