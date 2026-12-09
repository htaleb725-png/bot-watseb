import nodemailer, { type Transporter } from 'nodemailer';

let cachedTransporter: Transporter | null = null;
let cachedCredentialsSig = '';

export function isGmailConfigured(): boolean {
  return Boolean(
    process.env.GMAIL_USER?.trim() && process.env.GMAIL_APP_PASSWORD?.trim()
  );
}

export function getConfiguredGmailUser(): string | null {
  const user = process.env.GMAIL_USER?.trim().toLowerCase();
  return user && user.length > 0 ? user : null;
}

function getGmailTransporter(): Transporter {
  const user = process.env.GMAIL_USER?.trim();
  const pass = process.env.GMAIL_APP_PASSWORD?.trim();
  if (!user || !pass) {
    throw new Error(
      'خدمة إرسال بريد Gmail غير مفعّلة على الخادم بعد. يرجى إضافة GMAIL_USER و GMAIL_APP_PASSWORD في متغيرات البيئة.'
    );
  }

  const sig = `${user}|${pass.length}`;
  if (cachedTransporter && cachedCredentialsSig === sig) {
    return cachedTransporter;
  }

  cachedTransporter = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: {
      user,
      pass,
    },
  });
  cachedCredentialsSig = sig;
  return cachedTransporter;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export async function sendPasswordResetCodeEmail(params: {
  toEmail: string;
  code: string;
  officeName: string;
}): Promise<void> {
  const transporter = getGmailTransporter();
  const fromUser = process.env.GMAIL_USER!.trim();
  const safeOffice = escapeHtml(params.officeName);
  const safeCode = escapeHtml(params.code);

  await transporter.sendMail({
    from: `"${params.officeName}" <${fromUser}>`,
    to: params.toEmail,
    subject: `رمز استعادة كلمة المرور — ${params.officeName}`,
    text: [
      `مرحباً،`,
      ``,
      `تلقينا طلباً لاستعادة وفتح لوحة تحكم ${params.officeName} وتحديث كلمة المرور.`,
      ``,
      `رمز التحقق الخاص بك هو: ${params.code}`,
      ``,
      `هذا الرمز صالح لمدة 15 دقيقة فقط ويُستخدم لمرة واحدة.`,
      `إذا لم تطلب تغيير كلمة المرور، يمكنك تجاهل هذه الرسالة بأمان.`,
    ].join('\n'),
    html: `
      <div dir="rtl" style="font-family: Tahoma, Arial, sans-serif; background:#f8fafc; padding:24px; color:#0f172a;">
        <div style="max-width:520px; margin:0 auto; background:#ffffff; border:1px solid #e2e8f0; border-radius:12px; padding:28px;">
          <p style="margin:0 0 8px; font-size:13px; color:#065f46; font-weight:bold;">${safeOffice}</p>
          <h2 style="margin:0 0 16px; font-size:20px; color:#0f172a;">رمز استعادة وفتح لوحة التحكم</h2>
          <p style="margin:0 0 20px; font-size:14px; line-height:1.7; color:#334155;">
            استخدم رمز التحقق التالي في شاشة استعادة كلمة المرور لفتح لوحة التحكم وتعيين كلمة مرور جديدة:
          </p>
          <div style="background:#f1f5f9; border:1px solid #cbd5e1; border-radius:10px; padding:18px; text-align:center; margin:0 0 20px;">
            <span style="font-family: monospace; font-size:30px; font-weight:bold; letter-spacing:8px; color:#064e3b;">${safeCode}</span>
          </div>
          <p style="margin:0; font-size:12px; line-height:1.6; color:#64748b;">
            الرمز صالح لمدة 15 دقيقة فقط ويُستخدم لمرة واحدة. إذا لم تقم بهذا الطلب، تجاهل هذه الرسالة.
          </p>
        </div>
      </div>
    `,
  });
}

export async function sendGmailTestEmail(params: {
  toEmail: string;
  officeName: string;
}): Promise<void> {
  const transporter = getGmailTransporter();
  const fromUser = process.env.GMAIL_USER!.trim();
  const safeOffice = escapeHtml(params.officeName);

  await transporter.sendMail({
    from: `"${params.officeName}" <${fromUser}>`,
    to: params.toEmail,
    subject: `تأكيد ربط بريد الاسترداد — ${params.officeName}`,
    text: `تم ربط بريدك الإلكتروني بنجاح مع لوحة تحكم ${params.officeName} لاستعادة كلمة المرور عند نسيانها.`,
    html: `
      <div dir="rtl" style="font-family: Tahoma, Arial, sans-serif; background:#f8fafc; padding:24px; color:#0f172a;">
        <div style="max-width:520px; margin:0 auto; background:#ffffff; border:1px solid #e2e8f0; border-radius:12px; padding:28px;">
          <p style="margin:0 0 8px; font-size:13px; color:#065f46; font-weight:bold;">${safeOffice}</p>
          <h2 style="margin:0 0 12px; font-size:18px; color:#0f172a;">تم ربط حساب Gmail للاسترداد بنجاح</h2>
          <p style="margin:0; font-size:14px; line-height:1.7; color:#334155;">
            هذه رسالة اختبار تؤكد أن البريد الإلكتروني مربوط بنجاح مع لوحة التحكم، وسيتم إرسال رموز استعادة كلمة المرور إلى هذا البريد عند الحاجة.
          </p>
        </div>
      </div>
    `,
  });
}
