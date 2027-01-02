import nodemailer from 'nodemailer';
import { env } from '../config/env.js';

// ─── Transporter ─────────────────────────────────────────────────────────────

const transporter = nodemailer.createTransport({
  host: env.SMTP_HOST,
  port: env.SMTP_PORT,
  secure: env.SMTP_PORT === 465,   // true for port 465 (SSL), false for 587 (TLS/STARTTLS)
  auth: {
    user: env.SMTP_USER,
    pass: env.SMTP_PASS,
  },
  tls: {
    // GoDaddy uses a self-signed cert on smtpout.secureserver.net — allow it
    rejectUnauthorized: false,
  },
});

// ─── Types ───────────────────────────────────────────────────────────────────

export type BrandType = 'letslivetours';

interface SendEmailOptions {
  to: string;
  subject: string;
  html: string;
  brand?: BrandType;
}

interface BookingDetails {
  packageName: string;
  travelDate: string;
  amount: number;
  travellers: string;
  bookingId: string;
  brand?: BrandType;
}

// ─── HTML Template Helpers ───────────────────────────────────────────────────

function wrapTemplate(body: string, _brand: BrandType = 'letslivetours'): string {
  const brandName = 'LetsLive Tours';
  const brandTagline = 'Explore · Experience · Live';
  const headerBg = '#004d5e';
  const footerAddress = 'LetsLive Tours Pvt. Ltd. · Pune, India';
  const footerContact = 'info@letslivetours.com · +91 98765 43210';
  const footerCopyright = '© 2026 LetsLive Tours. All rights reserved.';

  return `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /></head>
<body style="margin:0;padding:0;background:#f4f4f5;font-family:'Segoe UI',Roboto,Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;padding:40px 20px;">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,.06);">
        <!-- Header -->
        <tr>
          <td style="background:${headerBg};padding:28px 32px;text-align:center;">
            <h1 style="margin:0;font-size:22px;font-weight:700;color:#ffffff;letter-spacing:1px;">${brandName}</h1>
            <p style="margin:4px 0 0;font-size:11px;color:rgba(255,255,255,.75);letter-spacing:2px;text-transform:uppercase;">${brandTagline}</p>
          </td>
        </tr>
        <!-- Body -->
        <tr>
          <td style="padding:36px 32px;">
            ${body}
          </td>
        </tr>
        <!-- Footer -->
        <tr>
          <td style="background:#f9f6f0;padding:24px 32px;text-align:center;border-top:1px solid #e5e5e5;">
            <p style="margin:0;font-size:12px;color:#888;">${footerAddress}</p>
            <p style="margin:6px 0 0;font-size:11px;color:#aaa;">${footerContact}</p>
            <p style="margin:8px 0 0;font-size:11px;color:#bbb;">${footerCopyright}</p>
          </td>
        </tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

function ctaButton(text: string, url: string, _brand: BrandType = 'letslivetours'): string {
  const btnBg = '#f5a623';
  const textColor = '#ffffff';
  return `<table cellpadding="0" cellspacing="0" style="margin:28px 0;"><tr><td>
    <a href="${url}" style="display:inline-block;padding:14px 32px;background:${btnBg};color:${textColor};font-size:14px;font-weight:700;text-decoration:none;border-radius:50px;letter-spacing:0.5px;">${text}</a>
  </td></tr></table>`;
}

// ─── Base Send Function ──────────────────────────────────────────────────────

export async function sendEmail({ to, subject, html, brand }: SendEmailOptions): Promise<void> {
  const fromName = 'LetsLive Tours';

  if (env.NODE_ENV === 'development' && !env.SMTP_USER) {
    console.log('──────────────────────────────────────');
    console.log(`📧 EMAIL (${fromName} dev mode — not sent)`);
    console.log(`   To: ${to}`);
    console.log(`   Subject: ${subject}`);
    console.log('──────────────────────────────────────');
    return;
  }

  try {
    await transporter.sendMail({
      from: `"${fromName}" <${env.SMTP_USER}>`,
      to,
      subject,
      html,
    });
  } catch (error: any) {
    console.error(`[EMAIL ERROR] Could not send email to ${to} ("${subject}"):`, error?.message || error);
    throw new Error(`Failed to send email to ${to}: ${error?.message || error}`);
  }
}

// ─── Customer Emails ─────────────────────────────────────────────────────────

export async function sendVerificationEmail(
  email: string,
  token: string,
  name: string,
  brand: BrandType = 'letslivetours'
): Promise<void> {
  const brandName = 'LetsLive Tours';
  const baseUrl = env.FRONTEND_URL;
  const link = `${baseUrl}/verify-email/${token}`;
  const html = wrapTemplate(`
    <h2 style="margin:0 0 12px;font-size:20px;color:#1a1a1a;">Hi ${name},</h2>
    <p style="margin:0 0 8px;font-size:15px;color:#444;line-height:1.7;">Welcome to ${brandName}! Please verify your email address to get started.</p>
    <p style="margin:0;font-size:14px;color:#666;line-height:1.6;">Click the button below to confirm your email:</p>
    ${ctaButton('Verify Email', link, brand)}
    <p style="margin:0;font-size:12px;color:#999;">If you didn't create an account, you can safely ignore this email.</p>
    <p style="margin:12px 0 0;font-size:11px;color:#bbb;word-break:break-all;">Or copy this link: ${link}</p>
  `, brand);

  await sendEmail({ to: email, subject: `Verify your email — ${brandName}`, html, brand });
}

export async function sendResetPasswordEmail(
  email: string,
  token: string,
  name: string,
  brand: BrandType = 'letslivetours'
): Promise<void> {
  const brandName = 'LetsLive Tours';
  const baseUrl = env.FRONTEND_URL;
  const link = `${baseUrl}/reset-password/${token}`;
  const html = wrapTemplate(`
    <h2 style="margin:0 0 12px;font-size:20px;color:#1a1a1a;">Hi ${name},</h2>
    <p style="margin:0 0 8px;font-size:15px;color:#444;line-height:1.7;">We received a request to reset your password. Click the button below to choose a new one:</p>
    ${ctaButton('Reset Password', link, brand)}
    <p style="margin:0;font-size:12px;color:#999;">This link expires in 1 hour. If you didn't request a password reset, please ignore this email.</p>
    <p style="margin:12px 0 0;font-size:11px;color:#bbb;word-break:break-all;">Or copy this link: ${link}</p>
  `, brand);

  await sendEmail({ to: email, subject: `Reset your password — ${brandName}`, html, brand });
}

export async function sendEnquiryReceived(
  email: string,
  name: string,
  brand: BrandType = 'letslivetours'
): Promise<void> {
  const brandName = 'LetsLive Tours';
  const baseUrl = env.FRONTEND_URL;
  const html = wrapTemplate(`
    <h2 style="margin:0 0 12px;font-size:20px;color:#1a1a1a;">Hi ${name},</h2>
    <p style="margin:0 0 8px;font-size:15px;color:#444;line-height:1.7;">Thank you for reaching out! We've received your enquiry and our travel experts will get back to you within 24 hours.</p>
    <p style="margin:0 0 20px;font-size:14px;color:#666;line-height:1.6;">In the meantime, feel free to explore our curated travel packages:</p>
    ${ctaButton('Browse Packages', `${baseUrl}/packages`, brand)}
    <p style="margin:0;font-size:12px;color:#999;">If you have any urgent queries, contact our concierge at +91 98765 43210.</p>
  `, brand);

  await sendEmail({ to: email, subject: `We received your enquiry — ${brandName}`, html, brand });
}

export async function sendCallbackRequested(
  email: string,
  name: string,
  phone: string,
  brand: BrandType = 'letslivetours'
): Promise<void> {
  const brandName = 'LetsLive Tours';
  const baseUrl = env.FRONTEND_URL;
  const html = wrapTemplate(`
    <h2 style="margin:0 0 12px;font-size:20px;color:#1a1a1a;">Hi ${name},</h2>
    <p style="margin:0 0 8px;font-size:15px;color:#444;line-height:1.7;">We've received your callback request. One of our travel experts will call you shortly at <strong>${phone}</strong>.</p>
    <p style="margin:0 0 20px;font-size:14px;color:#666;line-height:1.6;">Our team typically responds within 2 hours during business hours (9 AM – 7 PM IST).</p>
    <p style="margin:0;font-size:14px;color:#444;line-height:1.6;">While you wait, explore what we have to offer:</p>
    ${ctaButton('Explore Destinations', `${baseUrl}/destinations`, brand)}
    <p style="margin:0;font-size:12px;color:#999;">Can't wait? Call us directly at +91 98765 43210.</p>
  `, brand);

  await sendEmail({ to: email, subject: `We'll call you back soon — ${brandName}`, html, brand });
}

