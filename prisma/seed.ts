/**
 * Database Seed Script
 * Creates initial admin user and sample data for development.
 *
 * Run: npm run prisma:seed
 * Requires: DATABASE_URL set in .env
 */

import { PrismaClient, Role, LessonType, LiveClassStatus } from '@prisma/client';
import * as bcrypt from 'bcryptjs';

const prisma = new PrismaClient();

const BCRYPT_ROUNDS = 12;

async function main() {
  console.log('🌱 Seeding database...');

  // ── Admin user ─────────────────────────────────────────────
  const adminPassword = await bcrypt.hash('Admin@123456', BCRYPT_ROUNDS);
  const admin = await prisma.user.upsert({
    where: { email: 'admin@civiledge.in' },
    update: {},
    create: {
      email: 'admin@civiledge.in',
      passwordHash: adminPassword,
      role: Role.ADMIN,
      isActive: true,
      isEmailVerified: true,
    },
  });
  console.log('✅ Admin user:', admin.email);

  // ── Teacher user ───────────────────────────────────────────
  const teacherPassword = await bcrypt.hash('Teacher@123456', BCRYPT_ROUNDS);
  const teacher = await prisma.user.upsert({
    where: { email: 'teacher@civiledge.in' },
    update: {},
    create: {
      email: 'teacher@civiledge.in',
      phone: '9876543210',
      passwordHash: teacherPassword,
      role: Role.TEACHER,
      isActive: true,
      isEmailVerified: true,
      teacherProfile: {
        create: {
          firstName: 'Dr. Anita',
          lastName: 'Sharma',
          displayName: 'Dr. Anita Sharma',
          bio: 'Expert in Polity & Governance with 15 years of teaching experience.',
          qualification: 'Ph.D. Political Science, JNU',
          specialization: ['Polity', 'Governance', 'Constitution'],
          experience: 15,
        },
      },
    },
    include: { teacherProfile: true },
  });
  console.log('✅ Teacher user:', teacher.email);

  // ── Student user ───────────────────────────────────────────
  const studentPassword = await bcrypt.hash('Student@123456', BCRYPT_ROUNDS);
  const student = await prisma.user.upsert({
    where: { email: 'student@civiledge.in' },
    update: {},
    create: {
      email: 'student@civiledge.in',
      phone: '9876543211',
      passwordHash: studentPassword,
      role: Role.STUDENT,
      isActive: true,
      isEmailVerified: true,
      studentProfile: {
        create: {
          firstName: 'Rahul',
          lastName: 'Sharma',
          displayName: 'Rahul Sharma',
          targetExam: 'UPSC',
          targetYear: 2027,
          city: 'New Delhi',
          state: 'Delhi',
        },
      },
    },
  });
  console.log('✅ Student user:', student.email);

  // ── Course ─────────────────────────────────────────────────
  const course = await prisma.course.upsert({
    where: { slug: 'upsc-gs-foundation-2027' },
    update: {},
    create: {
      title: 'UPSC GS Foundation 2027',
      slug: 'upsc-gs-foundation-2027',
      description: 'Comprehensive foundation course covering all GS papers for UPSC Civil Services Examination 2027. Taught by expert faculty with proven track record.',
      shortDesc: 'Complete UPSC preparation with live classes, recorded lectures, and test series.',
      targetExam: 'UPSC',
      targetYear: 2027,
      language: 'English',
      level: 'Foundation',
      durationMonths: 12,
      price: 24999,
      discountPrice: 18999,
      isPublished: true,
      isFeatured: true,
      maxDevices: 2,
      maxConcurrent: 1,
    },
  });
  console.log('✅ Course:', course.title);

  // ── Subjects ───────────────────────────────────────────────
  const subjects = [
    { title: 'Polity & Governance', order: 1 },
    { title: 'History & Culture', order: 2 },
    { title: 'Geography', order: 3 },
    { title: 'Economy', order: 4 },
    { title: 'Environment & Ecology', order: 5 },
    { title: 'Science & Technology', order: 6 },
    { title: 'Current Affairs', order: 7 },
  ];

  let politySubject = null;
  for (const s of subjects) {
    const subject = await prisma.subject.upsert({
      where: { courseId_slug: { courseId: course.id, slug: s.title.toLowerCase().replace(/[^a-z0-9]+/g, '-') } },
      update: {},
      create: {
        courseId: course.id,
        title: s.title,
        slug: s.title.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
        order: s.order,
      },
    });
    if (s.order === 1) politySubject = subject;
  }
  console.log('✅ Subjects created');

  // ── Module & Lessons ───────────────────────────────────────
  if (politySubject) {
    // Assign the demo teacher to Polity so the teacher dashboard has a course
    if (teacher.teacherProfile) {
      await prisma.teacherSubject.upsert({
        where: { teacherId_subjectId: { teacherId: teacher.teacherProfile.id, subjectId: politySubject.id } },
        update: {},
        create: { teacherId: teacher.teacherProfile.id, subjectId: politySubject.id, courseId: course.id },
      });
    }

    const module1 = await prisma.module.create({
      data: {
        subjectId: politySubject.id,
        title: 'Constitution of India',
        order: 1,
      },
    });

    await prisma.lesson.createMany({
      data: [
        {
          moduleId: module1.id,
          teacherId: teacher.teacherProfile?.id,
          title: 'Introduction to Indian Constitution',
          type: LessonType.RECORDED_VIDEO,
          order: 1,
          isFree: true,
          isPublished: true,
        },
        {
          moduleId: module1.id,
          teacherId: teacher.teacherProfile?.id,
          title: 'Preamble and Its Significance',
          type: LessonType.RECORDED_VIDEO,
          order: 2,
          isPublished: true,
        },
        {
          moduleId: module1.id,
          teacherId: teacher.teacherProfile?.id,
          title: 'Fundamental Rights',
          type: LessonType.RECORDED_VIDEO,
          order: 3,
          isPublished: true,
        },
      ],
    });
    console.log('✅ Module and lessons created');
  }

  // ── Enroll student ─────────────────────────────────────────
  const enrollment = await prisma.courseEnrollment.upsert({
    where: { userId_courseId: { userId: student.id, courseId: course.id } },
    update: {},
    create: {
      userId: student.id,
      courseId: course.id,
      isActive: true,
      expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
      source: 'seed',
    },
  });
  console.log('✅ Student enrolled in course');

  // ── Announcement ───────────────────────────────────────────
  await prisma.announcement.create({
    data: {
      courseId: course.id,
      title: 'Welcome to UPSC GS Foundation 2027!',
      content: 'Welcome to the course. Your live classes will begin from next Monday. Please check the schedule.',
      isPinned: true,
      isPublished: true,
    },
  });
  console.log('✅ Announcement created');

  console.log('\n✨ Database seeded successfully!');
  console.log('\n📋 Test credentials:');
  console.log('   Admin:   admin@civiledge.in     / Admin@123456');
  console.log('   Teacher: teacher@civiledge.in   / Teacher@123456');
  console.log('   Student: student@civiledge.in   / Student@123456');
}

main()
  .catch((e) => {
    console.error('Seed error:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
