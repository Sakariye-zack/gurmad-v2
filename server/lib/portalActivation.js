const crypto = require('crypto');

// Risk fix 10 — call-back activation code for customer-portal SIGNUP
// accounts (no SMS available). On approval staff read a random 6-digit
// code to the applicant on the verification call; only its salted SHA-256
// hash is stored, with a 7-day expiry and an attempts counter. The account
// waits in status 'pending_activation' until phone + password + code match.
// 5 wrong codes lock it until staff issue a new code (which invalidates the
// old one). Admin-created accounts (POST /customer-portal/accounts) never
// get a code and are active immediately, as before.

const ACTIVATION_TTL_DAYS = 7;
const MAX_ACTIVATION_ATTEMPTS = 5;
const CODE_RE = /^\d{6}$/;

function generateCode() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

function hashCode(code) {
  const salt = crypto.randomBytes(16).toString('hex');
  const h = crypto.createHash('sha256').update(`${salt}:${code}`).digest('hex');
  return `s256$${salt}$${h}`;
}

function verifyCode(code, stored) {
  if (typeof code !== 'string' || !CODE_RE.test(code) || typeof stored !== 'string') return false;
  const [scheme, salt, hex] = stored.split('$');
  if (scheme !== 's256' || !salt || !hex) return false;
  const a = Buffer.from(crypto.createHash('sha256').update(`${salt}:${code}`).digest('hex'), 'hex');
  const b = Buffer.from(hex, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Stores a NEW code for the account (old code invalid from now on), resets
// the attempts counter and the expiry. Returns the plaintext code ONCE.
async function issueActivationCode(client, accountId) {
  const code = generateCode();
  const r = await client.query(
    `UPDATE customer_portal_accounts
     SET activation_code_hash = $1, activation_expires_at = NOW() + ($2 || ' days')::interval, activation_attempts = 0, updated_at = NOW()
     WHERE id = $3 RETURNING activation_expires_at`,
    [hashCode(code), String(ACTIVATION_TTL_DAYS), accountId]);
  return { code, expires_at: r.rows[0] ? r.rows[0].activation_expires_at : null };
}

// 'pending' | 'locked' | 'expired' for a pending_activation account row.
function activationState(acct, now = new Date()) {
  if (Number(acct.activation_attempts || 0) >= MAX_ACTIVATION_ATTEMPTS) return 'locked';
  if (!acct.activation_code_hash) return 'expired';
  if (!acct.activation_expires_at || new Date(acct.activation_expires_at) <= now) return 'expired';
  return 'pending';
}

module.exports = { ACTIVATION_TTL_DAYS, MAX_ACTIVATION_ATTEMPTS, CODE_RE, generateCode, hashCode, verifyCode, issueActivationCode, activationState };