export async function sendBookingConfirmation(
  email: string,
  name: string,
  bookingDetails: BookingDetails,
  brandOption?: BrandType
): Promise<void> {
  const brand = brandOption || bookingDetails.brand || 'letslivetours';
  const brandName = 'LetsLive Tours';
  const { packageName, travelDate, amount, travellers, bookingId } = bookingDetails;
  const formattedAmount = new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(amount);

  const amountColor = '#004d5e';
  const dashboardLink = `${env.FRONTEND_URL}/dashboard/bookings/${bookingId}`;

  const html = wrapTemplate(`
    <h2 style="margin:0 0 12px;font-size:20px;color:#1a1a1a;">Booking Confirmed! 🎉</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#444;line-height:1.7;">Hi ${name}, your booking has been confirmed with ${brandName}. Here are the details:</p>
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#f9f6f0;border-radius:10px;padding:20px;margin-bottom:20px;">
      <tr><td style="padding:8px 16px;font-size:13px;color:#888;">Booking ID</td><td style="padding:8px 16px;font-size:14px;color:#1a1a1a;font-weight:600;text-align:right;">${bookingId}</td></tr>
      <tr><td style="padding:8px 16px;font-size:13px;color:#888;">Package</td><td style="padding:8px 16px;font-size:14px;color:#1a1a1a;font-weight:600;text-align:right;">${packageName}</td></tr>
      <tr><td style="padding:8px 16px;font-size:13px;color:#888;">Travel Date</td><td style="padding:8px 16px;font-size:14px;color:#1a1a1a;font-weight:600;text-align:right;">${travelDate}</td></tr>
      <tr><td style="padding:8px 16px;font-size:13px;color:#888;">Travellers</td><td style="padding:8px 16px;font-size:14px;color:#1a1a1a;font-weight:600;text-align:right;">${travellers}</td></tr>
      <tr><td style="padding:8px 16px;font-size:13px;color:#888;border-top:1px solid #e5e5e5;">Total Amount</td><td style="padding:8px 16px;font-size:18px;color:${amountColor};font-weight:700;text-align:right;border-top:1px solid #e5e5e5;">${formattedAmount}</td></tr>
    </table>
    <p style="margin:0;font-size:14px;color:#444;line-height:1.6;">Our team will reach out to you shortly with further details. You can view your booking anytime from your dashboard.</p>
    ${ctaButton('View Booking', dashboardLink, brand)}
  `, brand);

  await sendEmail({ to: email, subject: `Booking Confirmed — ${brandName}`, html, brand });
}

