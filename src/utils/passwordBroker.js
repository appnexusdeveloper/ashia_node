'use strict';
/**
 * Illuminate Auth Passwords\PasswordBroker equivalent (table `password_reset_tokens`: email, token(bcrypt), created_at;
 * expire 60 min, throttle 60 s - config/auth.php). Statuses mirror Laravel's Password:: constants.
 */
const crypto = require('node:crypto');
const config = require('../config');
const Hash = require('./hash');
const Mail = require('./mailer');
const registry = require('../routes/registry');

const Password = {
  PASSWORD_RESET: 'passwords.reset',
  RESET_LINK_SENT: 'passwords.sent',
  INVALID_USER: 'passwords.user',
  INVALID_TOKEN: 'passwords.token',
  RESET_THROTTLED: 'passwords.throttled',
};

const table = () => config.auth.passwords.table;
const db = () => require('../models');

function randomToken(n = 64) {
  const a = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const b = crypto.randomBytes(n); let s = '';
  for (let i = 0; i < n; i++) s += a[b[i] % a.length];
  return s;
}

async function findUserByEmail(email) {
  const { sequelize, User, Sequelize } = db();
  const { fn, col, where } = Sequelize;
  return User.findOne({ where: where(fn('lower', col('email')), String(email).toLowerCase()) });
}

async function record(email) {
  const { sequelize } = db();
  const [rows] = await sequelize.query(`SELECT email, token, created_at FROM ${table()} WHERE email = :email`, { replacements: { email } });
  return rows[0] || null;
}

async function deleteExisting(email) {
  const { sequelize } = db();
  await sequelize.query(`DELETE FROM ${table()} WHERE email = :email`, { replacements: { email } });
}

const toDate = (v) => (v instanceof Date ? v : new Date(String(v).includes('T') ? v : String(v).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(v)) ? '' : 'Z')));

async function sendResetLink({ email }) {
  const user = await findUserByEmail(email);
  if (!user) return Password.INVALID_USER;
  const rec = await record(user.email);
  if (rec && Date.now() < toDate(rec.created_at).getTime() + config.auth.passwords.throttle * 1000) return Password.RESET_THROTTLED;
  const token = randomToken(64);
  await deleteExisting(user.email);
  const { sequelize } = db();
  await sequelize.query(`INSERT INTO ${table()} (email, token, created_at) VALUES (:email, :token, :created_at)`, { replacements: { email: user.email, token: await Hash.make(token), created_at: new Date() } });
  const url = registry.route('password.reset', { token, email: user.email });
  const expire = config.auth.passwords.expire;
  await Mail.send({
    to: user.email,
    subject: 'Reset Password Notification',
    text: `Hello!\n\nYou are receiving this email because we received a password reset request for your account.\n\nReset Password: ${url}\n\nThis password reset link will expire in ${expire} minutes.\n\nIf you did not request a password reset, no further action is required.\n\nRegards,\n${config.app.name}`,
    html: `<p>Hello!</p><p>You are receiving this email because we received a password reset request for your account.</p><p><a href="${url}">Reset Password</a></p><p>This password reset link will expire in ${expire} minutes.</p><p>If you did not request a password reset, no further action is required.</p><p>Regards,<br>${config.app.name}</p>`,
  });
  return Password.RESET_LINK_SENT;
}

/** @param callback async (user, password) => void */
async function reset({ email, password, token }, callback) {
  const user = await findUserByEmail(email);
  if (!user) return Password.INVALID_USER;
  const rec = await record(user.email);
  const exists = rec && toDate(rec.created_at).getTime() + config.auth.passwords.expire * 60 * 1000 > Date.now() && await Hash.check(token, rec.token);
  if (!exists) return Password.INVALID_TOKEN;
  await callback(user, password);
  await deleteExisting(user.email);
  return Password.PASSWORD_RESET;
}

module.exports = Object.assign(Password, { sendResetLink, reset, findUserByEmail });
