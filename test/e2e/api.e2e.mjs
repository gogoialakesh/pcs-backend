/**
 * End-to-end API test: auth, permissions, courses, purchases, live classes,
 * video playback and platform protections, run against a real backend.
 *
 * Needs a backend started against a DISPOSABLE database (its name must contain
 * "e2e" or "test") with emails and recording switched off — see README.md here.
 *
 *   DATABASE_URL=postgresql://…/civil_services_e2e npm run test:e2e
 *
 * Creates its own users and courses (suffixed with a run id), so it can be
 * re-run against the same database.
 */
import crypto from 'node:crypto';
import os from 'node:os';
import prismaPkg from '@prisma/client';
import bcrypt from 'bcryptjs';

const { PrismaClient } = prismaPkg;
const API = process.env.E2E_API_URL || 'http://localhost:4100/api/v1';
const RZP_KEY_SECRET = process.env.E2E_RAZORPAY_KEY_SECRET || 'e2e_key_secret_123';
const RZP_WEBHOOK_SECRET = process.env.E2E_RAZORPAY_WEBHOOK_SECRET || 'e2e_webhook_secret_123';
const CRON_SECRET = process.env.E2E_CRON_SECRET || 'e2e_cron_secret';

const dbName = (process.env.DATABASE_URL || '').split('/').pop()?.split('?')[0] || '';
if (!/e2e|test/i.test(dbName)) {
  console.error(`Refusing to run: DATABASE_URL must point at a disposable database (got "${dbName || 'none'}").`);
  process.exit(2);
}

const prisma = new PrismaClient();
const RUN = Date.now().toString(36);
const results = [];
let currentGroup = '';

// ─── tiny harness ────────────────────────────────────────────
function group(name) { currentGroup = name; console.log(`\n▸ ${name}`); }
async function test(name, fn) {
  try {
    await fn();
    results.push({ group: currentGroup, name, ok: true });
    console.log(`  ✓ ${name}`);
  } catch (err) {
    results.push({ group: currentGroup, name, ok: false, error: err.message });
    console.log(`  ✗ ${name}\n      ${err.message}`);
  }
}
function expect(cond, msg) { if (!cond) throw new Error(msg); }
function expectStatus(res, status, code) {
  const statuses = [].concat(status);
  expect(statuses.includes(res.status),
    `expected HTTP ${statuses.join('/')}${code ? ` ${code}` : ''}, got ${res.status} ${res.body?.code || ''} ${res.body?.message || ''}`.trim());
  if (code) expect(res.body?.code === code, `expected code ${code}, got ${res.body?.code} (${res.body?.message})`);
}

async function api(method, path, { token, body, device, headers = {}, raw, base = API } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (device) h['X-Device-ID'] = device;
  if (body !== undefined && !raw) h['Content-Type'] = 'application/json';
  const res = await fetch(base + path, {
    method,
    headers: h,
    body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
    redirect: 'manual',
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed, data: parsed?.data, headers: res.headers };
}

const decodeJwt = (t) => JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString());
const phone = () => '9' + String(crypto.randomInt(100000000, 999999999));
const inOneHour = (h = 1) => new Date(Date.now() + h * 3600_000).toISOString();

async function login(email, password, device) {
  const res = await api('POST', '/auth/login', { body: { email, password, deviceId: device } });
  expectStatus(res, [200, 201]);
  return res.data;
}

/** A verified student created directly in the database (fast, no email). */
async function makeStudent(tag, password = 'Student@123456', rounds = 4) {
  const email = `e2e.${tag}.${RUN}@example.com`;
  const user = await prisma.user.create({
    data: {
      email, phone: phone(), role: 'STUDENT', isEmailVerified: true,
      passwordHash: await bcrypt.hash(password, rounds),
      studentProfile: { create: { firstName: 'E2E', lastName: tag, displayName: `E2E ${tag}` } },
    },
  });
  return { id: user.id, email, password };
}

// ─── state shared between steps ──────────────────────────────
const S = {};