export async function sendReviewThanks(
  email: string,
  name: string,
  packageName: string
): Promise<void> {
  const html = wrapTemplate(`
    <h2 style="margin:0 0 12px;font-size:20px;color:#1a1a1a;">Thank you, ${name}! ⭐</h2>
    <p style="margin:0 0 8px;font-size:15px;color:#444;line-height:1.7;">We appreciate you taking the time to review <strong>${packageName}</strong>. Your feedback helps fellow travellers make informed choices and helps us improve.</p>
    <p style="margin:0 0 20px;font-size:14px;color:#666;line-height:1.6;">Ready for your next adventure?</p>
    ${ctaButton('Explore More Packages', `${env.FRONTEND_URL}/packages`)}
    <p style="margin:0;font-size:12px;color:#999;">We'd love to host you again. Happy travels!</p>
  `);

  await sendEmail({ to: email, subject: 'Thanks for your review — LetsLive Tours', html });
}

// ─── Admin Emails ────────────────────────────────────────────────────────────

export async function sendAdminNewEnquiry(
  customerName: string,
  customerEmail: string,
  type: string,
  packageName?: string
): Promise<void> {
  const packageLine = packageName
    ? `<tr><td style="padding:8px 16px;font-size:13px;color:#888;">Package</td><td style="padding:8px 16px;font-size:14px;color:#1a1a1a;font-weight:600;text-align:right;">${packageName}</td></tr>`
    : '';

  const html = wrapTemplate(`
    <h2 style="margin:0 0 12px;font-size:20px;color:#1a1a1a;">New Enquiry Received 📬</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#444;line-height:1.7;">A new enquiry has come in. Details below:</p>
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#f9f6f0;border-radius:10px;padding:20px;margin-bottom:20px;">
      <tr><td style="padding:8px 16px;font-size:13px;color:#888;">Customer</td><td style="padding:8px 16px;font-size:14px;color:#1a1a1a;font-weight:600;text-align:right;">${customerName}</td></tr>
      <tr><td style="padding:8px 16px;font-size:13px;color:#888;">Email</td><td style="padding:8px 16px;font-size:14px;color:#1a1a1a;font-weight:600;text-align:right;">${customerEmail}</td></tr>
      <tr><td style="padding:8px 16px;font-size:13px;color:#888;">Type</td><td style="padding:8px 16px;font-size:14px;color:#1a1a1a;font-weight:600;text-align:right;">${type}</td></tr>
      ${packageLine}
    </table>
    <p style="margin:0;font-size:14px;color:#666;line-height:1.6;">Log in to the admin panel to assign and respond.</p>
  `);

  await sendEmail({ to: env.ADMIN_EMAIL, subject: `New Enquiry: ${type} — ${customerName}`, html });
}

