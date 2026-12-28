import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parsePolicy, sha256b64url, newLinkToken, newLinkId, generatePassword, importAccessKey,
  mintCookie, verifyCookie, decide, safeReturn, readCookie, readCookies, policyCache, cookieName, secureFor, linkPath,
  COOKIE_MAX_AGE, KEEP_MAX_AGE, indexable,
} from '../bin/access-core.mjs';

const PW_HASH = 'scrypt$16384$c2FsdHNhbHRzYWx0c2FsdA$a2V5a2V5a2V5a2V5a2V5a2V5a2V5a2V5a2V5a2U';
const LINK = { id: 'k7qm2x', hash: 'ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0' };
const NOW = 1_800_000_000;
const key = await importAccessKey(new Uint8Array(32).fill(7));
const otherKey = await importAccessKey(new Uint8Array(32).fill(8));

const policy = (extra = {}) => parsePolicy(JSON.stringify({ v: 1, password: PW_HASH, links: [LINK], ...extra })).policy;

test('parsePolicy accepts a v1 file with a password and links', () => {
  const r = parsePolicy(JSON.stringify({ v: 1, password: PW_HASH,
    links: [{ ...LINK, label: 'for Acme', exp: '2027-01-01T00:00:00Z' }] }));
  assert.equal(r.ok, true);
  assert.equal(r.policy.password, PW_HASH);
  assert.equal(r.policy.links[0].id, 'k7qm2x');
  assert.equal(r.policy.links[0].exp, Date.parse('2027-01-01T00:00:00Z') / 1000);
});

test('parsePolicy accepts a private file with no way in', () => {
  const r = parsePolicy('{"v":1}');
  assert.equal(r.ok, true);
  assert.deepEqual(r.policy.links, []);
  assert.equal(r.policy.password, null);
});

test('parsePolicy rejects anything it cannot fully understand (fail closed)', () => {
  for (const bad of ['', 'not json', '[]', 'null', '{"v":2}', '{}', '{"v":"1"}',
    '{"v":1,"password":"plaintext"}', '{"v":1,"password":5}',
    '{"v":1,"links":{}}', '{"v":1,"links":[{"id":"k7qm2x"}]}',
    '{"v":1,"links":[{"id":"BAD ID","hash":"ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0"}]}',
    '{"v":1,"links":[{"id":"k7qm2x","hash":"short"}]}',
    '{"v":1,"links":[{"id":"k7qm2x","hash":"ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0","exp":"soon"}]}',
    '{"v":1,"links":[{"id":"k7qm2x","hash":"ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0"},{"id":"k7qm2x","hash":"ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0"}]}']) {
    assert.equal(parsePolicy(bad).ok, false, `accepted: ${bad}`);
  }
});

test('sha256b64url matches the published digest of "abc"', async () => {
  assert.equal(await sha256b64url('abc'), 'ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0');
});

test('newLinkToken mints a tagged 256-bit token and its stored hash', async () => {
  const { token, hash } = await newLinkToken();
  assert.match(token, /^dkl_[A-Za-z0-9_-]{43}$/);
  assert.equal(hash, await sha256b64url(token));
  assert.notEqual((await newLinkToken()).token, token);
  assert.match(newLinkId(), /^[a-z0-9]{6}$/);
});

test('generatePassword uses four groups from an unambiguous alphabet', () => {
  const p = generatePassword();
  assert.match(p, /^[a-hjkmnp-z2-9]{4}(-[a-hjkmnp-z2-9]{4}){3}$/);
  assert.notEqual(generatePassword(), p);
});

test('a cookie verifies for its slug and credential', async () => {
  const pol = policy();
  const pw = await mintCookie(key, 'draft', 'pw', pol, NOW);
  assert.equal(await verifyCookie(key, 'draft', pw, pol, NOW + 60), 'pw');
  const ln = await mintCookie(key, 'draft', 'k7qm2x', pol, NOW);
  assert.equal(await verifyCookie(key, 'draft', ln, pol, NOW + 60), 'k7qm2x');
});

