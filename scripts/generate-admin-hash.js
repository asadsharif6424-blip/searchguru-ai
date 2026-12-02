// Generate a SearchGuru admin password hash for Hostinger env vars.
// Usage: node generate-admin-hash.js "YourNewAdminPassword"
// Prints: ADMIN_USERNAME=<name> and ADMIN_PASSWORD_HASH=salt:hexhash
// Format matches server.js exactly: crypto.scryptSync(pw, salt, 64)
// with a 16-byte hex salt. The password is never written to a file —
// only the salt:hash is printed, for pasting into Hostinger env vars.
// Run it on your own machine, pick a strong new password, and keep
// the printed hash private (it goes in Hostinger env vars, not in git).
const crypto = require('crypto');

const pw = process.argv[2];
if (!pw || pw.length < 8) {
  console.error('Usage: node generate-admin-hash.js "YourNewAdminPassword" (min 8 chars)');
  process.exit(1);
}
const username = process.argv[3] || 'asadsg-admin';
const salt = crypto.randomBytes(16).toString('hex');
const hash = crypto.scryptSync(pw, salt, 64).toString('hex');
console.log('ADMIN_USERNAME=' + username);
console.log('ADMIN_PASSWORD_HASH=' + salt + ':' + hash);
console.log('--- verify (should print true): ' +
  crypto.timingSafeEqual(Buffer.from(crypto.scryptSync(pw, salt, 64).toString('hex'), 'hex'), Buffer.from(hash, 'hex')));