export async function sendAdminNewBooking(
  customerName: string,
  packageName: string,
  amount: number,
  travelDate: string
): Promise<void> {
  const formattedAmount = new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(amount);

  const html = wrapTemplate(`
    <h2 style="margin:0 0 12px;font-size:20px;color:#1a1a1a;">New Booking Alert 🎫</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#444;line-height:1.7;">A new booking has been placed. Details below:</p>
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#f9f6f0;border-radius:10px;padding:20px;margin-bottom:20px;">
      <tr><td style="padding:8px 16px;font-size:13px;color:#888;">Customer</td><td style="padding:8px 16px;font-size:14px;color:#1a1a1a;font-weight:600;text-align:right;">${customerName}</td></tr>
      <tr><td style="padding:8px 16px;font-size:13px;color:#888;">Package</td><td style="padding:8px 16px;font-size:14px;color:#1a1a1a;font-weight:600;text-align:right;">${packageName}</td></tr>
      <tr><td style="padding:8px 16px;font-size:13px;color:#888;">Travel Date</td><td style="padding:8px 16px;font-size:14px;color:#1a1a1a;font-weight:600;text-align:right;">${travelDate}</td></tr>
      <tr><td style="padding:8px 16px;font-size:13px;color:#888;border-top:1px solid #e5e5e5;">Amount</td><td style="padding:8px 16px;font-size:18px;color:#004d5e;font-weight:700;text-align:right;border-top:1px solid #e5e5e5;">${formattedAmount}</td></tr>
    </table>
    <p style="margin:0;font-size:14px;color:#666;line-height:1.6;">Review the booking in the admin panel.</p>
  `);

  await sendEmail({ to: env.ADMIN_EMAIL, subject: `New Booking: ${packageName} — ${customerName}`, html });
}

// ─── Staff Emails ────────────────────────────────────────────────────────────

export async function sendStaffEnquiryAssigned(
  staffEmail: string,
  staffName: string,
  customerName: string,
  enquiryType: string,
  packageName?: string
): Promise<void> {
  const packageLine = packageName
    ? `<tr><td style="padding:8px 16px;font-size:13px;color:#888;">Package</td><td style="padding:8px 16px;font-size:14px;color:#1a1a1a;font-weight:600;text-align:right;">${packageName}</td></tr>`
    : '';

  const html = wrapTemplate(`
    <h2 style="margin:0 0 12px;font-size:20px;color:#1a1a1a;">Hi ${staffName},</h2>
    <p style="margin:0 0 8px;font-size:15px;color:#444;line-height:1.7;">A new enquiry has been assigned to you. Please follow up at your earliest convenience.</p>
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#f9f6f0;border-radius:10px;padding:20px;margin:20px 0;">
      <tr><td style="padding:8px 16px;font-size:13px;color:#888;">Customer</td><td style="padding:8px 16px;font-size:14px;color:#1a1a1a;font-weight:600;text-align:right;">${customerName}</td></tr>
      <tr><td style="padding:8px 16px;font-size:13px;color:#888;">Enquiry Type</td><td style="padding:8px 16px;font-size:14px;color:#1a1a1a;font-weight:600;text-align:right;">${enquiryType}</td></tr>
      ${packageLine}
    </table>
    <p style="margin:0;font-size:14px;color:#444;line-height:1.6;">Log in to the admin panel to view full details and respond.</p>
  `);

  await sendEmail({ to: staffEmail, subject: `Enquiry Assigned: ${customerName} — ${enquiryType}`, html });
}

// ─── CRM: DNP 3 Alert ────────────────────────────────────────────────────────
export async function sendDNP3Alert(
  managerEmail: string,
  customerName: string,
  staffName: string
): Promise<void> {
  const html = wrapTemplate(`
    <p style="margin:0 0 16px;font-size:22px;font-weight:700;color:#1a1a1a;">⚠️ Lead Needs Attention — DNP 3</p>
    <p style="margin:0 0 16px;font-size:15px;color:#444;line-height:1.7;">
      The lead <strong>${customerName}</strong> has had <strong>3 unanswered call attempts</strong> by ${staffName}.
      Please consider reassigning or escalating this enquiry.
    </p>
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#fff8f0;border-radius:10px;padding:20px;margin:20px 0;border:1px solid #f5a623;">
      <tr><td style="padding:8px 16px;font-size:13px;color:#888;">Lead</td><td style="padding:8px 16px;font-size:14px;color:#1a1a1a;font-weight:600;text-align:right;">${customerName}</td></tr>
      <tr><td style="padding:8px 16px;font-size:13px;color:#888;">Assigned To</td><td style="padding:8px 16px;font-size:14px;color:#1a1a1a;font-weight:600;text-align:right;">${staffName}</td></tr>
      <tr><td style="padding:8px 16px;font-size:13px;color:#888;">DNP Count</td><td style="padding:8px 16px;font-size:14px;color:#f5a623;font-weight:700;text-align:right;">3 attempts</td></tr>
    </table>
    <p style="margin:0;font-size:14px;color:#444;">Log in to the admin panel to reassign or review this lead.</p>
  `);

  await sendEmail({ to: managerEmail, subject: `⚠️ DNP Alert: ${customerName} — 3 Unanswered Calls`, html });
}