test('a cookie is refused when anything it is bound to changes', async () => {
  const pol = policy();
  const c = await mintCookie(key, 'draft', 'pw', pol, NOW);
  const [v, cred, exp, mac] = c.split('.');
  assert.equal(await verifyCookie(key, 'other', c, pol, NOW), null, 'other slug');
  assert.equal(await verifyCookie(otherKey, 'draft', c, pol, NOW), null, 'other key');
  assert.equal(await verifyCookie(key, 'draft', `${v}.${cred}.${Number(exp) + 999}.${mac}`, pol, NOW), null, 'stretched expiry');
  assert.equal(await verifyCookie(key, 'draft', `${v}.${cred}.${exp}.${mac.slice(0, -2)}AA`, pol, NOW), null, 'bad mac');
  assert.equal(await verifyCookie(key, 'draft', c, pol, NOW + 8 * 86400), null, 'past 7 days');
  assert.equal(await verifyCookie(key, 'draft', c, policy({ password: PW_HASH.replace('a2V5', 'b2V5') }), NOW), null, 'password changed');
  assert.equal(await verifyCookie(key, 'draft', c, policy({ password: undefined }), NOW), null, 'password removed');
  assert.equal(await verifyCookie(key, 'draft', 'garbage', pol, NOW), null, 'garbage');
});

test('revoking one link drops only that link\'s cookies', async () => {
  const pol = policy({ links: [LINK, { id: 'zz9yy8', hash: 'B'.repeat(43) }] });
  const a = await mintCookie(key, 'draft', 'k7qm2x', pol, NOW);
  const b = await mintCookie(key, 'draft', 'zz9yy8', pol, NOW);
  const revoked = policy({ links: [{ id: 'zz9yy8', hash: 'B'.repeat(43) }] });
  assert.equal(await verifyCookie(key, 'draft', a, revoked, NOW), null);
  assert.equal(await verifyCookie(key, 'draft', b, revoked, NOW), 'zz9yy8');
});

test('a link cookie never outlives the link', async () => {
  const pol = policy({ links: [{ ...LINK, exp: new Date((NOW + 3600) * 1000).toISOString() }] });
  const c = await mintCookie(key, 'draft', 'k7qm2x', pol, NOW);
  assert.equal(await verifyCookie(key, 'draft', c, pol, NOW + 3000), 'k7qm2x');
  assert.equal(await verifyCookie(key, 'draft', c, pol, NOW + 3601), null);
  assert.equal(await mintCookie(key, 'draft', 'k7qm2x', pol, NOW + 3601), null, 'expired link mints nothing');
});

const expOf = (cookie) => Number(cookie.split('.')[2]);

test('a kept link keeps its browser signed in for 400 days; everything else stays at a week', async () => {
  assert.equal(COOKIE_MAX_AGE, 604800);
  assert.equal(KEEP_MAX_AGE, 34560000);
  const kept = policy({ links: [{ ...LINK, keep: true }] });
  assert.equal(kept.links[0].keep, true);
  assert.equal(policy().links[0].keep, false);
  const c = await mintCookie(key, 'draft', 'k7qm2x', kept, NOW);
  assert.equal(expOf(c), NOW + 34560000);
  assert.equal(await verifyCookie(key, 'draft', c, kept, NOW + 399 * 86400), 'k7qm2x');
  assert.equal(await verifyCookie(key, 'draft', c, kept, NOW + 34560000), null);
  assert.equal(expOf(await mintCookie(key, 'draft', 'k7qm2x', policy(), NOW)), NOW + 604800);
  assert.equal(expOf(await mintCookie(key, 'draft', 'pw', kept, NOW)), NOW + 604800, 'a password kept its browser signed in');
});

test('a kept link still ends with the link: its expiry, or its removal', async () => {
  const soon = policy({ links: [{ ...LINK, keep: true, exp: new Date((NOW + 3600) * 1000).toISOString() }] });
  assert.equal(expOf(await mintCookie(key, 'draft', 'k7qm2x', soon, NOW)), NOW + 3600);
  const kept = policy({ links: [{ ...LINK, keep: true }] });
  const c = await mintCookie(key, 'draft', 'k7qm2x', kept, NOW);
  assert.equal(await verifyCookie(key, 'draft', c, policy({ links: [] }), NOW + 60), null);
});

