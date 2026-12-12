'use strict';
// Outbound e-mail (medication reminders). Same provider switch as the
// dog-secret-santa app so one SendGrid account serves both:
//   EMAIL_PROVIDER=off      -> nothing is sent (reminders are logged as skipped)
//   EMAIL_PROVIDER=sendgrid -> Twilio SendGrid v3 API (SENDGRID_API_KEY; EMAIL_FROM must be a verified sender/domain)
//   EMAIL_PROVIDER=resend   -> https://resend.com (RESEND_API_KEY)
//   EMAIL_PROVIDER=smtp     -> any SMTP account via nodemailer (SMTP_HOST/PORT/USER/PASS)

const PROVIDER = (process.env.EMAIL_PROVIDER || 'off').toLowerCase();
const FROM = process.env.EMAIL_FROM || 'FairyHale Kennels <kennel@fairyhale.com>';
const REPLY_TO = process.env.EMAIL_REPLY_TO || undefined;

const enabled = ['resend', 'sendgrid', 'smtp'].includes(PROVIDER);

let smtpTransport = null;
function smtp() {
  if (smtpTransport) return smtpTransport;
  const nodemailer = require('nodemailer');
  const port = Number(process.env.SMTP_PORT || 587);
  smtpTransport = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure: port === 465,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });
  return smtpTransport;
}

// "Name <addr>" -> { email, name }
function parseAddress(s) {
  const m = /^\s*(?:"?([^"<]*?)"?\s*)?<([^>]+)>\s*$/.exec(s || '');
  return m ? { email: m[2].trim(), ...(m[1] ? { name: m[1].trim() } : {}) } : { email: String(s || '').trim() };
}

async function sendSendgrid(msg) {
  const key = process.env.SENDGRID_API_KEY;
  if (!key) throw new Error('SENDGRID_API_KEY is not set');
  const body = {
    personalizations: [{ to: msg.to.map((email) => ({ email })) }],
    from: parseAddress(FROM),
    ...(REPLY_TO ? { reply_to: parseAddress(REPLY_TO) } : {}),
    subject: msg.subject,
    content: [{ type: 'text/plain', value: msg.text }, { type: 'text/html', value: msg.html }],
    tracking_settings: { click_tracking: { enable: false, enable_text: false } },
  };
  const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let detail = '';
    try { const j = await res.json(); detail = (j.errors || []).map((e) => e.message).join('; '); } catch { /* ignore */ }
    throw new Error(`SendGrid ${res.status}${detail ? ': ' + detail : ''}`);
  }
}

async function sendResend(msg) {
  const key = process.env.RESEND_API_KEY;
  if (!key) throw new Error('RESEND_API_KEY is not set');
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: FROM, to: msg.to, reply_to: REPLY_TO, subject: msg.subject, text: msg.text, html: msg.html }),
  });
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json()).message || ''; } catch { /* ignore */ }
    throw new Error(`Resend ${res.status}${detail ? ': ' + detail : ''}`);
  }
}

async function sendSmtp(msg) {
  if (!process.env.SMTP_HOST) throw new Error('SMTP_HOST is not set');
  await smtp().sendMail({ from: FROM, to: msg.to.join(', '), replyTo: REPLY_TO, subject: msg.subject, text: msg.text, html: msg.html });
}

/** @param {{to:string[], subject:string, text:string, html:string}} msg */
async function send(msg) {
  if (!Array.isArray(msg.to) || !msg.to.length) throw new Error('No recipients');
  if (PROVIDER === 'sendgrid') return sendSendgrid(msg);
  if (PROVIDER === 'resend') return sendResend(msg);
  if (PROVIDER === 'smtp') return sendSmtp(msg);
  throw new Error('Email sending is not configured (EMAIL_PROVIDER=off)');
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Reminder e-mail for one scheduled dose. */
function reminderMessage({ animalName, medName, dose, timeLabel, doseIndex, perDay, notes, link, test }) {
  const which = perDay > 1 ? ` (dose ${doseIndex} of ${perDay})` : '';
  const subject = `${test ? '[Test] ' : ''}💊 ${animalName}: ${medName} is due at ${timeLabel}`;
  const text =
`${test ? 'This is a test reminder from the kennel app.\n\n' : ''}It's ${timeLabel} — time for ${animalName}'s ${medName}${dose ? ' ' + dose : ''}${which}.
${notes ? `\nNotes: ${notes}\n` : ''}
Mark it as given on ${animalName}'s page:
${link}

FairyHale Kennels`;
  const html =
`<div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#222">
  ${test ? '<p style="font-size:13px;color:#888;margin:0 0 8px">This is a test reminder from the kennel app.</p>' : ''}
  <h2 style="margin:0 0 12px">💊 ${esc(animalName)}: ${esc(medName)} is due</h2>
  <p>It's <strong>${esc(timeLabel)}</strong> — time for <strong>${esc(animalName)}</strong>'s <strong>${esc(medName)}</strong>${dose ? ' ' + esc(dose) : ''}${esc(which)}.</p>
  ${notes ? `<p style="color:#555">Notes: ${esc(notes)}</p>` : ''}
  <p style="margin:24px 0"><a href="${esc(link)}" style="background:#e23c97;color:#fff;text-decoration:none;padding:12px 20px;border-radius:999px;font-weight:600;display:inline-block">Mark as given 🐾</a></p>
  <p style="font-size:14px;color:#555">Or copy this link: <a href="${esc(link)}">${esc(link)}</a></p>
  <p>FairyHale Kennels</p>
</div>`;
  return { subject, text, html };
}

module.exports = { enabled, provider: PROVIDER, from: FROM, send, reminderMessage };
