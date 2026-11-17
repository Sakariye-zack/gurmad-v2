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

// Review round P2-13: keyed hash — HMAC-SHA256 with a server secret
// (ACTIVATION_CODE_SECRET, else the JWT secret the server already refuses
// to start without) over a per-code random salt, so a leaked DB row alone
// is not enough to brute-force the 10^6 code space. Stored as
// h256$salt$hex. The older unkeyed s256$salt$hex format still verifies
// (only ever issued by earlier local builds — never deployed).
function codeSecret() {
  const s = process.env.ACTIVATION_CODE_SECRET || process.env.JWT_SECRET;
  if (!s) throw new Error('No server secret configured for activation codes.');
  return s;
}
const hmacHex = (secret, salt, code) => crypto.createHmac('sha256', secret).update(`${salt}:${code}`).digest('hex');

function hashCode(code, secret = codeSecret()) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `h256$${salt}$${hmacHex(secret, salt, code)}`;
}

function verifyCode(code, stored, secret) {
  if (typeof code !== 'string' || !CODE_RE.test(code) || typeof stored !== 'string') return false;
  const [scheme, salt, hex] = stored.split('$');
  if (!salt || !hex) return false;
  let calc;
  if (scheme === 'h256') calc = hmacHex(secret || codeSecret(), salt, code);
  else if (scheme === 's256') calc = crypto.createHash('sha256').update(`${salt}:${code}`).digest('hex');
  else return false;
  const a = Buffer.from(calc, 'hex');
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