test('a link that is no longer kept stops honoring its long cookie, for good', async () => {
  const kept = policy({ links: [{ ...LINK, keep: true }] });
  const c = await mintCookie(key, 'draft', 'k7qm2x', kept, NOW);
  assert.equal(await verifyCookie(key, 'draft', c, policy(), NOW + 60), null);
  // Not on any later day either, the last week of its 400 included.
  for (const day of [1, 10, 392, 394, 399]) {
    assert.equal(await verifyCookie(key, 'draft', c, policy(), NOW + day * 86400), null, `day ${day}`);
  }
  // Kept again, the same cookie is good again: nothing was lost but the switch.
  assert.equal(await verifyCookie(key, 'draft', c, kept, NOW + 394 * 86400), 'k7qm2x');
  // An ordinary week-long cookie of the same link is untouched.
  const week = await mintCookie(key, 'draft', 'k7qm2x', policy(), NOW);
  assert.equal(await verifyCookie(key, 'draft', week, policy(), NOW + 60), 'k7qm2x');
  assert.equal(await verifyCookie(key, 'draft', week, policy({ links: [{ ...LINK, keep: true }] }), NOW + 60), 'k7qm2x');
});

test('only the boolean true keeps a link', async () => {
  for (const keep of ['yes', 'true', 1, null, {}]) {
    const pol = policy({ links: [{ ...LINK, keep }] });
    assert.equal(pol.links[0].keep, false, JSON.stringify(keep));
    assert.equal(expOf(await mintCookie(key, 'draft', 'k7qm2x', pol, NOW)), NOW + 604800, JSON.stringify(keep));
  }
});

test('decide allows a valid cookie and asks browsers to log in otherwise', async () => {
  const pol = policy();
  const c = await mintCookie(key, 'draft', 'pw', pol, NOW);
  const base = { policy: pol, slug: 'draft', key, now: NOW, method: 'GET', accept: 'text/html,*/*' };
  assert.deepEqual(await decide({ ...base, cookieHeader: `x=1; ${cookieName('draft')}=${c}` }), { action: 'allow', cred: 'pw', via: 'cookie' });
  assert.deepEqual(await decide({ ...base, cookieHeader: '' }), { action: 'login' });
  assert.deepEqual(await decide({ ...base, method: 'HEAD', cookieHeader: '' }), { action: 'login' });
  assert.deepEqual(await decide({ ...base, method: 'POST', cookieHeader: '' }), { action: 'deny' });
  assert.deepEqual(await decide({ ...base, accept: 'application/json', cookieHeader: '' }), { action: 'deny' });
  assert.deepEqual(await decide({ ...base, cookieHeader: `${cookieName('other')}=${c}` }), { action: 'login' });
});

test('decide accepts a dkl_ bearer link token and ignores other bearers', async () => {
  const { token, hash } = await newLinkToken();
  const pol = policy({ links: [{ id: 'ab12cd', hash }] });
  const base = { policy: pol, slug: 'draft', key, now: NOW, method: 'POST', accept: '*/*', cookieHeader: '' };
  assert.deepEqual(await decide({ ...base, authorization: `Bearer ${token}` }), { action: 'allow', cred: 'ab12cd', via: 'bearer' });
  assert.deepEqual(await decide({ ...base, authorization: `bearer ${token}` }), { action: 'allow', cred: 'ab12cd', via: 'bearer' });
  assert.deepEqual(await decide({ ...base, authorization: `Bearer ${token}x` }), { action: 'deny' });
  assert.deepEqual(await decide({ ...base, authorization: 'Bearer app-own-token' }), { action: 'deny' });
  const expired = policy({ links: [{ id: 'ab12cd', hash, exp: new Date((NOW - 1) * 1000).toISOString() }] });
  assert.deepEqual(await decide({ ...base, policy: expired, authorization: `Bearer ${token}` }), { action: 'deny' });
});

test('safeReturn keeps the visitor inside the slug', () => {
  const cases = [
    ['/draft/', '/draft/'], ['/draft/a/b.html?x=1', '/draft/a/b.html?x=1'], ['/draft', '/draft'],
    ['//evil.example/', '/draft/'], ['https://evil.example/draft/', '/draft/'], ['/other/', '/draft/'],
    ['/drafty/', '/draft/'], ['/draft/../other/', '/draft/'], ['/draft/./x', '/draft/'],
    ['/draft\\x', '/draft/'], ['/draft/%0d%0aSet-Cookie', '/draft/'], ['/draft/\nx', '/draft/'],
    ['', '/draft/'], [undefined, '/draft/'], ['/draft//x', '/draft/'],
  ];
  for (const [input, want] of cases) assert.equal(safeReturn('draft', input), want, `input ${JSON.stringify(input)}`);
});

