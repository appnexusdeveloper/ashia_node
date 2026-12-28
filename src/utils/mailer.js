'use strict';
/**
 * Mail facade on nodemailer. MAIL_MAILER=log writes the message to storage/logs/mail.log (no network) like Laravel's log mailer;
 * `array` discards; `smtp` uses MAIL_HOST/PORT/USERNAME/PASSWORD (MAIL_SCHEME=smtps => implicit TLS); `sendmail` uses MAIL_SENDMAIL_PATH.
 */
const fs = require('node:fs');
const path = require('node:path');
const nodemailer = require('nodemailer');
const config = require('../config');

let transport = null;
function getTransport() {
  if (transport) return transport;
  const m = config.mail;
  switch (m.default) {
    case 'smtp': {
      const secure = m.scheme === 'smtps' || m.port === 465;
      transport = nodemailer.createTransport({ host: m.host, port: m.port, secure, auth: m.username ? { user: m.username, pass: m.password } : undefined });
      break;
    }
    case 'sendmail': transport = nodemailer.createTransport({ sendmail: true, path: m.sendmail_path }); break;
    case 'array': transport = nodemailer.createTransport({ jsonTransport: true }); break;
    case 'log': default: transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
  }
  return transport;
}

async function send({ to, subject, text, html }) {
  const OpsLog = require('../services/OpsLog');
  let info;
  try {
    info = await getTransport().sendMail({ from: `"${config.mail.from.name}" <${config.mail.from.address}>`, to, subject, text, html });
  } catch (e) { await OpsLog.message('Email', to, subject, 'Failed', e.message); throw e; }
  await OpsLog.message('Email', to, subject, 'Sent');
  if (config.mail.default === 'log') {
    // Message bodies hold codes and links: they are written to the log in local development only.
    const local = ['local', 'development', 'testing', 'test'].includes(String(config.app.env).toLowerCase()) && process.env.NODE_ENV !== 'production' && !process.env.RENDER;
    const body = !local ? JSON.stringify({ to, subject, body: '[not logged]' }) : info.message ? info.message.toString() : JSON.stringify({ to, subject, text });
    try {
      fs.mkdirSync(config.paths.logs, { recursive: true });
      fs.appendFileSync(path.join(config.paths.logs, 'mail.log'), `[${new Date().toISOString()}] mail.${'INFO'}: ${body}\n`);
    } catch (_) { /* logging must never break the request */ }
  }
  return info;
}

const Mail = {
  /** Mail::raw($text, fn($m) => $m->to($email)->subject($subject)) */
  raw(text, { to, subject }) { return send({ to, subject, text }); },
  send,
};
module.exports = Mail;