// ─── CRM: DNP 6 Alert ────────────────────────────────────────────────────────
export async function sendDNP6Alert(
  recipientEmail: string,
  customerName: string
): Promise<void> {
  const html = wrapTemplate(`
    <p style="margin:0 0 16px;font-size:22px;font-weight:700;color:#ef4444;">🚨 Lead Going Cold — DNP 6+</p>
    <p style="margin:0 0 16px;font-size:15px;color:#444;line-height:1.7;">
      <strong>${customerName}</strong> has had <strong>6 or more unanswered call attempts</strong>.
      This lead may need to be closed or handed off.
    </p>
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#fff5f5;border-radius:10px;padding:20px;margin:20px 0;border:1px solid #ef4444;">
      <tr><td style="padding:8px 16px;font-size:13px;color:#888;">Lead</td><td style="padding:8px 16px;font-size:14px;color:#1a1a1a;font-weight:600;text-align:right;">${customerName}</td></tr>
      <tr><td style="padding:8px 16px;font-size:13px;color:#888;">DNP Count</td><td style="padding:8px 16px;font-size:14px;color:#ef4444;font-weight:700;text-align:right;">6+ attempts</td></tr>
    </table>
    <p style="margin:0;font-size:14px;color:#444;">Consider marking this lead as closed with a lost reason in the admin panel.</p>
  `);

  await sendEmail({ to: recipientEmail, subject: `🚨 Lead Cold: ${customerName} — 6+ Unanswered Calls`, html });
}

// ─── CRM: Conversion Congrats ─────────────────────────────────────────────────
export async function sendConversionCongrats(
  staffEmail: string,
  staffName: string,
  customerName: string,
  bookingValue: number
): Promise<void> {
  const formattedValue = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(bookingValue);
  const html = wrapTemplate(`
    <p style="margin:0 0 16px;font-size:22px;font-weight:700;color:#10b981;">🎉 Conversion! Great Work!</p>
    <p style="margin:0 0 16px;font-size:15px;color:#444;line-height:1.7;">
      Congratulations ${staffName}! Your lead <strong>${customerName}</strong> has converted into a confirmed booking.
    </p>
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#f0fdf4;border-radius:10px;padding:20px;margin:20px 0;border:1px solid #10b981;">
      <tr><td style="padding:8px 16px;font-size:13px;color:#888;">Customer</td><td style="padding:8px 16px;font-size:14px;color:#1a1a1a;font-weight:600;text-align:right;">${customerName}</td></tr>
      <tr><td style="padding:8px 16px;font-size:13px;color:#888;">Booking Value</td><td style="padding:8px 16px;font-size:18px;color:#10b981;font-weight:700;text-align:right;">${formattedValue}</td></tr>
    </table>
    <p style="margin:0;font-size:14px;color:#444;">The operations team has been notified and will handle the trip planning.</p>
  `);

  await sendEmail({ to: staffEmail, subject: `🎉 Converted! ${customerName} — ${formattedValue} booking`, html });
}

// ─── CRM: Follow-Up Reminder (for cron job) ────────────────────────────────────
export async function sendFollowUpReminder(
  staffEmail: string,
  staffName: string,
  followUps: { customerName: string; phone: string; time?: string; notes?: string }[]
): Promise<void> {
  const rows = followUps.map((f) => `
    <tr>
      <td style="padding:10px 16px;font-size:14px;color:#1a1a1a;font-weight:600;border-bottom:1px solid #f0f0f0;">${f.customerName}</td>
      <td style="padding:10px 16px;font-size:14px;color:#444;border-bottom:1px solid #f0f0f0;">${f.phone}</td>
      <td style="padding:10px 16px;font-size:13px;color:#7c3aed;font-weight:600;border-bottom:1px solid #f0f0f0;">${f.time || 'Anytime'}</td>
      <td style="padding:10px 16px;font-size:13px;color:#888;border-bottom:1px solid #f0f0f0;">${f.notes || '—'}</td>
    </tr>`).join('');

  const html = wrapTemplate(`
    <p style="margin:0 0 16px;font-size:22px;font-weight:700;color:#1a1a1a;">📅 Your Follow-Ups for Today</p>
    <p style="margin:0 0 20px;font-size:15px;color:#444;line-height:1.7;">
      Hi ${staffName}, you have <strong>${followUps.length} follow-up${followUps.length > 1 ? 's' : ''}</strong> scheduled for today.
    </p>
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:10px;overflow:hidden;border:1px solid #e5e5e5;">
      <thead>
        <tr style="background:#004d5e;">
          <th style="padding:12px 16px;font-size:12px;color:rgba(255,255,255,.8);text-align:left;">Customer</th>
          <th style="padding:12px 16px;font-size:12px;color:rgba(255,255,255,.8);text-align:left;">Phone</th>
          <th style="padding:12px 16px;font-size:12px;color:rgba(255,255,255,.8);text-align:left;">Time</th>
          <th style="padding:12px 16px;font-size:12px;color:rgba(255,255,255,.8);text-align:left;">Notes</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
    <p style="margin:20px 0 0;font-size:14px;color:#444;">Log in to the admin panel to view full details and log your call outcomes.</p>
  `);

  await sendEmail({ to: staffEmail, subject: `📅 ${followUps.length} Follow-Up${followUps.length > 1 ? 's' : ''} Due Today — LetsLive CRM`, html });
}