test('readCookie finds one cookie in a header', () => {
  assert.equal(readCookie('a=1; dk_access_draft=v1.pw.1.x; b=2', 'dk_access_draft'), 'v1.pw.1.x');
  assert.equal(readCookie('dk_access_drafts=nope', 'dk_access_draft'), null);
  assert.equal(readCookie(undefined, 'dk_access_draft'), null);
});

test('secureFor marks cookies Secure on public hosts and https, never on LAN or loopback', () => {
  assert.equal(secureFor('1', 'lan:8080', 'http'), true);
  assert.equal(secureFor('0', 'name.docklets.dev', 'https'), false);
  assert.equal(secureFor('auto', '192.168.1.5:8080', 'https'), true);
  assert.equal(secureFor('auto', 'name.docklets.dev', 'http'), true);
  for (const host of ['192.168.1.5:8080', 'localhost:18080', '127.0.0.1', '[::1]:8080', 'mybox:8080', 'mybox.local', '',
    'nas.lan', 'box.home.arpa', 'svc.internal:8080', 'pi.localdomain', 'router.home']) {
    assert.equal(secureFor('auto', host, 'http'), false, host);
  }
});

test('linkPath puts the token in the fragment, never the path or query', () => {
  assert.equal(linkPath('draft', 'dkl_abc'), '/draft/#dkl_abc');
});

test('a docklet is listed in search engines only when it is public, and in listed mode only when marked', () => {
  const cases = [
    ['all', false, false, true], ['all', false, true, true],
    ['listed', false, false, false], ['listed', false, true, true],
    ['all', true, true, false], ['listed', true, true, false],
  ];
  for (const [mode, isPrivate, marked, want] of cases) {
    assert.equal(indexable({ mode, private: isPrivate, marked }), want, JSON.stringify({ mode, isPrivate, marked }));
  }
  // An unknown mode reads as the default.
  assert.equal(indexable({ mode: 'nonsense', private: false, marked: false }), true);
});

test('a planted cookie of the same name does not hide the real one', async () => {
  const key = await importAccessKey(new Uint8Array(32).fill(7));
  const policy = parsePolicy(JSON.stringify({ v: 1, password: 'scrypt$16384$c2FsdA$aGFzaA' })).policy;
  const now = 1_700_000_000;
  const good = await mintCookie(key, 'draft', 'pw', policy, now);
  const name = cookieName('draft');
  const base = { policy, slug: 'draft', key, now, method: 'GET', accept: 'text/html' };
  assert.deepEqual(readCookies(`${name}=x; other=1; ${name}=${good}`, name), ['x', good]);
  assert.deepEqual(await decide({ ...base, cookieHeader: `${name}=x; ${name}=${good}` }), { action: 'allow', cred: 'pw', via: 'cookie' });
  // Only a handful are tried: a header stuffed with junk is not worth more work.
  const stuffed = `${Array.from({ length: 5 }, (_, i) => `${name}=junk${i}`).join('; ')}; ${name}=${good}`;
  assert.equal(readCookies(stuffed, name).length, 5);
  assert.deepEqual(await decide({ ...base, cookieHeader: stuffed }), { action: 'login' });
  assert.equal(readCookie(`${name}=x; ${name}=${good}`, name), 'x');
});

test('the policy cache holds slug names only, and starts over when full', () => {
  const c = policyCache(3);
  c.set('casey', 1);
  c.set('cAsEy', 2);
  c.set('Notes.txt', 3);
  assert.equal(c.get('casey'), 1);
  assert.equal(c.get('cAsEy'), undefined);
  assert.equal(c.size, 1);
  c.set('b', 2); c.set('c', 3);
  assert.equal(c.size, 3);
  c.set('d', 4);
  assert.equal(c.size, 1);
  assert.equal(c.get('d'), 4);
});