async function main() {
  const ping = await fetch(API + '/admin/ping').catch(() => null);
  if (!ping?.ok) throw new Error(`Backend not reachable at ${API}`);

  // ════════════════════════════════════════════════════════════
  group('Authentication');

  S.admin = await login('admin@civiledge.in', 'Admin@123456', 'e2e-admin-device');
  S.teacherA = await login('teacher@civiledge.in', 'Teacher@123456', 'e2e-teacher-a');
  S.s1 = { email: `e2e.s1.${RUN}@example.com`, password: 'Student@123456', phone: phone() };

  await test('weak password is rejected at registration', async () => {
    const r = await api('POST', '/auth/register', { body: { email: `weak.${RUN}@example.com`, phone: phone(), password: 'password', firstName: 'Weak', lastName: 'Pass' } });
    expectStatus(r, 400);
  });

  await test('registration cannot set its own role', async () => {
    const r = await api('POST', '/auth/register', { body: { email: `role.${RUN}@example.com`, phone: phone(), password: 'Strong@1234', firstName: 'Role', lastName: 'Try', role: 'ADMIN' } });
    expectStatus(r, 400);
  });

  await test('student registers and must verify email first', async () => {
    const r = await api('POST', '/auth/register', { body: { email: S.s1.email, phone: S.s1.phone, password: S.s1.password, firstName: 'Asha', lastName: 'Student' } });
    expectStatus(r, [200, 201]);
    expect(r.data.requiresEmailVerification === true, 'expected requiresEmailVerification');
    expect(!r.data.accessToken, 'registration must not hand out tokens');
  });

  await test('duplicate email is refused', async () => {
    const r = await api('POST', '/auth/register', { body: { email: S.s1.email, phone: phone(), password: S.s1.password, firstName: 'Dup', lastName: 'User' } });
    expectStatus(r, 409, 'USER_ALREADY_EXISTS');
  });

  await test('unverified account cannot sign in', async () => {
    const r = await api('POST', '/auth/login', { body: { email: S.s1.email, password: S.s1.password, deviceId: 's1-dev1' } });
    expectStatus(r, 403, 'EMAIL_NOT_VERIFIED');
  });

  await test('email verification link works once', async () => {
    const user = await prisma.user.findUnique({ where: { email: S.s1.email } });
    S.s1.id = user.id;
    const token = crypto.randomBytes(32).toString('hex');
    await prisma.emailVerification.updateMany({ where: { userId: user.id }, data: { isUsed: true } });
    await prisma.emailVerification.create({
      data: { userId: user.id, type: 'EMAIL_VERIFY', tokenHash: crypto.createHash('sha256').update(token).digest('hex'), expiresAt: new Date(Date.now() + 3600_000) },
    });
    expectStatus(await api('POST', '/auth/verify-email', { body: { token } }), [200, 201]);
    expectStatus(await api('POST', '/auth/verify-email', { body: { token } }), 400, 'INVALID_VERIFICATION_TOKEN');
  });

  await test('student sign-in requires a device id', async () => {
    const r = await api('POST', '/auth/login', { body: { email: S.s1.email, password: S.s1.password } });
    expectStatus(r, 400, 'DEVICE_ID_REQUIRED');
  });

  await test('student signs in and /auth/me returns the account', async () => {
    S.s1.auth = await login(S.s1.email, S.s1.password, 's1-dev1');
    const me = await api('GET', '/auth/me', { token: S.s1.auth.accessToken });
    expectStatus(me, 200);
    expect(JSON.stringify(me.data).includes(S.s1.email), 'me does not contain the email');
    expect(!JSON.stringify(me.data).includes('passwordHash'), 'me leaks passwordHash');
  });

  await test('refresh token rotates and the old one stops working', async () => {
    const r1 = await api('POST', '/auth/refresh', { body: { refreshToken: S.s1.auth.refreshToken } });
    expectStatus(r1, [200, 201]);
    const r2 = await api('POST', '/auth/refresh', { body: { refreshToken: S.s1.auth.refreshToken } });
    expectStatus(r2, 401, 'INVALID_REFRESH_TOKEN');
    S.s1.auth = { ...S.s1.auth, ...r1.data };
  });

  await test('a refresh token can only be redeemed once, even concurrently', async () => {
    const fresh = await login(S.s1.email, S.s1.password, 's1-dev1');
    const attempts = await Promise.all(Array.from({ length: 5 }, () => api('POST', '/auth/refresh', { body: { refreshToken: fresh.refreshToken } })));
    const ok = attempts.filter((a) => a.status === 200 || a.status === 201);
    expect(ok.length === 1, `${ok.length} of 5 concurrent refreshes succeeded with the same token`);
    S.s1.auth = { ...fresh, ...ok[0].data };
  });

  await test('third device is refused when 2 are already signed in', async () => {
    S.s1.auth2 = await login(S.s1.email, S.s1.password, 's1-dev2');
    const r = await api('POST', '/auth/login', { body: { email: S.s1.email, password: S.s1.password, deviceId: 's1-dev3' } });
    expectStatus(r, 403, 'MAX_DEVICES_EXCEEDED');
    expect(Array.isArray(r.body?.data?.devices), 'device list missing from the refusal');
  });

  S.s3 = await makeStudent('lock', 'Locked@123456');
  await test('locked account does not reveal whether a guessed password is right', async () => {
    for (let i = 0; i < 5; i++) {
      await api('POST', '/auth/login', { body: { email: S.s3.email, password: `Wrong@${i}xx1`, deviceId: 's3-dev' } });
    }
    const wrong = await api('POST', '/auth/login', { body: { email: S.s3.email, password: 'Wrong@9xx1', deviceId: 's3-dev' } });
    const right = await api('POST', '/auth/login', { body: { email: S.s3.email, password: S.s3.password, deviceId: 's3-dev' } });
    expect(!right.data?.accessToken, 'locked account still signed in');
    expect(wrong.status === right.status && wrong.body?.code === right.body?.code,
      `while locked, a wrong password gives ${wrong.status} ${wrong.body?.code} but the right one gives ${right.status} ${right.body?.code}`);
  });

  await test('password reset works, unlocks the account and revokes old sessions', async () => {
    const before = await prisma.refreshToken.count({ where: { userId: S.s3.id, isRevoked: false } });
    const generic = await api('POST', '/auth/forgot-password', { body: { email: `nobody.${RUN}@example.com` } });
    expectStatus(generic, [200, 201]);
    const token = crypto.randomBytes(32).toString('hex');
    await prisma.passwordResetToken.create({
      data: { userId: S.s3.id, tokenHash: crypto.createHash('sha256').update(token).digest('hex'), expiresAt: new Date(Date.now() + 3600_000) },
    });
    expectStatus(await api('POST', '/auth/reset-password', { body: { token, newPassword: 'Reset@123456' } }), [200, 201]);
    expectStatus(await api('POST', '/auth/reset-password', { body: { token, newPassword: 'Reset@654321' } }), 400, 'INVALID_RESET_TOKEN');
    const after = await prisma.refreshToken.count({ where: { userId: S.s3.id, isRevoked: false } });
    expect(after === 0, `expected no live refresh tokens after reset (before ${before}, after ${after})`);
    await login(S.s3.email, 'Reset@123456', 's3-dev');
  });

  await test('unknown email and wrong password take similar time (no account discovery by timing)', async () => {
    const time = async (email) => {
      const t = performance.now();
      await api('POST', '/auth/login', { body: { email, password: 'Nope@12345', deviceId: 'timing' } });
      return performance.now() - t;
    };
    // Real accounts are hashed with BCRYPT_ROUNDS (12), so the timing account must be too
    const timingUser = await makeStudent('timing', 'Student@123456', Number(process.env.BCRYPT_ROUNDS) || 12);
    const known = [], unknown = [];
    for (let i = 0; i < 3; i++) { known.push(await time(timingUser.email)); unknown.push(await time(`ghost${i}.${RUN}@example.com`)); }
    const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
    expect(avg(unknown) > avg(known) * 0.5, `unknown email answered in ${avg(unknown).toFixed(0)}ms vs ${avg(known).toFixed(0)}ms for a real account`);
  });

  await test('tampered and unsigned tokens are rejected', async () => {
    const [h, p, sig] = S.s1.auth.accessToken.split('.');
    const payload = { ...decodeJwt(S.s1.auth.accessToken), role: 'ADMIN' };
    const forged = `${h}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${sig}`;
    expectStatus(await api('GET', '/admin/dashboard', { token: forged }), 401);
    const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.`;
    expectStatus(await api('GET', '/admin/dashboard', { token: none }), 401);
  });

  await test('role checks: anonymous 401, student and teacher 403 on admin routes', async () => {
    expectStatus(await api('GET', '/admin/dashboard'), 401);
    expectStatus(await api('GET', '/admin/dashboard', { token: S.s1.auth.accessToken }), 403);
    expectStatus(await api('GET', '/admin/dashboard', { token: S.teacherA.accessToken }), 403);
    expectStatus(await api('GET', '/users', { token: S.s1.auth.accessToken }), 403);
    expectStatus(await api('GET', '/admin/dashboard', { token: S.admin.accessToken }), 200);
  });

  await test('signed-out device loses access immediately', async () => {
    const dev = (await prisma.device.findFirst({ where: { userId: S.s1.id, deviceId: 's1-dev2' } }));
    expectStatus(await api('DELETE', `/devices/my/${dev.id}`, { token: S.s1.auth.accessToken }), [200, 204]);
    expectStatus(await api('GET', '/auth/me', { token: S.s1.auth2.accessToken }), 401, 'DEVICE_SIGNED_OUT');
    S.s1.auth2 = await login(S.s1.email, S.s1.password, 's1-dev2');
  });

  // ════════════════════════════════════════════════════════════
  group('Courses and curriculum');

  const tb = await api('POST', '/users/teachers', { token: S.admin.accessToken, body: { email: `e2e.teacherb.${RUN}@example.com`, firstName: 'Bina', lastName: 'Teacher' } });
  expectStatus(tb, [200, 201]);
  S.teacherB = await login(`e2e.teacherb.${RUN}@example.com`, tb.data.temporaryPassword, 'e2e-teacher-b');
  S.teacherAUserId = decodeJwt(S.teacherA.accessToken).sub;

  await test('course type must be RECORDED or LIVE', async () => {
    expectStatus(await api('POST', '/courses', { token: S.admin.accessToken, body: { title: `Bad type ${RUN}`, type: 'HYBRID', price: 100 } }), 400);
  });

  await test('admin creates a recorded course and a live course', async () => {
    const r = await api('POST', '/courses', { token: S.admin.accessToken, body: { title: `E2E Recorded ${RUN}`, type: 'RECORDED', price: 999, discountPrice: 499 } });
    const l = await api('POST', '/courses', { token: S.admin.accessToken, body: { title: `E2E Live ${RUN}`, type: 'LIVE', price: 1500 } });
    const d = await api('POST', '/courses', { token: S.admin.accessToken, body: { title: `E2E Draft ${RUN}`, price: 10 } });
    expectStatus(r, [200, 201]); expectStatus(l, [200, 201]); expectStatus(d, [200, 201]);
    expect(r.data.type === 'RECORDED' && l.data.type === 'LIVE' && d.data.type === 'RECORDED', 'course types not stored as sent (default should be RECORDED)');
    S.R = r.data; S.L = l.data; S.D = d.data;
  });

  await test('teacher cannot create a course', async () => {
    expectStatus(await api('POST', '/courses', { token: S.teacherA.accessToken, body: { title: `Teacher course ${RUN}`, price: 1 } }), 403);
  });

  await test('live course: subject → module → lessons; uploaded-video lessons refused', async () => {
    const sub = await api('POST', `/courses/${S.L.id}/subjects`, { token: S.admin.accessToken, body: { title: 'Polity Live' } });
    expectStatus(sub, [200, 201]); S.Lsub = sub.data;
    const mod = await api('POST', `/courses/subjects/${S.Lsub.id}/modules`, { token: S.admin.accessToken, body: { title: 'Week 1' } });
    expectStatus(mod, [200, 201]); S.Lmod = mod.data;
    expectStatus(await api('POST', `/courses/modules/${S.Lmod.id}/lessons`, { token: S.admin.accessToken, body: { title: 'Uploaded video', type: 'RECORDED_VIDEO' } }), 400, 'LIVE_COURSE_NO_UPLOADS');
    const pdf = await api('POST', `/courses/modules/${S.Lmod.id}/lessons`, { token: S.admin.accessToken, body: { title: 'Class notes', type: 'PDF' } });
    expectStatus(pdf, [200, 201]); S.Lpdf = pdf.data;
    expectStatus(await api('PATCH', `/courses/lessons/${S.Lpdf.id}`, { token: S.admin.accessToken, body: { isPublished: true } }), 200);
  });

  await test('recorded course: live-class lessons refused, video lesson allowed', async () => {
    const sub = await api('POST', `/courses/${S.R.id}/subjects`, { token: S.admin.accessToken, body: { title: 'History' } });
    const mod = await api('POST', `/courses/subjects/${sub.data.id}/modules`, { token: S.admin.accessToken, body: { title: 'Ancient India' } });
    S.Rsub = sub.data; S.Rmod = mod.data;
    expectStatus(await api('POST', `/courses/modules/${S.Rmod.id}/lessons`, { token: S.admin.accessToken, body: { title: 'Live', type: 'LIVE_CLASS' } }), 400, 'RECORDED_COURSE_NO_LIVE');
    const vid = await api('POST', `/courses/modules/${S.Rmod.id}/lessons`, { token: S.admin.accessToken, body: { title: 'Indus Valley', type: 'RECORDED_VIDEO' } });
    expectStatus(vid, [200, 201]); S.Rlesson = vid.data;
    expectStatus(await api('PATCH', `/courses/lessons/${S.Rlesson.id}`, { token: S.admin.accessToken, body: { isPublished: true } }), 200);
  });

  await test('assigned teacher sees the live course, other teacher does not', async () => {
    expectStatus(await api('POST', `/courses/subjects/${S.Lsub.id}/teachers`, { token: S.admin.accessToken, body: { teacherId: S.teacherAUserId } }), [200, 201]);
    const a = await api('GET', '/teacher/courses', { token: S.teacherA.accessToken });
    const b = await api('GET', '/teacher/courses', { token: S.teacherB.accessToken });
    expect(a.data.some((c) => c.id === S.L.id), 'teacher A does not see the course');
    expect(!b.data.some((c) => c.id === S.L.id), 'teacher B sees a course they are not assigned to');
  });

  await test('teacher cannot edit a course they are not assigned to', async () => {
    expectStatus(await api('POST', `/courses/subjects/${S.Lsub.id}/modules`, { token: S.teacherB.accessToken, body: { title: 'Intruder' } }), 403);
    expectStatus(await api('PATCH', `/courses/lessons/${S.Lpdf.id}`, { token: S.teacherB.accessToken, body: { title: 'Hijacked' } }), 403);
    expectStatus(await api('POST', `/materials/lesson/${S.Lpdf.id}/upload-url`, { token: S.teacherB.accessToken, body: { fileName: 'x.pdf', mimeType: 'application/pdf', fileSize: 1000 } }), 403);
  });

  await test('publish rules: thumbnail always; preview video only for recorded courses', async () => {
    expectStatus(await api('PATCH', `/courses/${S.L.id}`, { token: S.admin.accessToken, body: { isPublished: true } }), 400, 'THUMBNAIL_REQUIRED');
    expectStatus(await api('PATCH', `/courses/${S.L.id}`, { token: S.admin.accessToken, body: { thumbnailUrl: 'https://example.com/live.jpg', isPublished: true } }), 200);
    expectStatus(await api('PATCH', `/courses/${S.R.id}`, { token: S.admin.accessToken, body: { thumbnailUrl: 'https://example.com/rec.jpg', isPublished: true } }), 400, 'PREVIEW_VIDEO_REQUIRED');
    // A finished video for the recorded lesson (stands in for an upload)
    S.Rvideo = await prisma.video.create({
      data: { lessonId: S.Rlesson.id, title: 'Indus Valley', providerName: 'r2', providerVideoId: `videos/e2e/${RUN}.mp4`, status: 'READY', durationSeconds: 60 },
    });
    // A refused publish saves nothing, so the thumbnail is sent again
    expectStatus(await api('PATCH', `/courses/${S.R.id}`, { token: S.admin.accessToken, body: { thumbnailUrl: 'https://example.com/rec.jpg', previewLessonId: S.Rlesson.id, isPublished: true } }), 200);
  });

  await test('catalog filters by course type and hides drafts', async () => {
    const live = await api('GET', `/courses?type=LIVE&limit=50&search=${RUN}`);
    const rec = await api('GET', `/courses?type=RECORDED&limit=50&search=${RUN}`);
    const ids = (r) => r.data.data.map((c) => c.id);
    expect(ids(live).includes(S.L.id) && !ids(live).includes(S.R.id), 'LIVE filter wrong');
    expect(ids(rec).includes(S.R.id) && !ids(rec).includes(S.L.id), 'RECORDED filter wrong');
    expect(!ids(rec).includes(S.D.id), 'draft course is listed publicly');
    expectStatus(await api('GET', `/courses/public/${S.D.id}`), 404);
    expectStatus(await api('GET', `/courses?search=${encodeURIComponent("' OR 1=1 --")}`), 200);
  });

  // ════════════════════════════════════════════════════════════
  group('Purchases and enrolment');

  S.s2 = await makeStudent('s2');
  S.s2.auth = await login(S.s2.email, S.s2.password, 's2-dev1');

  await test('student buys the live course (test payment) and sees Subject → Module → lessons', async () => {
    expectStatus(await api('POST', '/payments/mock-purchase', { token: S.s1.auth.accessToken, body: { courseId: S.L.id } }), [200, 201]);
    expectStatus(await api('POST', '/payments/mock-purchase', { token: S.s1.auth.accessToken, body: { courseId: S.L.id } }), 400, 'ALREADY_ENROLLED');
    const learn = await api('GET', `/student/courses/${S.L.id}/learn`, { token: S.s1.auth.accessToken });
    expectStatus(learn, 200);
    const lessons = learn.data.subjects.flatMap((s) => s.modules.flatMap((m) => m.lessons));
    expect(learn.data.subjects[0]?.modules[0]?.lessons?.some((l) => l.id === S.Lpdf.id), 'lesson not under its subject/module');
    expect(lessons.length === 1, `expected only the published lesson, got ${lessons.length}`);
  });

  await test('student without enrolment cannot open course content', async () => {
    expectStatus(await api('GET', `/student/courses/${S.L.id}/learn`, { token: S.s2.auth.accessToken }), 403, 'NOT_ENROLLED');
  });

  await test('Razorpay verify: forged signature refused, valid one grants access once', async () => {
    const orderId = `order_e2e_${RUN}`;
    const sub = await prisma.subscription.create({ data: { userId: S.s1.id, courseId: S.R.id, status: 'PENDING', amount: 499, currency: 'INR' } });
    await prisma.payment.create({ data: { userId: S.s1.id, subscriptionId: sub.id, courseId: S.R.id, provider: 'razorpay', providerOrderId: orderId, amount: 499, currency: 'INR', status: 'PENDING' } });
    const paymentId = `pay_e2e_${RUN}`;
    const sig = crypto.createHmac('sha256', RZP_KEY_SECRET).update(`${orderId}|${paymentId}`).digest('hex');
    expectStatus(await api('POST', '/payments/verify', { token: S.s1.auth.accessToken, body: { razorpayOrderId: orderId, razorpayPaymentId: paymentId, razorpaySignature: 'f'.repeat(64) } }), 400, 'PAYMENT_VERIFICATION_FAILED');
    expectStatus(await api('POST', '/payments/verify', { token: S.s2.auth.accessToken, body: { razorpayOrderId: orderId, razorpayPaymentId: paymentId, razorpaySignature: sig } }), 404, 'PAYMENT_NOT_FOUND');
    expectStatus(await api('POST', '/payments/verify', { token: S.s1.auth.accessToken, body: { razorpayOrderId: orderId, razorpayPaymentId: paymentId, razorpaySignature: sig } }), [200, 201]);
    expectStatus(await api('POST', '/payments/verify', { token: S.s1.auth.accessToken, body: { razorpayOrderId: orderId, razorpayPaymentId: paymentId, razorpaySignature: sig } }), [200, 201]);
    expectStatus(await api('GET', `/student/courses/${S.R.id}/learn`, { token: S.s1.auth.accessToken }), 200);
    expect((await prisma.subscription.findUnique({ where: { id: sub.id } })).status === 'ACTIVE', 'subscription not active');
  });

  await test('Razorpay webhook: bad signature refused, wrong amount does not grant access', async () => {
    const body = (amount, orderId) => JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: `pay_wh_${RUN}`, order_id: orderId, amount } } } });
    const bad = body(49900, 'order_x');
    expectStatus(await api('POST', '/payments/webhook/razorpay', { raw: bad, headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': 'deadbeef' } }), 403, 'INVALID_WEBHOOK_SIGNATURE');
    const orderId = `order_e2e_wh_${RUN}`;
    const sub = await prisma.subscription.create({ data: { userId: S.s2.id, courseId: S.R.id, status: 'PENDING', amount: 499, currency: 'INR' } });
    await prisma.payment.create({ data: { userId: S.s2.id, subscriptionId: sub.id, courseId: S.R.id, provider: 'razorpay', providerOrderId: orderId, amount: 499, currency: 'INR', status: 'PENDING' } });
    const cheap = body(100, orderId);
    const sig = crypto.createHmac('sha256', RZP_WEBHOOK_SECRET).update(cheap).digest('hex');
    expectStatus(await api('POST', '/payments/webhook/razorpay', { raw: cheap, headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': sig } }), [200, 201]);
    expectStatus(await api('GET', `/student/courses/${S.R.id}/learn`, { token: S.s2.auth.accessToken }), 403, 'NOT_ENROLLED');
  });

  // ════════════════════════════════════════════════════════════
  group('Admin payments');

  // What the admin page should show, worked out the slow, obvious way.
  async function expectedPayments(status) {
    const courses = await prisma.course.findMany({ select: { id: true, type: true } });
    const ids = (t) => courses.filter((c) => c.type === t).map((c) => c.id);
    const base = status ? { status } : {};
    return {
      all: await prisma.payment.count({ where: base }),
      subscription: await prisma.payment.count({ where: { ...base, courseId: { in: ids('LIVE') } } }),
      purchase: await prisma.payment.count({ where: { ...base, courseId: { in: ids('RECORDED') } } }),
      revenue: async (t) => prisma.payment.aggregate({
        where: { status: 'SUCCESS', provider: { not: 'mock' }, courseId: { in: ids(t) } }, _sum: { amount: true }, _count: true,
      }),
    };
  }

  await test('tab counts match the database, with and without a status filter', async () => {
    for (const status of [undefined, 'SUCCESS', 'PENDING']) {
      const qs = status ? `&status=${status}` : '';
      const r = await api('GET', `/payments/admin/all?limit=5${qs}`, { token: S.admin.accessToken });
      expectStatus(r, 200);
      const want = await expectedPayments(status);
      for (const k of ['all', 'subscription', 'purchase']) {
        expect(r.data.counts[k] === want[k], `${status || 'any'} ${k}: got ${r.data.counts[k]}, expected ${want[k]}`);
      }
    }
  });

  await test('a category tab lists only its own payments, newest first, paged', async () => {
    const want = await expectedPayments();
    for (const [category, type] of [['subscription', 'LIVE'], ['purchase', 'RECORDED']]) {
      const r = await api('GET', `/payments/admin/all?category=${category}&limit=100`, { token: S.admin.accessToken });
      expectStatus(r, 200);
      expect(r.data.pagination.total === want[category], `${category} total ${r.data.pagination.total}, expected ${want[category]}`);
      expect(r.data.data.length === Math.min(100, want[category]), `${category} returned ${r.data.data.length} rows`);
      expect(r.data.data.every((p) => p.courseType === type), `${category} tab contains another type`);
      const times = r.data.data.map((p) => new Date(p.createdAt).getTime());
      expect(times.every((t, i) => i === 0 || times[i - 1] >= t), `${category} not newest first`);
      if (want[category] >= 2) {
        const page2 = await api('GET', `/payments/admin/all?category=${category}&limit=1&page=2`, { token: S.admin.accessToken });
        expect(page2.data.data[0]?.id === r.data.data[1].id, `${category} page 2 is not the second payment`);
      }
    }
    const live = await api('GET', '/payments/admin/all?category=subscription', { token: S.admin.accessToken });
    expect(live.data.data.some((p) => p.courseId === S.L.id), 'the live-course purchase above is not under Subscribed');
  });

  await test('category revenue matches the database; unknown status is refused', async () => {
    const want = await expectedPayments();
    for (const [category, type] of [['subscription', 'LIVE'], ['purchase', 'RECORDED']]) {
      const r = await api('GET', `/payments/admin/revenue?category=${category}`, { token: S.admin.accessToken });
      expectStatus(r, 200);
      const agg = await want.revenue(type);
      expect(Number(r.data.totalRevenue) === Number(agg._sum.amount ?? 0), `${category} revenue ${r.data.totalRevenue}, expected ${agg._sum.amount ?? 0}`);
      expect(r.data.totalPayments === agg._count, `${category} payments ${r.data.totalPayments}, expected ${agg._count}`);
    }
    expectStatus(await api('GET', '/payments/admin/all?status=BOGUS', { token: S.admin.accessToken }), 400, 'INVALID_STATUS');
    expectStatus(await api('GET', '/payments/admin/revenue', { token: S.s1.auth.accessToken }), 403);
  });

  // ════════════════════════════════════════════════════════════
  group('Live classes');

  await test('live classes cannot be scheduled on a recorded course', async () => {
    expectStatus(await api('POST', '/live', { token: S.admin.accessToken, body: { courseId: S.R.id, teacherId: S.teacherAUserId, title: 'Nope', scheduledStart: inOneHour(), scheduledEnd: inOneHour(2) } }), 400, 'RECORDED_COURSE_NO_LIVE');
  });

  await test('assigned teacher schedules a class; unassigned teacher cannot', async () => {
    const r = await api('POST', '/teacher/live', { token: S.teacherA.accessToken, body: { courseId: S.L.id, subjectId: S.Lsub.id, title: `Lecture ${RUN}`, scheduledStart: inOneHour(), scheduledEnd: inOneHour(2) } });
    expectStatus(r, [200, 201]); S.cls = r.data;
    expectStatus(await api('POST', '/teacher/live', { token: S.teacherB.accessToken, body: { courseId: S.L.id, title: 'Intruder class', scheduledStart: inOneHour(), scheduledEnd: inOneHour(2) } }), 403);
  });

  await test('students cannot join before the class starts', async () => {
    expectStatus(await api('POST', `/live/${S.cls.id}/join`, { token: S.s1.auth.accessToken }), 403, 'CLASS_NOT_LIVE');
  });

  await test("another teacher cannot start someone else's class", async () => {
    expectStatus(await api('POST', `/live/${S.cls.id}/start`, { token: S.teacherB.accessToken }), 403);
  });

  await test('teacher starts the class with full room rights', async () => {
    const r = await api('POST', `/live/${S.cls.id}/start`, { token: S.teacherA.accessToken });
    expectStatus(r, [200, 201]);
    const g = decodeJwt(r.data.token).video;
    expect(g.room === S.cls.livekitRoomName && g.roomAdmin && g.canPublish, `teacher grants wrong: ${JSON.stringify(g)}`);
    expect(!JSON.stringify(r.data).includes(process.env.LIVEKIT_API_SECRET || '¤'), 'LiveKit secret leaked');
  });

  await test('enrolled student joins watch-only; non-enrolled student is refused', async () => {
    const r = await api('POST', `/live/${S.cls.id}/join`, { token: S.s1.auth.accessToken });
    expectStatus(r, [200, 201]);
    const g = decodeJwt(r.data.token).video;
    expect(g.roomJoin && g.canSubscribe && g.canPublish === false && !g.roomAdmin, `student grants wrong: ${JSON.stringify(g)}`);
    expectStatus(await api('POST', `/live/${S.cls.id}/join`, { token: S.s2.auth.accessToken }), 403, 'COURSE_ACCESS_DENIED');
  });

  await test('class lists: student sees it, students cannot list every class', async () => {
    const mine = await api('GET', '/live/student/upcoming', { token: S.s1.auth.accessToken });
    expect(mine.data.some((c) => c.id === S.cls.id), 'live class missing from student list');
    const other = await api('GET', '/live/student/upcoming', { token: S.s2.auth.accessToken });
    expect(!other.data.some((c) => c.id === S.cls.id), 'non-enrolled student sees the class');
    expectStatus(await api('GET', '/live/upcoming', { token: S.s2.auth.accessToken }), 403);
  });

  await test('attendance: class teacher sees it, other teachers and students do not', async () => {
    const a = await api('GET', `/teacher/live/${S.cls.id}/attendance`, { token: S.teacherA.accessToken });
    expectStatus(a, 200);
    expect(a.data.some((x) => x.user?.email === S.s1.email || x.userId === S.s1.id), 'attendance missing the student');
    expectStatus(await api('GET', `/live/${S.cls.id}/attendance`, { token: S.teacherA.accessToken }), 200);
    expectStatus(await api('GET', `/teacher/live/${S.cls.id}/attendance`, { token: S.teacherB.accessToken }), 403);
    expectStatus(await api('GET', `/live/${S.cls.id}/attendance`, { token: S.teacherB.accessToken }), 403);
    expectStatus(await api('GET', `/live/${S.cls.id}/attendance`, { token: S.s1.auth.accessToken }), 403);
  });

  await test('teacher ends the class; no joining or restarting afterwards', async () => {
    expectStatus(await api('POST', `/live/${S.cls.id}/end`, { token: S.teacherA.accessToken }), [200, 201]);
    expectStatus(await api('POST', `/live/${S.cls.id}/join`, { token: S.s1.auth.accessToken }), 403, 'CLASS_NOT_LIVE');
    expectStatus(await api('POST', `/live/${S.cls.id}/start`, { token: S.teacherA.accessToken }), 400, 'CLASS_ALREADY_ENDED');
  });

  await test('maintenance job runs only with the scheduler secret', async () => {
    expectStatus(await api('GET', '/cron/maintenance'), 404);
    const r = await api('GET', '/cron/maintenance', { headers: { Authorization: `Bearer ${CRON_SECRET}` } });
    expectStatus(r, 200);
    expect(typeof r.data.refreshTokensDeleted === 'number', 'no maintenance summary');
  });

  await test('scheduler endpoint is hidden without the secret', async () => {
    expectStatus(await api('GET', '/live/cron/reminders'), 404);
    expectStatus(await api('GET', '/live/cron/reminders', { headers: { Authorization: 'Bearer wrong' } }), 404);
    expectStatus(await api('GET', '/live/cron/reminders', { headers: { Authorization: `Bearer ${CRON_SECRET}` } }), 200);
  });

  // ════════════════════════════════════════════════════════════
  group('Video playback');

  await test('playback needs a registered device', async () => {
    expectStatus(await api('GET', `/videos/${S.Rvideo.id}/playback`, { token: S.s1.auth.accessToken }), 403, 'DEVICE_ID_REQUIRED');
    expectStatus(await api('GET', `/videos/${S.Rvideo.id}/playback`, { token: S.s1.auth.accessToken, device: 'unknown-device' }), 403, 'DEVICE_NOT_REGISTERED');
  });

  await test('enrolled student plays with a short-lived link; heartbeat keeps it alive', async () => {
    const r = await api('GET', `/videos/${S.Rvideo.id}/playback`, { token: S.s1.auth.accessToken, device: 's1-dev1' });
    expectStatus(r, 200);
    expect(r.data.signedUrl && r.data.tokenId, 'no signed URL / token');
    expect(!JSON.stringify(r.data).includes('providerVideoId'), 'storage key leaked');
    S.playToken = r.data.tokenId;
    expectStatus(await api('POST', `/videos/${S.playToken}/heartbeat`, { token: S.s1.auth.accessToken }), 204);
    expectStatus(await api('POST', `/videos/${S.playToken}/heartbeat`, { token: S.s2.auth.accessToken }), 403);
  });

  await test('second device is refused while the first is playing', async () => {
    const r = await api('GET', `/videos/${S.Rvideo.id}/playback`, { token: S.s1.auth2.accessToken, device: 's1-dev2' });
    expect(r.status === 403 && /CONCURRENT/.test(r.body?.code || ''), `expected a concurrent-playback refusal, got ${r.status} ${r.body?.code}`);
  });

  await test('ended session stops heartbeats; non-enrolled student cannot play', async () => {
    expectStatus(await api('POST', `/videos/${S.playToken}/end`, { token: S.s1.auth.accessToken }), 204);
    expectStatus(await api('POST', `/videos/${S.playToken}/heartbeat`, { token: S.s1.auth.accessToken }), 403, 'PLAYBACK_SESSION_ENDED');
    expectStatus(await api('GET', `/videos/${S.Rvideo.id}/playback`, { token: S.s2.auth.accessToken, device: 's2-dev1' }), 403, 'COURSE_ACCESS_DENIED');
  });

  await test('playback records the IP the proxy vouches for, never one a client made up', async () => {
    const spoofed = '203.0.113.9';
    const play = async (base) => {
      const r = await api('GET', `/videos/${S.Rvideo.id}/playback`, { token: S.s1.auth.accessToken, device: 's1-dev1', base, headers: { 'X-Forwarded-For': spoofed } });
      expectStatus(r, 200);
      const session = await prisma.videoPlaybackSession.findUnique({ where: { tokenId: r.data.tokenId } });
      expectStatus(await api('POST', `/videos/${r.data.tokenId}/end`, { token: S.s1.auth.accessToken }), 204);
      return session.ipAddress;
    };
    // Through the local proxy (loopback), the forwarded IP is the visitor's.
    expect(await play(API) === spoofed, 'loopback proxy header not used');
    // From anywhere else the header is ignored.
    const lan = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
    if (!lan) { console.log('      (no LAN address; direct-connection half skipped)'); return; }
    const recorded = await play(API.replace(/\/\/[^/:]+/, `//${lan.address}`));
    expect(recorded !== spoofed, `a direct client set its own IP (${recorded})`);
    expect(recorded?.endsWith(lan.address), `expected the socket address ${lan.address}, got ${recorded}`);
  });

  await test('public course preview plays without signing in', async () => {
    const r = await api('GET', `/videos/course-preview/${S.R.id}`);
    expectStatus(r, 200);
    expect(r.data.signedUrl, 'no preview link');
  });

  await test('videos cannot be uploaded into a live course', async () => {
    const r = await api('POST', `/videos/lessons/${S.Lpdf.id}/r2`, { token: S.admin.accessToken, body: { title: 'x', fileName: 'x.mp4', mimeType: 'video/mp4', fileSize: 1000 } });
    expectStatus(r, [400, 503]);
    if (r.status === 400) expect(r.body.code === 'LIVE_COURSE_NO_UPLOADS', `got ${r.body.code}`);
  });

  // ════════════════════════════════════════════════════════════
  group('Platform protections');

  await test('security headers are set', async () => {
    const r = await api('GET', '/admin/ping');
    expect(r.headers.get('x-content-type-options') === 'nosniff', 'nosniff missing');
    expect(r.headers.get('x-frame-options') === 'DENY', 'frame protection missing');
    expect(!r.headers.get('x-powered-by'), 'x-powered-by exposed');
  });

  await test('unknown origin gets no CORS permission (and no server error)', async () => {
    const r = await api('GET', '/admin/ping', { headers: { Origin: 'https://evil.example' } });
    expect(!r.headers.get('access-control-allow-origin'), 'evil origin allowed');
    expect(r.status < 500, `CORS refusal returned HTTP ${r.status}`);
    const ok = await api('GET', '/admin/ping', { headers: { Origin: 'http://localhost:3000' } });
    expect(ok.headers.get('access-control-allow-origin') === 'http://localhost:3000', 'frontend origin not allowed');
  });

  await test('malformed offline-sync body is refused cleanly', async () => {
    const r = await api('POST', '/videos/offline-sync', { token: S.s1.auth.accessToken, body: { data: 'not-an-array' } });
    expectStatus(r, 400);
  });

  await test('password-reset requests are rate limited', async () => {
    let last;
    for (let i = 0; i < 4; i++) last = await api('POST', '/auth/forgot-password', { body: { email: `rl.${RUN}@example.com` } });
    expectStatus(last, 429);
  });
}

main()
  .catch((err) => { results.push({ group: 'setup', name: 'setup', ok: false, error: err.message }); console.error(`\nSetup failed: ${err.message}`); })
  .finally(async () => {
    await prisma.$disconnect();
    const failed = results.filter((r) => !r.ok);
    console.log(`\n${results.length - failed.length} passed, ${failed.length} failed (run ${RUN})`);
    for (const f of failed) console.log(`  ✗ [${f.group}] ${f.name}: ${f.error}`);
    process.exit(failed.length ? 1 : 0);
  });