// ─── Send Booking Link to Customer ────────────────────────────────────────────
export async function sendBookingLink(opts: {
  customerEmail: string;
  customerName: string;
  packageName: string;
  packageSlug: string;
  staffName: string;
  price?: number;
  departureId?: string;
  travelDate?: Date;
  enquiryId?: string;
}): Promise<void> {
  const { customerEmail, customerName, packageName, packageSlug, staffName, price, departureId, travelDate, enquiryId } = opts;
  
  const params = new URLSearchParams();
  params.append("guest", "true");
  if (departureId) params.append("departureId", departureId.toString());
  if (travelDate) params.append("travelDate", new Date(travelDate).toISOString().split('T')[0]);
  if (enquiryId) params.append("enquiryId", enquiryId.toString());
  
  const queryStr = params.toString() ? `?${params.toString()}` : '';
  const bookingUrl = `${process.env.FRONTEND_URL || 'https://www.letslivetours.com'}/book/${packageSlug}${queryStr}`;
  const priceText = price
    ? `<p style="margin:0 0 4px;font-size:13px;color:#888;">Starting from <strong style="color:#004d5e;">₹${price.toLocaleString('en-IN')}</strong></p>`
    : '';

  const html = wrapTemplate(`
    <p style="margin:0 0 16px;font-size:22px;font-weight:700;color:#1a1a1a;">Your Package is Ready! 🎉</p>
    <p style="margin:0 0 20px;font-size:15px;color:#444;line-height:1.7;">
      Hi <strong>${customerName}</strong>,<br/><br/>
      ${staffName} from LetsLive Tours has put together a travel package especially for you.
      Click the button below to review the details and complete your booking.
    </p>

    <table width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;border:1px solid #e5e7eb;border-radius:12px;overflow:hidden;margin-bottom:24px;">
      <tr>
        <td style="padding:20px 24px;">
          <p style="margin:0 0 6px;font-size:18px;font-weight:700;color:#1a1a1a;">${packageName}</p>
          ${priceText}
          <p style="margin:8px 0 0;font-size:13px;color:#888;">Curated by ${staffName} · LetsLive Tours</p>
        </td>
      </tr>
    </table>

    <div style="text-align:center;margin:28px 0;">
      <a href="${bookingUrl}"
         style="display:inline-block;padding:14px 36px;background:#004d5e;color:#ffffff;text-decoration:none;border-radius:50px;font-size:15px;font-weight:700;letter-spacing:0.3px;">
        View Package &amp; Book Now →
      </a>
    </div>

    <p style="margin:20px 0 0;font-size:13px;color:#888;line-height:1.6;">
      Or copy this link: <a href="${bookingUrl}" style="color:#004d5e;">${bookingUrl}</a><br/>
      This link doesn't expire. If you have any questions, just reply to this email or call us.
    </p>
  `);

  await sendEmail({
    to: customerEmail,
    subject: `Your LetsLive Tours Package is Ready — ${packageName}`,
    html,
  });
}

