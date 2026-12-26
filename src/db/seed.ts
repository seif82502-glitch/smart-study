import { and, eq, sql } from 'drizzle-orm';
import { db } from './index.ts';
import {
  academicYears,
  grades,
  lessons,
  ministryAssessments,
  ministryMonitorLogs,
  subjects,
  units,
} from './schema.ts';
import {
  MOE_PORTALS,
  SEED_ACADEMIC_YEARS,
  SEED_ASSESSMENTS,
  SEED_CURRICULUM,
  SEED_GRADES,
} from './seed-data.ts';

let seedComplete = false;
let seedInProgress = false;

export async function ensureSeeded(): Promise<void> {
  // Share only simple state between Worker requests, never a pending Promise
  // whose continuation belongs to another request context.
  while (seedInProgress) {
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
  if (seedComplete) return;

  seedInProgress = true;
  try {
    await runIdempotentSeed();
    seedComplete = true;
  } finally {
    seedInProgress = false;
  }
}

export async function runIdempotentSeed(): Promise<void> {
  try {
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS textbooks (
        id SERIAL PRIMARY KEY,
        title TEXT NOT NULL,
        academic_year TEXT NOT NULL,
        stage TEXT NOT NULL,
        grade_code TEXT NOT NULL,
        term INTEGER NOT NULL,
        subject_code TEXT NOT NULL,
        subject_name_ar TEXT NOT NULL,
        subject_name_en TEXT NOT NULL,
        source_url TEXT NOT NULL,
        source_domain TEXT NOT NULL,
        uploaded_at TIMESTAMP NOT NULL DEFAULT NOW(),
        version TEXT NOT NULL,
        permission_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
        verification_status TEXT NOT NULL DEFAULT 'pending_review',
        local_file_path TEXT NOT NULL,
        extracted_text TEXT NOT NULL DEFAULT '',
        uploaded_by_uid TEXT NOT NULL
      )
    `);
    await db.execute(sql`
      ALTER TABLE textbooks ADD COLUMN IF NOT EXISTS permission_confirmed BOOLEAN NOT NULL DEFAULT FALSE
    `);
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS local_auth_accounts (
        id SERIAL PRIMARY KEY,
        user_uid TEXT NOT NULL UNIQUE REFERENCES users(uid) ON DELETE CASCADE,
        email_normalized TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS local_auth_sessions (
        token_hash TEXT PRIMARY KEY,
        user_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
        expires_at TIMESTAMP NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    await db.execute(sql`
      CREATE INDEX IF NOT EXISTS local_auth_sessions_user_uid_idx ON local_auth_sessions(user_uid)
    `);
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS local_password_resets (
        token_hash TEXT PRIMARY KEY,
        user_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
        expires_at TIMESTAMP NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    await db.execute(sql`
      CREATE INDEX IF NOT EXISTS local_password_resets_user_uid_idx ON local_password_resets(user_uid)
    `);
    await db.execute(sql`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS semester INTEGER NOT NULL DEFAULT 1
    `);
    await db.execute(sql`
      ALTER TABLE curriculum_versions ADD COLUMN IF NOT EXISTS semester INTEGER NOT NULL DEFAULT 1
    `);
    await db.execute(sql`
      ALTER TABLE ai_conversations ADD COLUMN IF NOT EXISTS academic_year TEXT NOT NULL DEFAULT '2026-2027'
    `);
    await db.execute(sql`
      ALTER TABLE ai_conversations ADD COLUMN IF NOT EXISTS semester INTEGER NOT NULL DEFAULT 1
    `);
    await db.execute(sql`
      ALTER TABLE ai_conversations ADD COLUMN IF NOT EXISTS teamily_thread_id TEXT
    `);
    await db.execute(sql`
      ALTER TABLE ai_conversations ADD COLUMN IF NOT EXISTS teamily_run_id TEXT
    `);
    await db.execute(sql`
      ALTER TABLE practice_exams ADD COLUMN IF NOT EXISTS academic_year TEXT NOT NULL DEFAULT '2026-2027'
    `);
    await db.execute(sql`ALTER TABLE users ALTER COLUMN academic_year SET DEFAULT '2026-2027'`);
    await db.execute(sql`ALTER TABLE subjects ALTER COLUMN academic_year SET DEFAULT '2026-2027'`);
    await db.execute(sql`ALTER TABLE curriculum_versions ALTER COLUMN academic_year SET DEFAULT '2026-2027'`);
    await db.execute(sql`ALTER TABLE ministry_assessments ALTER COLUMN academic_year SET DEFAULT '2026-2027'`);
    await db.execute(sql`ALTER TABLE ai_conversations ALTER COLUMN academic_year SET DEFAULT '2026-2027'`);
    await db.execute(sql`ALTER TABLE practice_exams ALTER COLUMN academic_year SET DEFAULT '2026-2027'`);

    await db.execute(sql`CREATE INDEX IF NOT EXISTS subjects_grade_year_idx ON subjects(grade_code, academic_year)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS units_subject_term_order_idx ON units(subject_id, semester, order_index)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS lessons_unit_verified_idx ON lessons(unit_id, source_verified)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS textbooks_catalog_lookup_idx ON textbooks(academic_year, grade_code, term, verification_status, subject_code)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS assessments_grade_year_term_idx ON ministry_assessments(grade_code, academic_year, semester, is_official_verified, publication_date DESC)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS assessments_subject_year_term_idx ON ministry_assessments(subject_code, academic_year, semester, is_official_verified, publication_date DESC)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS student_progress_user_lesson_idx ON student_progress(user_uid, lesson_id)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS student_progress_user_completed_idx ON student_progress(user_uid, completed)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS saved_summaries_user_created_idx ON saved_summaries(user_uid, created_at DESC)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS saved_summaries_user_lesson_created_idx ON saved_summaries(user_uid, lesson_id, created_at DESC)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS ai_conversations_user_curriculum_recent_idx ON ai_conversations(user_uid, grade_code, academic_year, semester, updated_at DESC)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS practice_exams_user_curriculum_recent_idx ON practice_exams(user_uid, grade_code, academic_year, semester, created_at DESC)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS curriculum_versions_subject_year_term_idx ON curriculum_versions(subject_id, academic_year, semester, status, created_at DESC)`);

    // 1. Academic years
    for (const yr of SEED_ACADEMIC_YEARS) {
      await db
        .insert(academicYears)
        .values(yr)
        .onConflictDoNothing({ target: academicYears.code });
    }

    // 2. Grades (Prep 1-3 & Sec 1-3)
    for (const g of SEED_GRADES) {
      await db
        .insert(grades)
        .values(g)
        .onConflictDoUpdate({
          target: grades.code,
          set: {
            stage: g.stage,
            nameAr: g.nameAr,
            nameEn: g.nameEn,
            shortAr: g.shortAr,
            shortEn: g.shortEn,
            orderIndex: g.orderIndex,
          },
        });
    }

    // 3. Subjects, Units & Lessons (idempotent by subject.code)
    for (const subj of SEED_CURRICULUM) {
      const existingSubj = await db
        .select()
        .from(subjects)
        .where(eq(subjects.code, subj.code))
        .limit(1);

      let subjectId: number;
      if (existingSubj.length > 0) {
        subjectId = existingSubj[0].id;
      } else {
        const insertedSubj = await db
          .insert(subjects)
          .values({
            code: subj.code,
            gradeCode: subj.gradeCode,
            nameAr: subj.nameAr,
            nameEn: subj.nameEn,
            track: subj.track,
            languageTrack: subj.languageTrack,
            academicYear: '2026-2027',
            descriptionAr: subj.descriptionAr,
            descriptionEn: subj.descriptionEn,
            officialBookUrlAr: subj.officialBookUrlAr,
            officialBookUrlEn: subj.officialBookUrlEn,
            iconKey: subj.iconKey,
          })
          .returning();
        subjectId = insertedSubj[0].id;

        for (const u of subj.units) {
          const insertedUnit = await db
            .insert(units)
            .values({
              subjectId,
              semester: u.semester,
              orderIndex: u.orderIndex,
              titleAr: u.titleAr,
              titleEn: u.titleEn,
              descriptionAr: u.descriptionAr,
              descriptionEn: u.descriptionEn,
            })
            .returning();

          const unitId = insertedUnit[0].id;
          for (const l of u.lessons) {
            await db.insert(lessons).values({
              unitId,
              chapterAr: l.chapterAr,
              chapterEn: l.chapterEn,
              orderIndex: l.orderIndex,
              titleAr: l.titleAr,
              titleEn: l.titleEn,
              contentAr: l.contentAr,
              contentEn: l.contentEn,
              isOfficialEn: l.isOfficialEn,
              learningObjectivesAr: l.learningObjectivesAr,
              learningObjectivesEn: l.learningObjectivesEn,
              keyDefinitionsAr: l.keyDefinitionsAr,
              keyDefinitionsEn: l.keyDefinitionsEn,
              formulasRules: l.formulasRules,
              exercisesAr: l.exercisesAr,
              exercisesEn: l.exercisesEn,
              revisionNotesAr: l.revisionNotesAr,
              revisionNotesEn: l.revisionNotesEn,
              officialSourceUrl: l.officialSourceUrl,
              sourceVerified: false,
              publishedDate: l.publishedDate,
              versionNumber: 1,
            });
          }

          const seededSubject = await db.select({ id: subjects.id }).from(subjects).where(eq(subjects.code, subj.code)).limit(1);
          if (seededSubject.length > 0) {
            const seededUnits = await db.select({ id: units.id }).from(units).where(eq(units.subjectId, seededSubject[0].id));
            const seededUnitIds = seededUnits.map((unit) => unit.id);
            for (const unitId of seededUnitIds) {
              await db
                .update(lessons)
                .set({ sourceVerified: false })
                .where(and(eq(lessons.unitId, unitId), eq(lessons.versionNumber, 1)));
            }
          }
        }
      }
    }

    // 4. Official Ministry Assessments (seed if empty)
    const existingAssessments = await db
      .select({ id: ministryAssessments.id })
      .from(ministryAssessments)
      .limit(1);
    if (existingAssessments.length === 0) {
      for (const a of SEED_ASSESSMENTS) {
        await db.insert(ministryAssessments).values({ ...a, isOfficialVerified: false });
      }
    }
    for (const assessment of SEED_ASSESSMENTS) {
      await db
        .update(ministryAssessments)
        .set({ isOfficialVerified: false })
        .where(eq(ministryAssessments.titleAr, assessment.titleAr));
    }

    // 5. Initial MOE monitor log entry if empty
    const existingLogs = await db
      .select({ id: ministryMonitorLogs.id })
      .from(ministryMonitorLogs)
      .limit(1);
    if (existingLogs.length === 0) {
      await db.insert(ministryMonitorLogs).values({
        targetUrl: MOE_PORTALS.assessments,
        status: 'success',
        discoveredCount: 3,
        discoveredResourcesJson: [
          {
            title: 'بوابة الكتب الدراسية الإلكترونية — وزارة التربية والتعليم',
            url: MOE_PORTALS.studentBooks,
            type: 'portal',
            discoveredVia: 'verified_official_directory',
          },
          {
            title: 'بوابة الأداءات والتقييمات الأسبوعية والشهرية',
            url: MOE_PORTALS.assessments,
            type: 'assessments_portal',
            discoveredVia: 'verified_official_directory',
          },
          {
            title: 'بوابة التعليم الإلكتروني الرسمية',
            url: MOE_PORTALS.elearning,
            type: 'elearning_portal',
            discoveredVia: 'verified_official_directory',
          },
        ],
        notes: 'Initial official Egyptian Ministry of Education portal directory verified.',
      });
    }
  } catch (error) {
    const detail = error instanceof Error
      ? {
          name: error.name,
          message: error.message,
          code: (error as NodeJS.ErrnoException).code,
          severity: (error as any).severity,
          detail: (error as any).detail,
          hint: (error as any).hint,
          constraint: (error as any).constraint,
          cause: error.cause instanceof Error
            ? {
                name: error.cause.name,
                message: error.cause.message,
                code: (error.cause as NodeJS.ErrnoException).code,
                stack: error.cause.stack,
              }
            : error.cause,
          stack: error.stack,
        }
      : { value: String(error) };
    console.error('Database seed failed:', JSON.stringify(detail));
    throw new Error('Failed to initialize curriculum catalog.', { cause: error });
  }
}
