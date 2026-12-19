#!/usr/bin/env node
// Read-only inventory of every API endpoint and the role list / permission keys that gate it.
// Usage: node scripts/permissions_inventory.js > ../docs/superpowers/specs/permissions-inventory.csv
// No DB writes, no network: it only loads the route modules and walks their Express stacks.
const fs = require('fs');
const path = require('path');

const idx = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
const varToFile = {};
for (const m of idx.matchAll(/const\s+(\w+)\s*=\s*require\('\.\/routes\/([\w]+)'\)/g)) varToFile[m[1]] = m[2];
const mounts = []; // [prefix, file]
for (const m of idx.matchAll(/app\.use\('(\/api\/v2[^']*)',\s*(?:(\w+)|require\('\.\/routes\/(\w+)'\))\)/g)) {
  const file = m[3] || varToFile[m[2]];
  if (file) mounts.push([m[1], file]);
}

const csvCell = (v) => `"${String(v).replace(/"/g, '""')}"`;
const rows = [['method', 'path', 'file', 'gate', 'roles_or_permissions']];

// Express 4: recover the mount path of a nested router from its compiled regexp.
function mountPath(layer) {
  if (layer.keys && layer.keys.length === 0 && layer.regexp && layer.regexp.fast_slash) return '';
  let src = layer.regexp ? layer.regexp.source : '';
  src = src.replace('^\\/', '/').replace('\\/?(?=\\/|$)', '').replace(/\\\//g, '/');
  (layer.keys || []).forEach((k) => { src = src.replace('(?:([^/]+?))', ':' + k.name); });
  return src.replace(/\$$/, '');
}

// Gates declared with router.use(...) apply to every route registered AFTER them,
// so walk in definition order and carry the gate forward (and into nested routers).
function walk(stack, prefix, file, inherited) {
  let gate = inherited || { roles: null, perms: null, auth: false };
  for (const layer of stack) {
    if (layer.route) {
      const handlers = layer.route.stack.map((l) => l.handle);
      const roleMw = handlers.find((h) => h.requiredRoles);
      const permMw = handlers.find((h) => h.requiredPermissions);
      const roles = roleMw ? roleMw.requiredRoles : gate.roles;
      const perms = permMw ? permMw.requiredPermissions : gate.perms;
      const hasAuth = gate.auth || handlers.some((h) => h.name === 'authenticateToken');
      const kind = perms ? 'permission' : roles ? 'role' : hasAuth ? 'authenticated-only' : 'NONE';
      const list = perms ? perms.join('|') : roles ? ['admin', ...roles.filter((r) => r !== 'admin')].join('|') : '';
      for (const method of Object.keys(layer.route.methods)) {
        rows.push([method.toUpperCase(), prefix + layer.route.path, file, kind, list]);
      }
    } else if (layer.name === 'router' && layer.handle && layer.handle.stack) {
      walk(layer.handle.stack, prefix + mountPath(layer), file, { ...gate });
    } else if (layer.handle) {
      if (layer.handle.requiredRoles) gate = { ...gate, roles: layer.handle.requiredRoles };
      if (layer.handle.requiredPermissions) gate = { ...gate, perms: layer.handle.requiredPermissions };
      if (layer.handle.name === 'authenticateToken') gate = { ...gate, auth: true };
    }
  }
}

for (const [prefix, file] of mounts) {
  const router = require(path.join(__dirname, '..', 'routes', file));
  if (router && router.stack) walk(router.stack, prefix, file, null);
}
rows.sort((a, b) => (a[2] + a[1] + a[0]).localeCompare(b[2] + b[1] + b[0]));
process.stdout.write(rows.map((r) => r.map(csvCell).join(',')).join('\n') + '\n');
process.exit(0);