// ─── Send Payment Reminder ────────────────────────────────────────────────────
export async function sendPaymentReminder(
  customerEmail: string,
  customerName: string,
  milestone: string,
  amount: number,
  dueDate: Date | undefined,
  paymentLink?: string,
  tripTitle?: string
): Promise<void> {
  const formattedAmount = new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(amount);

  const formattedDate = dueDate 
    ? new Date(dueDate).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' })
    : 'immediately';

  const tripLine = tripTitle
    ? `<p style="margin:0 0 6px;font-size:14px;color:#888;">Booking: <strong style="color:#1a1a1a;">${tripTitle}</strong></p>`
    : '';

  const html = wrapTemplate(`
    <p style="margin:0 0 16px;font-size:22px;font-weight:700;color:#1a1a1a;">Payment Reminder</p>
    <p style="margin:0 0 20px;font-size:15px;color:#444;line-height:1.7;">
      Hi <strong>${customerName}</strong>,<br/><br/>
      This is a friendly reminder regarding your upcoming trip with LetsLive Tours. An installment is currently due.
    </p>

    <table width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;border:1px solid #e5e7eb;border-radius:12px;overflow:hidden;margin-bottom:24px;">
      <tr>
        <td style="padding:20px 24px;">
          ${tripLine}
          <p style="margin:0 0 6px;font-size:14px;color:#888;">Milestone: <strong style="color:#1a1a1a;">${milestone}</strong></p>
          <p style="margin:0 0 6px;font-size:14px;color:#888;">Due Date: <strong style="color:#1a1a1a;">${formattedDate}</strong></p>
          <p style="margin:12px 0 0;font-size:15px;color:#888;">Amount Due: <strong style="font-size:20px;color:#004d5e;">${formattedAmount}</strong></p>
        </td>
      </tr>
    </table>

    ${paymentLink ? ctaButton(`Pay ${formattedAmount} Online`, paymentLink) : ''}
    ${paymentLink ? `<p style="margin:0 0 14px;font-size:12px;color:#666;word-break:break-all;">Direct payment link: <a href="${paymentLink}" style="color:#004d5e;">${paymentLink}</a></p>` : ''}
    <p style="margin:0 0 20px;font-size:14px;color:#666;line-height:1.6;">Please complete this payment online using the button above or contact your trip coordinator for assistance.</p>
  `);

  await sendEmail({
    to: customerEmail,
    subject: `Payment Reminder: ${milestone}${tripTitle ? ` — ${tripTitle}` : ''} — LetsLive Tours`,
    html,
  });
}

// ─── Send Booking Cancellation (Customer) ────────────────────────────────────
export async function sendBookingCancelledUserEmail(
  customerEmail: string,
  customerName: string,
  bookingId: string,
  reason: string
): Promise<void> {
  const html = wrapTemplate(`
    <p style="margin:0 0 16px;font-size:22px;font-weight:700;color:#1a1a1a;">Cancellation Request Received</p>
    <p style="margin:0 0 20px;font-size:15px;color:#444;line-height:1.7;">
      Hi <strong>${customerName}</strong>,<br/><br/>
      We have received your request to cancel your booking (<strong>${bookingId}</strong>). Our team is currently processing the cancellation on our end.
    </p>

    <div style="background:#f8fafc;padding:16px 20px;border-left:4px solid #dc3545;margin-bottom:24px;border-radius:4px;">
      <p style="margin:0;font-size:14px;color:#444;"><strong>Reason provided:</strong></p>
      <p style="margin:8px 0 0;font-size:14px;color:#666;font-style:italic;">"${reason}"</p>
    </div>

    <p style="margin:0 0 20px;font-size:14px;color:#666;line-height:1.6;">If you have any questions or if this was a mistake, please reach out to us at <strong>info@letslivetours.com</strong> or call us at <strong>+91 77700 88466</strong>.</p>
  `);

  await sendEmail({
    to: customerEmail,
    subject: `Cancellation Request Received — ${bookingId}`,
    html,
  });
}

// ─── Send Booking Cancellation (Staff) ───────────────────────────────────────
export async function sendBookingCancelledStaffEmail(
  staffEmail: string,
  staffName: string,
  customerName: string,
  bookingId: string,
  reason: string
): Promise<void> {
  const html = wrapTemplate(`
    <p style="margin:0 0 16px;font-size:22px;font-weight:700;color:#dc3545;">🚨 Booking Cancelled</p>
    <p style="margin:0 0 20px;font-size:15px;color:#444;line-height:1.7;">
      Hi <strong>${staffName}</strong>,<br/><br/>
      Customer <strong>${customerName}</strong> has just cancelled their booking (<strong>${bookingId}</strong>) from the dashboard.
    </p>

    <div style="background:#fef2f2;border:1px solid #fee2e2;padding:16px 20px;border-radius:8px;margin-bottom:24px;">
      <p style="margin:0 0 6px;font-size:14px;color:#dc2626;font-weight:600;">Cancellation Reason:</p>
      <p style="margin:0;font-size:15px;color:#991b1b;font-style:italic;">"${reason}"</p>
    </div>

    <p style="margin:0;font-size:14px;color:#666;">Please follow up with the customer if necessary and process any required refunds.</p>
  `);

  await sendEmail({
    to: staffEmail,
    subject: `🚨 Booking Cancelled: ${customerName} — ${bookingId}`,
    html,
  });
}

