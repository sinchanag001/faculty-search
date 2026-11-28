// Email sender. Set SMTP_HOST (+ SMTP_PORT, SMTP_USER, SMTP_PASS, MAIL_FROM, SMTP_SECURE=1 for port 465) to turn it on.
// Without SMTP the app still works: teachers see requests on their dashboard, and the email is logged instead of sent.
let transporter = null;
if (process.env.SMTP_HOST) {
  try {
    transporter = require('nodemailer').createTransport({
      host: process.env.SMTP_HOST, port: Number(process.env.SMTP_PORT) || 587, secure: process.env.SMTP_SECURE === '1',
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
    });
  } catch (e) { console.warn('nodemailer not available:', e.message); }
}
async function send({ to, subject, text }) {
  if (!to) return false;
  if (!transporter) { console.log(`[email not sent, SMTP not configured] to=${to} | ${subject}`); return false; }
  try { await transporter.sendMail({ from: process.env.MAIL_FROM || process.env.SMTP_USER, to, subject, text }); return true; }
  catch (e) { console.error('email failed:', e.message); return false; }
}
module.exports = { send, enabled: !!transporter };
