// Preloaded (node --import) by the integration and SSRF test scripts: they call the
// in-process app from loopback without a token, so enable the local-dev opt-out and
// keep an inherited NODE_ENV=production from disabling it. An unset NODE_ENV becomes test too, as in
// run-unit-tests.mjs: in-process shell execution needs it. Cross-platform, unlike a `VAR=1 node ...` prefix.
process.env.DASHBOARD_ALLOW_LOOPBACK_NOAUTH = '1';
process.env.MP_AUTH_DEV_MODE = '1';
if (['', 'production'].includes(String(process.env.NODE_ENV || '').trim().toLowerCase())) process.env.NODE_ENV = 'test';