// ─── Cancellation OTP Verification Email (Ops & Founder) ─────────────────────
export async function sendCancellationOtpEmail(params: {
  recipients: string[];
  bookingId: string;
  customerName: string;
  packageName: string;
  otp: string;
  reason: string;
  refundSummary: {
    paidAmount: number;
    flightExcludedAmount: number;
    refundBasePackageAmount: number;
    deductionPercentApplied: number;
    calculatedRefundAmount: number;
    issueAsCoins: boolean;
  };
  requestedByName: string;
}): Promise<void> {
  const { recipients, bookingId, customerName, packageName, otp, reason, refundSummary, requestedByName } = params;
  if (!recipients.length) return;

  const html = wrapTemplate(`
    <p style="margin:0 0 12px;font-size:20px;font-weight:700;color:#b45309;">Cancellation Verification OTP — ${bookingId}</p>
    <p style="margin:0 0 16px;font-size:14px;color:#334155;line-height:1.6;">
      <strong>${requestedByName}</strong> initiated cancellation for <strong>${customerName}</strong> (${packageName}).
    </p>
    <div style="background:#fffbeb;border:1px solid #f59e0b;border-radius:10px;padding:18px;text-align:center;margin:16px 0;">
      <p style="margin:0;font-size:12px;color:#92400e;text-transform:uppercase;letter-spacing:1px;">Ops Cancellation OTP</p>
      <p style="margin:6px 0 0;font-size:30px;font-weight:800;letter-spacing:6px;color:#0f172a;font-family:monospace;">${otp}</p>
      <p style="margin:6px 0 0;font-size:11px;color:#78350f;">Valid for 15 minutes</p>
    </div>
    <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:14px;font-size:13px;color:#334155;">
      <p style="margin:0 0 6px;"><strong>Reason:</strong> ${reason}</p>
      <p style="margin:0 0 4px;">Paid Amount: Rs. ${refundSummary.paidAmount.toLocaleString('en-IN')}</p>
      <p style="margin:0 0 4px;">Flight Excluded (Non-Refundable): Rs. ${refundSummary.flightExcludedAmount.toLocaleString('en-IN')}</p>
      <p style="margin:0 0 4px;">Refundable Package Base: Rs. ${refundSummary.refundBasePackageAmount.toLocaleString('en-IN')}</p>
      <p style="margin:0 0 4px;">Deduction Applied: ${refundSummary.deductionPercentApplied}%</p>
      <p style="margin:6px 0 0;font-weight:700;color:#047857;">Estimated Package Refund${refundSummary.issueAsCoins ? ' (Let\'s Live Coins)' : ''}: Rs. ${refundSummary.calculatedRefundAmount.toLocaleString('en-IN')}</p>
    </div>
  `);

  for (const to of recipients) {
    await sendEmail({
      to,
      subject: `Cancellation OTP (${otp}) — ${bookingId} · ${customerName}`,
      html,
    }).catch(console.error);
  }
}

// ─── Cancellation Approval Request Email to Founder (Shubham) ───────────────
export async function sendCancellationApprovalEmail(params: {
  recipients: string[];
  bookingId: string;
  customerName: string;
  packageName: string;
  reason: string;
  refundSummary: {
    paidAmount: number;
    flightExcludedAmount: number;
    refundBasePackageAmount: number;
    deductionPercentApplied: number;
    calculatedRefundAmount: number;
    issueAsCoins: boolean;
  };
  requestedByName: string;
}): Promise<void> {
  const { recipients, bookingId, customerName, packageName, reason, refundSummary, requestedByName } = params;
  if (!recipients.length) return;

  const html = wrapTemplate(`
    <p style="margin:0 0 12px;font-size:20px;font-weight:700;color:#dc2626;">Approval Required: Booking Cancellation (${bookingId})</p>
    <p style="margin:0 0 16px;font-size:14px;color:#334155;line-height:1.6;">
      Ops team (<strong>${requestedByName}</strong>) verified the cancellation OTP for <strong>${customerName}</strong> — <strong>${packageName}</strong>. Awaiting your approval in Finance Approvals.
    </p>
    <div style="background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:14px;font-size:13px;color:#334155;margin-bottom:16px;">
      <p style="margin:0 0 6px;"><strong>Reason:</strong> ${reason}</p>
      <p style="margin:0 0 4px;">Paid Amount: Rs. ${refundSummary.paidAmount.toLocaleString('en-IN')}</p>
      <p style="margin:0 0 4px;">Flight Excluded: Rs. ${refundSummary.flightExcludedAmount.toLocaleString('en-IN')}</p>
      <p style="margin:0 0 4px;">Package Base: Rs. ${refundSummary.refundBasePackageAmount.toLocaleString('en-IN')}</p>
      <p style="margin:0 0 4px;">Deduction %: ${refundSummary.deductionPercentApplied}%</p>
      <p style="margin:6px 0 0;font-weight:700;color:#047857;">Final Refund${refundSummary.issueAsCoins ? " via Let's Live Coins" : ''}: Rs. ${refundSummary.calculatedRefundAmount.toLocaleString('en-IN')}</p>
    </div>
    <p style="margin:0;font-size:13px;color:#475569;">Please open <strong>Admin &gt; Finance Approvals &gt; Booking Cancellations</strong> to Approve or Reject.</p>
  `);

  for (const to of recipients) {
    await sendEmail({
      to,
      subject: `Approve Booking Cancellation: ${bookingId} — ${customerName}`,
      html,
    }).catch(console.error);
  }
}
