import 'dotenv/config';
import express from 'express';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import fs from 'fs';
import path from 'path';
import { randomUUID } from 'node:crypto';
import { and, desc, eq, gt, ilike, inArray, or } from 'drizzle-orm';
import { db } from './src/db/index.ts';
import {
  academicYears,
  adminAuditLogs,
  aiConversations,
  curriculumVersions,
  grades,
  lessons,
  localAuthAccounts,
  localPasswordResets,
  localAuthSessions,
  ministryAssessments,
  ministryMonitorLogs,
  practiceExams,
  savedSummaries,
  studentProgress,
  subjects,
  textbooks,
  units,
  users,
} from './src/db/schema.ts';
import { ensureSeeded } from './src/db/seed.ts';
import { AuthRequest, optionalAuth, requireAdmin, requireAuth } from './src/middleware/auth.ts';
import {
  analyzeCurriculumDiffAndExtract,
  generateAiLessonTranslation,
  generateLessonSummary,
  generatePracticeExam,
  ocrPdfOrImageWithGemini,
  retrieveCurriculumContext,
  runAiStudyTutor,
  solveStudentProblem,
} from './server/aiService.ts';
import { TeamilyClientError } from './server/teamilyClient.ts';
import ministryCatalog2026_2027 from './curriculum/catalogs/2026-2027.json';
import { isVerifiedMoeUrl, runMoePortalDiscovery } from './server/moeService.ts';
import {
  assertPasswordResetEmailConfigured,
  createPasswordResetUrl,
  isLocalPasswordResetFallbackAllowed,
  sendPasswordResetEmail,
} from './server/emailService.ts';
import {
  createLocalPasswordResetToken,
  createLocalSessionToken,
  hashLocalSessionToken,
  hashPassword,
  LOCAL_PASSWORD_RESET_TTL_MS,
  LOCAL_SESSION_TTL_MS,
  verifyLoginPassword,
} from './server/localAuth.ts';

const PORT = Number(process.env.PORT ?? 3010);
if (!Number.isSafeInteger(PORT) || PORT < 1 || PORT > 65_535) {
  throw new Error('PORT must be a valid TCP port.');
}

const APP_ROOT = process.cwd();
const UPLOADS_DIR = path.resolve(process.env.UPLOADS_DIR || path.join(APP_ROOT, 'uploads'));
const CURRICULUM_DIR = path.resolve(APP_ROOT, 'curriculum');
const CURRICULUM_STORAGE_DIR = path.resolve(
  process.env.CURRICULUM_STORAGE_DIR || CURRICULUM_DIR
);

const pdfStorage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    try {
      fs.mkdirSync(UPLOADS_DIR, { recursive: true });
      cb(null, UPLOADS_DIR);
    } catch (error) {
      cb(error as Error, UPLOADS_DIR);
    }
  },
  filename: (_req, file, cb) => {
    const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `${Date.now()}_${safeName}`);
  },
});

const uploadPdf = multer({
  storage: pdfStorage,
  limits: { fileSize: 20 * 1024 * 1024 }, // 20 MB
  fileFilter: (_req, file, cb) => {
    const allowed = ['application/pdf', 'text/plain'];
    if (allowed.includes(file.mimetype) || file.originalname.toLowerCase().endsWith('.pdf')) {
      cb(null, true);
    } else {
      cb(new Error('Only PDF or plain text educational documents are permitted.'));
    }
  },
});

const uploadPrivatePdf = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (file.originalname.toLowerCase().endsWith('.pdf')) {
      cb(null, true);
    } else {
      cb(new Error('Only PDF textbooks are permitted.'));
    }
  },
});

const uploadHomeworkImage = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('Only image files (PNG, JPEG, WEBP) are allowed for homework photo uploads.'));
    }
  },
});

async function extractTextFromPdfBuffer(buffer: Buffer, mimeType: string): Promise<string> {
  if (mimeType === 'text/plain') {
    return buffer.toString('utf-8');
  }
  try {
    const pdfParseModule: any = await import('pdf-parse');
    const pdfParse = pdfParseModule.default ?? pdfParseModule;
    if (typeof pdfParse === 'function') {
      const parsed = await pdfParse(buffer);
      if (parsed?.text && parsed.text.trim().length >= 80) {
        return parsed.text.trim();
      }
    }
  } catch (err) {
    console.warn('pdf-parse extraction fallback to Gemini OCR:', err);
  }
  // OCR fallback via Gemini multimodal for scanned Arabic/English PDFs
  return await ocrPdfOrImageWithGemini(buffer, 'application/pdf');
}

async function logAdminAction(
  req: AuthRequest,
  action: string,
  targetType: string,
  targetId: string,
  details: Record<string, unknown> = {}
) {
  if (!req.dbUser) return;
  try {
    await db.insert(adminAuditLogs).values({
      actorUid: req.dbUser.uid,
      actorEmail: req.dbUser.email,
      action,
      targetType,
      targetId,
      detailsJson: details,
    });
  } catch (err) {
    console.error('Failed to record admin audit log:', err);
  }
}

interface MinistryCatalogSubject {
  gradeCode: string;
  subjectNameAr: string;
  sourceStatus: string;
  term: number;
}

interface MinistryCatalog {
  source: string;
  items: MinistryCatalogSubject[];
}

// Bundle catalog JSON into the Worker: its runtime filesystem does not contain
// the repository's curriculum directory after deployment.
const MINISTRY_CATALOGS: Record<string, MinistryCatalog> = {
  '2026-2027': ministryCatalog2026_2027 as MinistryCatalog,
};

function getMinistryCatalog(academicYear: string): MinistryCatalog | null {
  if (!/^\d{4}-\d{4}$/.test(academicYear)) return null;
  return MINISTRY_CATALOGS[academicYear] ?? null;
}

function isMinistryCatalogSubject(value: unknown): value is MinistryCatalogSubject {
  if (typeof value !== 'object' || value === null) return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.gradeCode === 'string' &&
    typeof item.subjectNameAr === 'string' &&
    (item.sourceStatus === 'listed_by_ministry' || item.sourceStatus === 'curated_index')
  );
}

function getMinistryCatalogSubjectNames(gradeCode: string, academicYear: string): string[] {
  const catalog = getMinistryCatalog(academicYear);
  if (!catalog) return [];
  if (!Array.isArray(catalog.items) || !catalog.items.every(isMinistryCatalogSubject)) {
    throw new Error(`Ministry catalog for ${academicYear} has an invalid format.`);
  }
  return catalog.items
    .filter((item) => item.gradeCode === gradeCode)
    .map((item) => item.subjectNameAr);
}

function normalizeCurriculumSubjectName(subjectName: string): string {
  return subjectName
    .normalize('NFKC')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/\s*باللغة\s+(?:العربية|الإنجليزية|الانجليزية|الفرنسية)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isSameCurriculumSubject(firstName: string, secondName: string): boolean {
  const first = normalizeCurriculumSubjectName(firstName);
  const second = normalizeCurriculumSubjectName(secondName);
  return first.length > 0 && first === second;
}

function isSubjectListedForYear(subjectNameAr: string, gradeCode: string, academicYear: string): boolean {
  return getMinistryCatalogSubjectNames(gradeCode, academicYear).some((catalogName) =>
    isSameCurriculumSubject(catalogName, subjectNameAr)
  );
}

async function validateCurriculumSelection(params: {
  gradeCode: string;
  academicYear: string;
  term: number;
  subjectCode?: string;
  allowCatalogListedSubject?: boolean;
}): Promise<string | null> {
  if (!params.gradeCode || !params.academicYear || (params.term !== 1 && params.term !== 2)) {
    return 'Select a valid Egyptian grade, academic year, and term.';
  }
  const [gradeRows, yearRows] = await Promise.all([
    db.select().from(grades).where(eq(grades.code, params.gradeCode)).limit(1),
    db.select().from(academicYears).where(eq(academicYears.code, params.academicYear)).limit(1),
  ]);
  if (gradeRows.length === 0) return 'The selected grade is not configured in the Egyptian education system.';
  if (yearRows.length === 0) return 'The selected academic year is not configured.';
  if (params.subjectCode) {
    const subjectRows = await db.select().from(subjects).where(eq(subjects.code, params.subjectCode)).limit(1);
    if (
      subjectRows.length === 0 ||
      subjectRows[0].gradeCode !== params.gradeCode ||
      (subjectRows[0].academicYear !== params.academicYear &&
        !(params.allowCatalogListedSubject &&
          isSubjectListedForYear(subjectRows[0].nameAr, params.gradeCode, params.academicYear)))
    ) {
      return 'The selected subject does not belong to this grade and academic year.';
    }
  }
  return null;
}

export async function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  // Cloudflare Workers compatibility: Express's built-in JSON parser loads
  // body-parser/raw-body/iconv-lite, which is not Worker-safe in this bundle.
  // Parse JSON directly from the Node request stream instead.
  app.use(async (req, res, next) => {
    const contentType = req.headers['content-type'] || '';
    if (!/^application\/(?:[a-z0-9.+-]*\+)?json(?:\s*;|$)/i.test(contentType)) {
      return next();
    }

    try {
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      for await (const chunk of req) {
        const bytes = typeof chunk === 'string' ? new TextEncoder().encode(chunk) : new Uint8Array(chunk);
        totalBytes += bytes.byteLength;
        if (totalBytes > 5 * 1024 * 1024) {
          res.status(413).json({ error: 'Request body exceeds the 5 MB limit.' });
          return;
        }
        chunks.push(bytes);
      }

      if (totalBytes === 0) {
        req.body = {};
      } else {
        const bodyBytes = new Uint8Array(totalBytes);
        let offset = 0;
        for (const chunk of chunks) {
          bodyBytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        req.body = JSON.parse(new TextDecoder().decode(bodyBytes));
      }
      next();
    } catch (error) {
      if (error instanceof SyntaxError) {
        res.status(400).json({ error: 'Invalid JSON request body.' });
        return;
      }
      next(error);
    }
  });

  // Rate limiting for API endpoints
  const apiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 120,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests. Please slow down and try again shortly.' },
  });
  const aiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'AI rate limit reached. Please wait a moment before sending another request.' },
  });
  const localAuthLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many sign-in attempts. Please wait 15 minutes and try again.' },
  });

  app.use('/api', apiLimiter);
  app.use('/api/ai', aiLimiter);

  // Serve locally uploaded official PDFs safely
  app.use('/uploads', express.static(UPLOADS_DIR));

  // Ensure initial Egyptian curriculum & official Ministry portals are seeded on first API hit
  app.use('/api', async (_req, res, next) => {
    try {
      await ensureSeeded();
      next();
    } catch (error: any) {
      console.error('Seed middleware error:', error);
      res.status(503).json({ error: error.message || 'Database is initializing. Please retry.' });
    }
  });

  app.post('/api/auth/local/signup', localAuthLimiter, async (req, res) => {
    const displayName = typeof req.body.displayName === 'string' ? req.body.displayName.trim() : '';
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      return res.status(400).json({ error: 'Enter a valid email address.' });
    }
    if (!displayName || displayName.length > 80) {
      return res.status(400).json({ error: 'Name must be between 1 and 80 characters.' });
    }
    if (password.length < 8 || password.length > 128) {
      return res.status(400).json({ error: 'Password must be between 8 and 128 characters.' });
    }

    try {
      const passwordHash = await hashPassword(password);
      const token = createLocalSessionToken();
      const userUid = `local_${randomUUID()}`;
      const expiresAt = new Date(Date.now() + LOCAL_SESSION_TTL_MS);
      const user = await db.transaction(async (tx) => {
        const [createdUser] = await tx
          .insert(users)
          .values({ uid: userUid, email, displayName, role: 'student' })
          .returning();
        await tx.insert(localAuthAccounts).values({
          userUid,
          emailNormalized: email,
          passwordHash,
        });
        await tx.insert(localAuthSessions).values({
          tokenHash: hashLocalSessionToken(token),
          userUid,
          expiresAt,
        });
        return createdUser;
      });

      res.status(201).json({ token, user });
    } catch (error: any) {
      if (error?.code === '23505') {
        return res.status(409).json({ error: 'An account with this email already exists.' });
      }
      console.error('Local account creation failed:', error);
      res.status(500).json({ error: 'Could not create the account. Please try again.' });
    }
  });

  app.post('/api/auth/local/login', localAuthLimiter, async (req, res) => {
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    if (!email || email.length > 254 || !password || password.length > 128) {
      return res.status(400).json({ error: 'Enter your email and password.' });
    }

    try {
      const accounts = await db
        .select()
        .from(localAuthAccounts)
        .where(eq(localAuthAccounts.emailNormalized, email))
        .limit(1);
      const account = accounts[0];
      const passwordValid = await verifyLoginPassword(password, account?.passwordHash);
      if (!account || !passwordValid) {
        return res.status(401).json({ error: 'Invalid email or password.' });
      }

      const rows = await db.select().from(users).where(eq(users.uid, account.userUid)).limit(1);
      if (rows.length === 0) {
        return res.status(401).json({ error: 'Invalid email or password.' });
      }

      const token = createLocalSessionToken();
      await db.insert(localAuthSessions).values({
        tokenHash: hashLocalSessionToken(token),
        userUid: account.userUid,
        expiresAt: new Date(Date.now() + LOCAL_SESSION_TTL_MS),
      });
      res.json({ token, user: rows[0] });
    } catch (error) {
      console.error('Local sign-in failed:', error);
      res.status(500).json({ error: 'Could not sign in. Please try again.' });
    }
  });

  app.post('/api/auth/local/forgot-password', localAuthLimiter, async (req, res) => {
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      return res.status(400).json({ error: 'Enter a valid email address.' });
    }

    let smtpConfigured = true;
    try {
      assertPasswordResetEmailConfigured();
    } catch (error) {
      smtpConfigured = false;
      if (
        !isLocalPasswordResetFallbackAllowed({
          nodeEnv: process.env.NODE_ENV,
          remoteAddress: req.socket.remoteAddress,
          requestHost: req.hostname,
          appUrl: process.env.APP_URL,
        })
      ) {
        console.error('Password reset email configuration error:', error);
        return res.status(503).json({
          error: 'Password reset email is not configured. Set the SMTP variables in the server environment.',
        });
      }
    }

    const genericResponse = {
      message: 'If an account exists for that email, a password reset link has been sent.',
    };

    try {
      const accounts = await db
        .select({ userUid: localAuthAccounts.userUid })
        .from(localAuthAccounts)
        .where(eq(localAuthAccounts.emailNormalized, email))
        .limit(1);
      const account = accounts[0];
      if (!account) return res.json(genericResponse);

      const token = createLocalPasswordResetToken();
      const tokenHash = hashLocalSessionToken(token);
      const resetUrl = createPasswordResetUrl(token);
      await db.transaction(async (tx) => {
        await tx.delete(localPasswordResets).where(eq(localPasswordResets.userUid, account.userUid));
        await tx.insert(localPasswordResets).values({
          tokenHash,
          userUid: account.userUid,
          expiresAt: new Date(Date.now() + LOCAL_PASSWORD_RESET_TTL_MS),
        });
      });

      if (!smtpConfigured) {
        return res.json({
          ...genericResponse,
          developmentResetUrl: resetUrl,
        });
      }

      try {
        await sendPasswordResetEmail(email, resetUrl);
      } catch (error) {
        console.error(
          'Password reset email delivery failed:',
          error instanceof Error ? error.message : 'Unknown SMTP error.'
        );
      }
      return res.json(genericResponse);
    } catch (error) {
      console.error('Password reset request failed:', error);
      res.status(500).json({ error: 'Could not process the password reset request.' });
    }
  });

  app.post('/api/auth/local/reset-password', localAuthLimiter, async (req, res) => {
    const token = typeof req.body.token === 'string' ? req.body.token : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    if (!/^[A-Za-z0-9_-]{40,64}$/.test(token)) {
      return res.status(400).json({ error: 'This password reset link is invalid or has expired.' });
    }
    if (password.length < 8 || password.length > 128) {
      return res.status(400).json({ error: 'Password must be between 8 and 128 characters.' });
    }

    try {
      const passwordHash = await hashPassword(password);
      const userUid = await db.transaction(async (tx) => {
        const resets = await tx
          .delete(localPasswordResets)
          .where(
            and(
              eq(localPasswordResets.tokenHash, hashLocalSessionToken(token)),
              gt(localPasswordResets.expiresAt, new Date())
            )
          )
          .returning({ userUid: localPasswordResets.userUid });
        const reset = resets[0];
        if (!reset) return null;

        const updatedAccounts = await tx
          .update(localAuthAccounts)
          .set({ passwordHash })
          .where(eq(localAuthAccounts.userUid, reset.userUid))
          .returning({ userUid: localAuthAccounts.userUid });
        if (updatedAccounts.length === 0) return null;

        await tx.delete(localAuthSessions).where(eq(localAuthSessions.userUid, reset.userUid));
        await tx.delete(localPasswordResets).where(eq(localPasswordResets.userUid, reset.userUid));
        return reset.userUid;
      });

      if (!userUid) {
        return res.status(400).json({ error: 'This password reset link is invalid or has expired.' });
      }
      res.json({ message: 'Password reset successfully. Please sign in with your new password.' });
    } catch (error) {
      console.error('Password reset failed:', error);
      res.status(500).json({ error: 'Could not reset the password. Please try again.' });
    }
  });

  app.post('/api/auth/local/logout', async (req, res) => {
    const authorization = req.headers.authorization;
    const token = authorization?.startsWith('Bearer ') ? authorization.slice(7) : '';
    try {
      if (token.startsWith('local.')) {
        await db
          .delete(localAuthSessions)
          .where(eq(localAuthSessions.tokenHash, hashLocalSessionToken(token)));
      }
      res.json({ success: true });
    } catch (error) {
      console.error('Local sign-out failed:', error);
      res.status(500).json({ error: 'Could not sign out. Please try again.' });
    }
  });

  // ==================== BOOTSTRAP & AUTH PROFILE ====================
  app.get('/api/bootstrap', optionalAuth, async (req: AuthRequest, res) => {
    try {
      const [allGrades, allYears, allSubjects] = await Promise.all([
        db.select().from(grades).orderBy(grades.orderIndex),
        db.select().from(academicYears).orderBy(desc(academicYears.isActive), academicYears.code),
        db.select().from(subjects).orderBy(subjects.gradeCode, subjects.nameEn),
      ]);

      res.json({
        grades: allGrades.filter((grade) =>
          ['preparatory', 'secondary'].includes(grade.stage)
        ),
        academicYears: allYears,
        subjectsCount: allSubjects.length,
        user: req.dbUser ?? null,
      });
    } catch (error: any) {
      console.error('Bootstrap error:', error);
      res.status(500).json({ error: 'Failed to load platform metadata.' });
    }
  });

  app.get('/api/curriculum/textbooks', async (req, res) => {
    try {
      const gradeCode = typeof req.query.grade === 'string' ? req.query.grade : '';
      const academicYear = typeof req.query.year === 'string' ? req.query.year : '';
      const term = req.query.term === undefined ? NaN : Number(req.query.term);
      if (!/^\d{4}-\d{4}$/.test(academicYear) || (term !== 1 && term !== 2)) {
        return res.status(400).json({ error: 'A valid academic year and term are required.' });
      }

      const selectionError = await validateCurriculumSelection({ gradeCode, academicYear, term });
      if (selectionError) return res.status(400).json({ error: selectionError });

      const catalog = getMinistryCatalog(academicYear);
      if (!catalog) {
        return res.status(404).json({ error: `No local Ministry catalog is available for ${academicYear}.` });
      }
      if (!Array.isArray(catalog.items) || !catalog.items.every(isMinistryCatalogSubject)) {
        throw new Error(`Ministry catalog for ${academicYear} has an invalid format.`);
      }
      const items = catalog.items.filter(
        (item) => item.gradeCode === gradeCode && item.term === term
      );
      res.json({
        academicYear,
        gradeCode,
        term,
        source: catalog.source,
        itemCount: items.length,
        items,
      });
    } catch (error) {
      console.error('Local Ministry textbook catalog error:', error);
      res.status(500).json({ error: 'Failed to load the local Ministry textbook catalog.' });
    }
  });

  app.put('/api/student/profile', requireAuth, async (req: AuthRequest, res) => {
    try {
      const { gradeCode, track, academicYear, semester, preferredLang } = req.body;
      if (semester !== undefined && semester !== 1 && semester !== 2) {
        return res.status(400).json({ error: 'semester must be 1 or 2.' });
      }
      if (gradeCode) {
        const configuredGrade = await db.select({ code: grades.code }).from(grades).where(eq(grades.code, gradeCode)).limit(1);
        if (configuredGrade.length === 0) return res.status(400).json({ error: 'Choose a configured Egyptian grade.' });
      }
      if (academicYear) {
        const configuredYear = await db
          .select({ code: academicYears.code })
          .from(academicYears)
          .where(eq(academicYears.code, academicYear))
          .limit(1);
        if (configuredYear.length === 0) return res.status(400).json({ error: 'Choose a configured academic year.' });
      }
      const updated = await db
        .update(users)
        .set({
          gradeCode: gradeCode ?? req.dbUser!.gradeCode,
          track: track ?? req.dbUser!.track,
          academicYear: academicYear ?? req.dbUser!.academicYear,
          semester: semester ?? req.dbUser!.semester,
          preferredLang: preferredLang ?? req.dbUser!.preferredLang,
          updatedAt: new Date(),
        })
        .where(eq(users.uid, req.dbUser!.uid))
        .returning();
      res.json({ user: updated[0] });
    } catch (error: any) {
      console.error('Update profile error:', error);
      res.status(500).json({ error: 'Failed to update student preferences.' });
    }
  });

  // ==================== CURRICULUM CATALOG & LOCAL SYNC ====================
  app.get('/api/curriculum/subject-options', async (req, res) => {
    try {
      const gradeCode = typeof req.query.grade === 'string' ? req.query.grade : '';
      const academicYear = typeof req.query.year === 'string' ? req.query.year : '';
      if (!gradeCode || !/^\d{4}-\d{4}$/.test(academicYear)) {
        return res.status(400).json({ error: 'A grade and academic year are required to list subjects.' });
      }

      let subjectOptions = await db
        .select({
          code: subjects.code,
          gradeCode: subjects.gradeCode,
          nameAr: subjects.nameAr,
          nameEn: subjects.nameEn,
        })
        .from(subjects)
        .where(and(eq(subjects.gradeCode, gradeCode), eq(subjects.academicYear, academicYear)))
        .orderBy(subjects.id);

      if (subjectOptions.length === 0) {
        const catalogNames = getMinistryCatalogSubjectNames(gradeCode, academicYear);
        const gradeSubjects = await db
          .select({
            code: subjects.code,
            gradeCode: subjects.gradeCode,
            nameAr: subjects.nameAr,
            nameEn: subjects.nameEn,
          })
          .from(subjects)
          .where(eq(subjects.gradeCode, gradeCode))
          .orderBy(subjects.id);

        subjectOptions = gradeSubjects.filter((subject) =>
          catalogNames.some((catalogName) => isSameCurriculumSubject(catalogName, subject.nameAr))
        );
      }

      res.json({ subjects: subjectOptions });
    } catch (error) {
      console.error('List subject options error:', error);
      res.status(500).json({ error: 'Failed to retrieve subject options.' });
    }
  });

  app.get('/api/curriculum/subjects', async (req, res) => {
    try {
      const gradeCode = typeof req.query.grade === 'string' ? req.query.grade : undefined;
      const academicYear = typeof req.query.year === 'string' ? req.query.year : undefined;
      const term = req.query.term === undefined ? undefined : Number(req.query.term);
      if (term !== undefined && term !== 1 && term !== 2) {
        return res.status(400).json({ error: 'term must be 1 or 2.' });
      }
      if (!gradeCode || !academicYear || term === undefined) {
        return res.status(400).json({ error: 'A grade, academic year, and term are required to list curriculum subjects.' });
      }
      const selectionError = await validateCurriculumSelection({ gradeCode, academicYear, term });
      if (selectionError) return res.status(400).json({ error: selectionError });

      const allSubjects = await db
        .select()
        .from(subjects)
        .where(and(eq(subjects.gradeCode, gradeCode), eq(subjects.academicYear, academicYear)))
        .orderBy(subjects.id);
      const [allUnits, verifiedBooks] = await Promise.all([
        allSubjects.length
          ? db
              .select()
              .from(units)
              .where(and(inArray(units.subjectId, allSubjects.map((subject) => subject.id)), eq(units.semester, term)))
              .orderBy(units.semester, units.orderIndex)
          : Promise.resolve([]),
        db
          .select({
            id: textbooks.id,
            subjectCode: textbooks.subjectCode,
            gradeCode: textbooks.gradeCode,
          })
          .from(textbooks)
          .where(
            and(
              eq(textbooks.verificationStatus, 'verified'),
              eq(textbooks.academicYear, academicYear),
              eq(textbooks.gradeCode, gradeCode),
              eq(textbooks.term, term)
            )
          ),
      ]);

      const allLessons = allUnits.length
        ? await db
            .select({
              id: lessons.id,
              unitId: lessons.unitId,
              titleAr: lessons.titleAr,
              titleEn: lessons.titleEn,
              isOfficialEn: lessons.isOfficialEn,
              sourceVerified: lessons.sourceVerified,
            })
            .from(lessons)
            .where(and(inArray(lessons.unitId, allUnits.map((unit) => unit.id)), eq(lessons.sourceVerified, true)))
        : [];

      const verifiedUnitIds = new Set(allLessons.map((lesson) => lesson.unitId));
      const unitsBySubject = new Map<number, typeof allUnits>();
      for (const unit of allUnits) {
        const current = unitsBySubject.get(unit.subjectId) ?? [];
        current.push(unit);
        unitsBySubject.set(unit.subjectId, current);
      }
      const lessonsByUnit = new Map<number, typeof allLessons>();
      for (const lesson of allLessons) {
        const current = lessonsByUnit.get(lesson.unitId) ?? [];
        current.push(lesson);
        lessonsByUnit.set(lesson.unitId, current);
      }
      const booksBySubject = new Map<string, number>();
      for (const book of verifiedBooks) {
        if (book.gradeCode === gradeCode) {
          booksBySubject.set(book.subjectCode, (booksBySubject.get(book.subjectCode) ?? 0) + 1);
        }
      }

      const enriched = allSubjects.map((subject) => {
        const subjectUnits = unitsBySubject.get(subject.id) ?? [];
        const availableUnits = subjectUnits.filter((unit) => verifiedUnitIds.has(unit.id));
        const lessonsCount = availableUnits.reduce(
          (count, unit) => count + (lessonsByUnit.get(unit.id)?.length ?? 0),
          0
        );
        return {
          ...subject,
          unitsCount: availableUnits.length,
          lessonsCount,
          textbooksCount: booksBySubject.get(subject.code) ?? 0,
          semesters: Array.from(new Set(availableUnits.map((unit) => unit.semester))).sort(),
        };
      });

      // Return every configured subject for the selected grade and year.
      // Verification gates lesson and textbook content above; they must not hide
      // the subject itself when its verified content has not been imported yet.
      res.json({ subjects: enriched });
    } catch (error: any) {
      console.error('List subjects error:', error);
      res.status(500).json({ error: 'Failed to retrieve curriculum subjects.' });
    }
  });

  // Full offline/local snapshot endpoint for client-side caching & synchronization
  app.get('/api/curriculum/snapshot', async (req, res) => {
    try {
      const gradeCode = typeof req.query.grade === 'string' ? req.query.grade : undefined;
      const academicYear = typeof req.query.year === 'string' ? req.query.year : undefined;
      const term = req.query.term === undefined ? undefined : Number(req.query.term);
      if (term !== undefined && term !== 1 && term !== 2) {
        return res.status(400).json({ error: 'term must be 1 or 2.' });
      }
      if (!gradeCode || !academicYear || term === undefined) {
        return res.status(400).json({ error: 'A grade, academic year, and term are required for an isolated curriculum snapshot.' });
      }
      const selectionError = await validateCurriculumSelection({ gradeCode, academicYear, term });
      if (selectionError) return res.status(400).json({ error: selectionError });
      const matchingSubjects = await db
        .select()
        .from(subjects)
        .where(and(eq(subjects.gradeCode, gradeCode), eq(subjects.academicYear, academicYear)));
      const subjectIds = new Set(matchingSubjects.map((s) => s.id));
      const candidateUnits = subjectIds.size
        ? await db
            .select()
            .from(units)
            .where(and(inArray(units.subjectId, Array.from(subjectIds)), eq(units.semester, term)))
        : [];
      const unitIds = new Set(candidateUnits.map((u) => u.id));
      const allLessons = unitIds.size
        ? await db
            .select()
            .from(lessons)
            .where(and(inArray(lessons.unitId, Array.from(unitIds)), eq(lessons.sourceVerified, true)))
        : [];
      const verifiedUnitIds = new Set(allLessons.map((lesson) => lesson.unitId));
      const allUnits = candidateUnits.filter((unit) => verifiedUnitIds.has(unit.id));
      const availableSubjectIds = new Set(allUnits.map((unit) => unit.subjectId));

      res.json({
        syncedAt: new Date().toISOString(),
        gradeCode,
        academicYear,
        term,
        subjects: matchingSubjects.filter((subject) => availableSubjectIds.has(subject.id)),
        units: allUnits,
        lessons: allLessons.map(({ embeddingJson: _ignored, ...rest }) => rest),
      });
    } catch (error: any) {
      console.error('Curriculum snapshot error:', error);
      res.status(500).json({ error: 'Failed to export curriculum snapshot.' });
    }
  });

  app.get('/api/curriculum/textbooks', async (req, res) => {
    try {
      const { grade, year } = req.query;
      const term = req.query.term === undefined ? undefined : Number(req.query.term);
      if (term !== undefined && term !== 1 && term !== 2) {
        return res.status(400).json({ error: 'term must be 1 or 2.' });
      }
      if (typeof grade !== 'string' || typeof year !== 'string' || term === undefined) {
        return res.status(400).json({ error: 'A grade, academic year, and term are required to list textbooks.' });
      }
      const selectionError = await validateCurriculumSelection({ gradeCode: grade, academicYear: year, term });
      if (selectionError) return res.status(400).json({ error: selectionError });
      const verified = await db
        .select()
        .from(textbooks)
        .where(
          and(
            eq(textbooks.verificationStatus, 'verified'),
            eq(textbooks.gradeCode, grade),
            eq(textbooks.academicYear, year),
            eq(textbooks.term, term)
          )
        );
      res.json({
        textbooks: verified.map(({ extractedText: _text, localFilePath: _path, ...book }) => ({
          ...book,
          downloadUrl: `/api/curriculum/textbooks/${book.id}/download`,
        })),
      });
    } catch (error) {
      console.error('List textbooks error:', error);
      res.status(500).json({ error: 'Failed to load verified textbooks.' });
    }
  });

  app.get('/api/curriculum/textbooks/:id/download', async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid textbook ID.' });
      const records = await db.select().from(textbooks).where(eq(textbooks.id, id)).limit(1);
      const textbook = records[0];
      if (!textbook || textbook.verificationStatus !== 'verified') {
        return res.status(404).json({ error: 'Verified textbook not found.' });
      }
      const filePath = path.resolve(process.cwd(), textbook.localFilePath);
      if (!filePath.startsWith(`${CURRICULUM_STORAGE_DIR}${path.sep}`) || !fs.existsSync(filePath)) {
        return res.status(404).json({ error: 'Textbook PDF is unavailable in local storage.' });
      }
      res.sendFile(filePath, (error) => {
        if (error && !res.headersSent) {
          console.error('Textbook download error:', error);
          res.status(500).json({ error: 'Failed to deliver the textbook PDF.' });
        }
      });
    } catch (error) {
      console.error('Textbook download error:', error);
      res.status(500).json({ error: 'Failed to deliver the textbook PDF.' });
    }
  });

  app.get('/api/curriculum/subjects/:code', optionalAuth, async (req: AuthRequest, res) => {
    try {
      const code = req.params.code;
      const requestedYear = typeof req.query.year === 'string' ? req.query.year : undefined;
      const term = req.query.term === undefined ? undefined : Number(req.query.term);
      if (!requestedYear || term === undefined) {
        return res.status(400).json({ error: 'An academic year and term are required for curriculum details.' });
      }
      if (term !== undefined && term !== 1 && term !== 2) {
        return res.status(400).json({ error: 'term must be 1 or 2.' });
      }
      const subjRows = await db.select().from(subjects).where(eq(subjects.code, code)).limit(1);
      if (subjRows.length === 0) {
        return res.status(404).json({ error: 'Subject not found.' });
      }
      const subject = subjRows[0];
      if (requestedYear && subject.academicYear !== requestedYear) {
        return res.status(404).json({ error: 'Subject is not available in the selected academic year.' });
      }
      const selectionError = await validateCurriculumSelection({
        gradeCode: subject.gradeCode,
        academicYear: requestedYear,
        term,
        subjectCode: subject.code,
      });
      if (selectionError) return res.status(404).json({ error: selectionError });
      const subjUnits = await db
        .select()
        .from(units)
        .where(
          term === undefined
            ? eq(units.subjectId, subject.id)
            : and(eq(units.subjectId, subject.id), eq(units.semester, term))
        )
        .orderBy(units.semester, units.orderIndex);
      const subjectUnitIds = subjUnits.map((unit) => unit.id);
      const allLessons = subjectUnitIds.length
        ? await db
            .select()
            .from(lessons)
            .where(and(inArray(lessons.unitId, subjectUnitIds), eq(lessons.sourceVerified, true)))
            .orderBy(lessons.orderIndex)
        : [];
      const verifiedLessonUnitIds = new Set(
        allLessons.filter((lesson) => lesson.sourceVerified).map((lesson) => lesson.unitId)
      );
      const selectedUnits = subjUnits.filter(
        (unit) =>
          (term === undefined || unit.semester === term) && verifiedLessonUnitIds.has(unit.id)
      );

      const assessmentFilters = [
        eq(ministryAssessments.subjectCode, subject.code),
        eq(ministryAssessments.academicYear, requestedYear ?? subject.academicYear),
        eq(ministryAssessments.isOfficialVerified, true),
      ];
      if (term !== undefined) assessmentFilters.push(eq(ministryAssessments.semester, term));
      const subjAssessments = await db
        .select()
        .from(ministryAssessments)
        .where(and(...assessmentFilters))
        .orderBy(desc(ministryAssessments.publicationDate));

      const versionFilters = [
        eq(curriculumVersions.subjectId, subject.id),
        eq(curriculumVersions.academicYear, requestedYear ?? subject.academicYear),
      ];
      if (term !== undefined) versionFilters.push(eq(curriculumVersions.semester, term));
      const versions = await db
        .select()
        .from(curriculumVersions)
        .where(
          and(
            ...versionFilters,
            inArray(curriculumVersions.status, ['approved', 'archived'])
          )
        )
        .orderBy(desc(curriculumVersions.createdAt));
      const textbookFilters = [
        eq(textbooks.verificationStatus, 'verified'),
        eq(textbooks.gradeCode, subject.gradeCode),
        eq(textbooks.subjectCode, subject.code),
        eq(textbooks.academicYear, requestedYear ?? subject.academicYear),
      ];
      if (term !== undefined) textbookFilters.push(eq(textbooks.term, term));
      const verifiedTextbooks = await db
        .select()
        .from(textbooks)
        .where(and(...textbookFilters));

      let completedSet = new Set<number>();
      const subjectLessonIds = allLessons.map((lesson) => lesson.id);
      if (req.dbUser && subjectLessonIds.length > 0) {
        const prog = await db
          .select()
          .from(studentProgress)
          .where(
            and(
              eq(studentProgress.userUid, req.dbUser.uid),
              inArray(studentProgress.lessonId, subjectLessonIds),
              eq(studentProgress.completed, true)
            )
          );
        completedSet = new Set(prog.map((p) => p.lessonId));
      }

      const unitsWithLessons = selectedUnits.map((u) => ({
        ...u,
        lessons: allLessons
          .filter((l) => l.unitId === u.id && l.sourceVerified)
          .map(({ embeddingJson: _emb, ...l }) => ({
            ...l,
            completed: completedSet.has(l.id),
          })),
      }));

      res.json({
        subject,
        units: unitsWithLessons,
        assessments: subjAssessments,
        versions,
        textbooks: verifiedTextbooks.map(({ extractedText: _text, localFilePath: _path, ...book }) => ({
          ...book,
          downloadUrl: `/api/curriculum/textbooks/${book.id}/download`,
        })),
      });
    } catch (error: any) {
      console.error('Subject detail error:', error);
      res.status(500).json({ error: 'Failed to load subject details.' });
    }
  });

  app.get('/api/curriculum/lessons/:id', optionalAuth, async (req: AuthRequest, res) => {
    try {
      const lessonId = Number(req.params.id);
      if (Number.isNaN(lessonId)) return res.status(400).json({ error: 'Invalid lesson ID.' });
      const requestedYear = typeof req.query.year === 'string' ? req.query.year : undefined;
      const requestedTerm = req.query.term === undefined ? undefined : Number(req.query.term);
      if (!requestedYear || requestedTerm === undefined) {
        return res.status(400).json({ error: 'An academic year and term are required to load a lesson.' });
      }
      if (requestedTerm !== undefined && requestedTerm !== 1 && requestedTerm !== 2) {
        return res.status(400).json({ error: 'term must be 1 or 2.' });
      }

      const rows = await db
        .select({ lesson: lessons, unit: units, subject: subjects })
        .from(lessons)
        .innerJoin(units, eq(lessons.unitId, units.id))
        .innerJoin(subjects, eq(units.subjectId, subjects.id))
        .where(eq(lessons.id, lessonId))
        .limit(1);

      if (rows.length === 0) return res.status(404).json({ error: 'Lesson not found.' });

      const { lesson, unit, subject } = rows[0];
      const selectionError = await validateCurriculumSelection({
        gradeCode: subject.gradeCode,
        academicYear: requestedYear,
        term: requestedTerm,
        subjectCode: subject.code,
      });
      if (selectionError) return res.status(404).json({ error: selectionError });
      if (
        !lesson.sourceVerified ||
        (requestedYear && subject.academicYear !== requestedYear) ||
        (requestedTerm !== undefined && unit.semester !== requestedTerm)
      ) {
        return res.status(404).json({ error: 'Lesson is not available in the selected academic year and term.' });
      }
      const { embeddingJson: _emb, ...safeLesson } = lesson;

      let progress = null;
      let lessonSummaries: typeof savedSummaries.$inferSelect[] = [];
      if (req.dbUser) {
        const progRows = await db
          .select()
          .from(studentProgress)
          .where(and(eq(studentProgress.userUid, req.dbUser.uid), eq(studentProgress.lessonId, lessonId)))
          .limit(1);
        progress = progRows[0] ?? null;

        lessonSummaries = await db
          .select()
          .from(savedSummaries)
          .where(and(eq(savedSummaries.userUid, req.dbUser.uid), eq(savedSummaries.lessonId, lessonId)))
          .orderBy(desc(savedSummaries.createdAt));
      }

      res.json({
        lesson: safeLesson,
        unit,
        subject,
        progress,
        savedSummaries: lessonSummaries,
      });
    } catch (error: any) {
      console.error('Lesson detail error:', error);
      res.status(500).json({ error: 'Failed to load lesson.' });
    }
  });

  // ==================== BILINGUAL CURRICULUM SEARCH ENGINE ====================
  app.get('/api/search', async (req, res) => {
    try {
      const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 120) : '';
      const gradeCode = typeof req.query.grade === 'string' && req.query.grade !== 'all' ? req.query.grade : undefined;
      const subjectCode = typeof req.query.subject === 'string' && req.query.subject !== 'all' ? req.query.subject : undefined;
      const semester = req.query.semester && req.query.semester !== 'all' ? Number(req.query.semester) : undefined;
      const academicYear = typeof req.query.year === 'string' && req.query.year !== 'all' ? req.query.year : undefined;
      if (semester !== undefined && semester !== 1 && semester !== 2) return res.status(400).json({ error: 'semester must be 1 or 2.' });
      if (!gradeCode || !semester || !academicYear) return res.status(400).json({ error: 'Search requires a selected Egyptian grade, academic year, and term.' });

      const lessonFilters = [
        eq(lessons.sourceVerified, true),
        eq(subjects.gradeCode, gradeCode),
        eq(subjects.academicYear, academicYear),
        eq(units.semester, semester),
      ];
      if (subjectCode) lessonFilters.push(eq(subjects.code, subjectCode));
      if (q) {
        const pattern = `%${q.replace(/[\\%_]/g, '\\\\$&')}%`;
        lessonFilters.push(or(
          ilike(lessons.titleAr, pattern), ilike(lessons.titleEn, pattern),
          ilike(lessons.chapterAr, pattern), ilike(lessons.chapterEn, pattern),
          ilike(lessons.contentAr, pattern), ilike(lessons.contentEn, pattern),
          ilike(lessons.revisionNotesAr, pattern),
          ilike(units.titleAr, pattern), ilike(units.titleEn, pattern),
          ilike(subjects.nameAr, pattern), ilike(subjects.nameEn, pattern)
        ));
      }
      const lessonRows = await db
        .select({
          id: lessons.id, titleAr: lessons.titleAr, titleEn: lessons.titleEn,
          chapterAr: lessons.chapterAr, chapterEn: lessons.chapterEn,
          contentAr: lessons.contentAr, contentEn: lessons.contentEn,
          keyDefinitionsAr: lessons.keyDefinitionsAr, formulasRules: lessons.formulasRules,
          isOfficialEn: lessons.isOfficialEn, unitTitleAr: units.titleAr,
          unitTitleEn: units.titleEn, semester: units.semester,
          subjectCode: subjects.code, subjectNameAr: subjects.nameAr,
          subjectNameEn: subjects.nameEn, gradeCode: subjects.gradeCode,
        })
        .from(lessons)
        .innerJoin(units, eq(lessons.unitId, units.id))
        .innerJoin(subjects, eq(units.subjectId, subjects.id))
        .where(and(...lessonFilters))
        .limit(50);

      const assessmentFilters = [
        eq(ministryAssessments.isOfficialVerified, true),
        eq(ministryAssessments.gradeCode, gradeCode),
        eq(ministryAssessments.academicYear, academicYear),
        eq(ministryAssessments.semester, semester),
      ];
      if (subjectCode) assessmentFilters.push(eq(ministryAssessments.subjectCode, subjectCode));
      if (q) {
        const pattern = `%${q.replace(/[\\%_]/g, '\\\\$&')}%`;
        assessmentFilters.push(or(
          ilike(ministryAssessments.titleAr, pattern),
          ilike(ministryAssessments.titleEn, pattern),
          ilike(ministryAssessments.periodLabelAr, pattern),
          ilike(ministryAssessments.periodLabelEn, pattern),
          ilike(ministryAssessments.descriptionAr, pattern),
          ilike(ministryAssessments.descriptionEn, pattern)
        ));
      }
      const matchedAssessments = await db
        .select()
        .from(ministryAssessments)
        .where(and(...assessmentFilters))
        .limit(30);

      res.set('Cache-Control', 'private, max-age=15');
      res.json({
        query: q,
        lessons: lessonRows.map((row) => ({
          id: row.id, titleAr: row.titleAr, titleEn: row.titleEn,
          chapterAr: row.chapterAr, chapterEn: row.chapterEn,
          unitTitleAr: row.unitTitleAr, unitTitleEn: row.unitTitleEn,
          semester: row.semester, subjectCode: row.subjectCode,
          subjectNameAr: row.subjectNameAr, subjectNameEn: row.subjectNameEn,
          gradeCode: row.gradeCode, isOfficialEn: row.isOfficialEn,
          snippetAr: row.contentAr.slice(0, 180) + '...',
          snippetEn: row.contentEn ? row.contentEn.slice(0, 180) + '...' : null,
          formulasCount: (row.formulasRules ?? []).length,
          definitionsCount: (row.keyDefinitionsAr ?? []).length,
        })),
        assessments: matchedAssessments,
      });
    } catch (error: any) {
      console.error('Search error:', error);
      res.status(500).json({ error: 'Search failed.' });
    }
  });

  // ==================== OFFICIAL MINISTRY ASSESSMENTS ====================
  app.get('/api/assessments', async (req, res) => {
    try {
      const gradeCode = typeof req.query.grade === 'string' && req.query.grade !== 'all' ? req.query.grade : undefined;
      const subjectCode = typeof req.query.subject === 'string' && req.query.subject !== 'all' ? req.query.subject : undefined;
      const semester = req.query.semester === undefined ? undefined : Number(req.query.semester);
      const type = typeof req.query.type === 'string' && req.query.type !== 'all' ? req.query.type : undefined;
      const requestedYear = typeof req.query.year === 'string' && req.query.year !== 'all' ? req.query.year : undefined;
      if (!gradeCode || !requestedYear || semester === undefined || (semester !== 1 && semester !== 2)) {
        return res.status(400).json({ error: 'An Egyptian grade, academic year, and term are required.' });
      }
      const selectionError = await validateCurriculumSelection({ gradeCode, academicYear: requestedYear, term: semester });
      if (selectionError) return res.status(400).json({ error: selectionError });
      const academicYear = requestedYear;

      const assessmentFilters = [
        eq(ministryAssessments.isOfficialVerified, true),
        eq(ministryAssessments.gradeCode, gradeCode),
        eq(ministryAssessments.academicYear, academicYear),
        eq(ministryAssessments.semester, semester),
      ];
      if (subjectCode) assessmentFilters.push(eq(ministryAssessments.subjectCode, subjectCode));
      if (type) assessmentFilters.push(eq(ministryAssessments.assessmentType, type));
      const filtered = await db
        .select()
        .from(ministryAssessments)
        .where(and(...assessmentFilters))
        .orderBy(desc(ministryAssessments.publicationDate));

      res.json({ assessments: filtered });
    } catch (error: any) {
      console.error('Assessments list error:', error);
      res.status(500).json({ error: 'Failed to load official Ministry assessments.' });
    }
  });

  // Generate an expanded interactive practice version (MCQ, T/F, Fill-in-blank, Written) of an Official Ministry Assessment
  app.post('/api/assessments/:id/practice-version', optionalAuth, async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);
      const { language = 'ar', difficulty = 'medium', questionCount = 6 } = req.body;
      const rows = await db.select().from(ministryAssessments).where(eq(ministryAssessments.id, id)).limit(1);
      if (rows.length === 0) return res.status(404).json({ error: 'Assessment not found.' });
      const assessment = rows[0];
      if (!assessment.isOfficialVerified) {
        return res.status(409).json({ error: 'This assessment source has not been verified by the Ministry source checks.' });
      }

      const generated = await generatePracticeExam({
        gradeCode: assessment.gradeCode,
        subjectCode: assessment.subjectCode,
        academicYear: assessment.academicYear,
        semester: assessment.semester,
        lessonTitle: language === 'ar' ? assessment.titleAr : assessment.titleEn,
        difficulty,
        questionCount,
        questionTypes: ['mcq', 'true_false', 'complete', 'written'],
        language,
        assessmentContextText: `${assessment.titleAr} / ${assessment.titleEn}\n${assessment.descriptionAr}\n${assessment.descriptionEn}`,
      });

      let savedId: number | null = null;
      if (req.dbUser) {
        const inserted = await db
          .insert(practiceExams)
          .values({
            userUid: req.dbUser.uid,
            gradeCode: assessment.gradeCode,
            subjectCode: assessment.subjectCode,
            academicYear: assessment.academicYear,
            semester: assessment.semester,
            unitTitle: language === 'ar' ? assessment.periodLabelAr : assessment.periodLabelEn,
            lessonTitle: language === 'ar' ? assessment.titleAr : assessment.titleEn,
            difficulty,
            language,
            questionsJson: generated.questions ?? [],
            answerKeyJson: generated.answerKey ?? [],
          })
          .returning();
        savedId = inserted[0].id;
      }

      res.json({
        examId: savedId,
        isPracticeSimulation: true,
        basedOnOfficialAssessment: {
          id: assessment.id,
          titleAr: assessment.titleAr,
          titleEn: assessment.titleEn,
          officialSourceUrl: assessment.officialSourceUrl,
        },
        ...generated,
      });
    } catch (error: any) {
      console.error('Assessment practice version error:', error);
      res.status(error.status || 500).json({ error: error.message || 'Failed to generate interactive practice assessment.' });
    }
  });

  // ==================== REAL AI ASSISTANT (RAG, SUMMARIZER, SOLVER, TUTOR, EXAM GEN) ====================
  app.post('/api/ai/summarize', optionalAuth, async (req: AuthRequest, res) => {
    try {
      const { lessonId, summaryType = 'short', language = 'ar', save = true } = req.body;
      if (!lessonId) return res.status(400).json({ error: 'lessonId is required.' });

      const result = await generateLessonSummary({
        lessonId: Number(lessonId),
        summaryType,
        language,
      });

      let savedRecord = null;
      if (save && req.dbUser) {
        const inserted = await db
          .insert(savedSummaries)
          .values({
            userUid: req.dbUser.uid,
            lessonId: Number(lessonId),
            summaryType,
            language,
            contentMarkdown: result.contentMarkdown,
            citationsJson: result.citations,
          })
          .returning();
        savedRecord = inserted[0];
      }

      res.json({ ...result, savedSummary: savedRecord });
    } catch (error: any) {
      console.error('AI summarize error:', error);
      res.status(error.status || 500).json({ error: error.message || 'Failed to generate lesson summary.' });
    }
  });

  app.post('/api/ai/translate-lesson', async (req, res) => {
    try {
      const { lessonId } = req.body;
      if (!lessonId) return res.status(400).json({ error: 'lessonId is required.' });
      const result = await generateAiLessonTranslation(Number(lessonId));
      res.json(result);
    } catch (error: any) {
      console.error('AI translate error:', error);
      res.status(error.status || 500).json({ error: error.message || 'Failed to translate lesson.' });
    }
  });

  app.post('/api/ai/solve', optionalAuth, uploadHomeworkImage.single('image'), async (req: AuthRequest, res) => {
    try {
      const questionText = typeof req.body.questionText === 'string' ? req.body.questionText : '';
      const gradeCode = typeof req.body.gradeCode === 'string' ? req.body.gradeCode : 'sec3';
      const subjectCode = typeof req.body.subjectCode === 'string' ? req.body.subjectCode : undefined;
      const academicYear =
        typeof req.body.academicYear === 'string' ? req.body.academicYear : req.dbUser?.academicYear ?? '2026-2027';
      const semester = Number(req.body.semester ?? req.dbUser?.semester ?? 1);
      const language = req.body.language === 'en' ? 'en' : 'ar';

      if (!questionText.trim() && !req.file) {
        return res.status(400).json({ error: 'Please type a problem or upload an exercise image.' });
      }
      const selectionError = await validateCurriculumSelection({
        gradeCode,
        academicYear,
        term: semester,
        subjectCode,
        allowCatalogListedSubject: true,
      });
      if (selectionError) return res.status(400).json({ error: selectionError });

      const result = await solveStudentProblem({
        questionText,
        gradeCode,
        subjectCode,
        academicYear,
        semester,
        language,
        imageBase64: req.file ? req.file.buffer.toString('base64') : undefined,
        imageMimeType: req.file ? req.file.mimetype : undefined,
      });

      if (req.dbUser) {
        await db.insert(aiConversations).values({
          userUid: req.dbUser.uid,
          mode: 'problem_solver',
          gradeCode,
          subjectCode: subjectCode ?? '',
          academicYear,
          semester,
          title: (questionText || 'Homework Image Problem').slice(0, 70),
          messagesJson: [
            {
              role: 'user',
              content: questionText || '[Uploaded Homework Image]',
              timestamp: new Date().toISOString(),
            },
            {
              role: 'assistant',
              content: `**${result.solution.topicIdentified}**\n\nFinal Answer: ${result.solution.finalAnswer}`,
              timestamp: new Date().toISOString(),
              citations: result.citations,
            },
          ],
        });
      }

      res.json(result);
    } catch (error: any) {
      console.error('AI problem solver error:', error);
      res.status(error.status || 500).json({ error: error.message || 'Failed to solve problem.' });
    }
  });

  app.post('/api/ai/tutor', optionalAuth, async (req: AuthRequest, res) => {
    try {
      const {
        conversationId,
        message,
        history = [],
        gradeCode = 'sec3',
        subjectCode = '',
        academicYear: submittedYear,
        semester: submittedSemester,
        lessonId,
        language = 'ar',
      } = req.body;
      const academicYear =
        typeof submittedYear === 'string' ? submittedYear : req.dbUser?.academicYear ?? '2026-2027';
      const semester = Number(submittedSemester ?? req.dbUser?.semester ?? 1);

      if (!message || typeof message !== 'string') {
        return res.status(400).json({ error: 'Message text is required.' });
      }
      const selectionError = await validateCurriculumSelection({
        gradeCode,
        academicYear,
        term: semester,
        subjectCode: subjectCode || undefined,
        allowCatalogListedSubject: true,
      });
      if (selectionError) return res.status(400).json({ error: selectionError });

      const submittedConversationId = Number(conversationId);
      let existingConversation: typeof aiConversations.$inferSelect | undefined;
      if (req.dbUser && Number.isSafeInteger(submittedConversationId) && submittedConversationId > 0) {
        const rows = await db
          .select()
          .from(aiConversations)
          .where(
            and(
              eq(aiConversations.id, submittedConversationId),
              eq(aiConversations.userUid, req.dbUser.uid),
              eq(aiConversations.mode, 'tutor')
            )
          )
          .limit(1);
        const candidate = rows[0];
        if (
          candidate &&
          candidate.gradeCode === gradeCode &&
          candidate.subjectCode === (subjectCode || '') &&
          candidate.academicYear === academicYear &&
          candidate.semester === semester
        ) {
          existingConversation = candidate;
        }
      }

      const safeHistory = Array.isArray(history)
        ? history
            .filter(
              (item: any) =>
                item &&
                (item.role === 'user' || item.role === 'assistant') &&
                typeof item.content === 'string'
            )
            .slice(-8)
            .map((item: any) => ({ role: item.role, content: item.content.slice(-1800) }))
        : [];
      if (req.dbUser && conversationId && !existingConversation) {
        safeHistory.length = 0;
      }

      const result = await runAiStudyTutor({
        message,
        history: safeHistory,
        gradeCode,
        subjectCode: subjectCode || undefined,
        academicYear,
        semester,
        lessonId: lessonId ? Number(lessonId) : undefined,
        language,
        threadId: existingConversation?.teamilyThreadId ?? undefined,
      });

      let savedConversationId = existingConversation?.id ?? null;
      if (req.dbUser) {
        const now = new Date().toISOString();
        const newMessages = [
          ...safeHistory.map((h) => ({ ...h, timestamp: now })),
          { role: 'user' as const, content: message, timestamp: now },
          ...(result.status === 'completed'
            ? [{ role: 'assistant' as const, content: result.reply ?? '', timestamp: now, citations: result.citations }]
            : []),
        ];

        if (savedConversationId) {
          await db
            .update(aiConversations)
            .set({
              messagesJson: newMessages,
              teamilyThreadId: result.threadId,
              teamilyRunId: result.runId,
              gradeCode,
              subjectCode: subjectCode || '',
              academicYear,
              semester,
              updatedAt: new Date(),
            })
            .where(and(eq(aiConversations.id, savedConversationId), eq(aiConversations.userUid, req.dbUser.uid)));
        } else {
          const inserted = await db
            .insert(aiConversations)
            .values({
              userUid: req.dbUser.uid,
              mode: 'tutor',
              gradeCode,
              subjectCode: subjectCode || '',
              academicYear,
              semester,
              lessonId: lessonId ? Number(lessonId) : null,
              teamilyThreadId: result.threadId,
              teamilyRunId: result.runId,
              title: message.slice(0, 70),
              messagesJson: newMessages,
            })
            .returning();
          savedConversationId = inserted[0].id;
        }
      }

      const responseBody = { ...result, conversationId: savedConversationId };
      if (result.status === 'requires_approval' || result.status === 'running') {
        return res.status(202).json(responseBody);
      }
      if (result.status !== 'completed') {
        return res.status(502).json({ error: `SmartEducation AI returned an unexpected run status: ${result.status}.` });
      }
      res.json(responseBody);
    } catch (error: any) {
      const errorDetails = error instanceof Error
        ? {
            name: error.name,
            message: error.message,
            code: (error as NodeJS.ErrnoException).code,
            cause: error.cause instanceof Error
              ? { name: error.cause.name, message: error.cause.message, code: (error.cause as NodeJS.ErrnoException).code }
              : error.cause,
          }
        : { value: String(error) };
      console.error('AI tutor error details:', JSON.stringify(errorDetails));
      res.status(error.status || 500).json({
        error: error.message || 'AI Tutor failed to respond.',
        ...(error instanceof TeamilyClientError
          ? { code: error.code, runId: error.runId, threadId: error.threadId }
          : {}),
      });
    }
  });

  app.post('/api/ai/exam-generate', optionalAuth, async (req: AuthRequest, res) => {
    try {
      const {
        gradeCode = 'sec3',
        subjectCode = 'sec3-physics',
        academicYear: submittedYear,
        semester = 1,
        unitTitle = '',
        lessonId,
        lessonTitle = '',
        difficulty = 'medium',
        questionCount = 5,
        questionTypes = ['mcq', 'true_false', 'complete', 'written'],
        language = 'ar',
      } = req.body;
      const academicYear =
        typeof submittedYear === 'string' ? submittedYear : req.dbUser?.academicYear ?? '2026-2027';
      const selectedSemester = Number(semester);
      const selectionError = await validateCurriculumSelection({
        gradeCode,
        academicYear,
        term: selectedSemester,
        subjectCode,
      });
      if (selectionError) return res.status(400).json({ error: selectionError });

      const generated = await generatePracticeExam({
        gradeCode,
        subjectCode,
        academicYear,
        semester: selectedSemester,
        unitTitle,
        lessonId: lessonId ? Number(lessonId) : undefined,
        lessonTitle,
        difficulty,
        questionCount: Number(questionCount),
        questionTypes,
        language,
      });

      let savedExamId: number | null = null;
      if (req.dbUser) {
        const inserted = await db
          .insert(practiceExams)
          .values({
            userUid: req.dbUser.uid,
            gradeCode,
            subjectCode,
            academicYear,
            semester: selectedSemester,
            unitTitle,
            lessonTitle: lessonTitle || generated.examTitle || subjectCode,
            difficulty,
            language,
            questionsJson: generated.questions ?? [],
            answerKeyJson: generated.answerKey ?? [],
          })
          .returning();
        savedExamId = inserted[0].id;
      }

      res.json({ examId: savedExamId, isPracticeSimulation: true, ...generated });
    } catch (error: any) {
      console.error('AI exam generation error:', error);
      res.status(error.status || 500).json({ error: error.message || 'Failed to generate practice exam.' });
    }
  });

  app.post('/api/ai/exam/:id/submit', requireAuth, async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);
      const { answers = {}, score } = req.body;
      const updated = await db
        .update(practiceExams)
        .set({
          studentAnswersJson: answers,
          score: typeof score === 'number' ? score : null,
        })
        .where(and(eq(practiceExams.id, id), eq(practiceExams.userUid, req.dbUser!.uid)))
        .returning();

      res.json({ exam: updated[0] ?? null });
    } catch (error: any) {
      console.error('Submit practice exam error:', error);
      res.status(500).json({ error: 'Failed to save practice exam submission.' });
    }
  });

  // ==================== STUDENT DASHBOARD & PROGRESS ====================
  app.get('/api/student/dashboard', optionalAuth, async (req: AuthRequest, res) => {
    try {
      const gradeCode =
        (typeof req.query.grade === 'string' && req.query.grade) ||
        req.dbUser?.gradeCode ||
        'sec3';
      const academicYear =
        (typeof req.query.year === 'string' && req.query.year) ||
        req.dbUser?.academicYear ||
        '2026-2027';
      const semester = Number(req.query.term ?? req.dbUser?.semester ?? 1);
      const selectionError = await validateCurriculumSelection({ gradeCode, academicYear, term: semester });
      if (selectionError) return res.status(400).json({ error: selectionError });

      const gradeSubjects = await db
        .select()
        .from(subjects)
        .where(and(eq(subjects.gradeCode, gradeCode), eq(subjects.academicYear, academicYear)));
      const gradeSubjectIds = gradeSubjects.map((subject) => subject.id);
      const allUnits = gradeSubjectIds.length
        ? await db
            .select()
            .from(units)
            .where(and(inArray(units.subjectId, gradeSubjectIds), eq(units.semester, semester)))
        : [];
      const gradeUnitIds = allUnits.map((unit) => unit.id);
      const allLessons = gradeUnitIds.length
        ? await db
            .select({
              id: lessons.id,
              unitId: lessons.unitId,
              titleAr: lessons.titleAr,
              titleEn: lessons.titleEn,
              chapterAr: lessons.chapterAr,
              chapterEn: lessons.chapterEn,
              sourceVerified: lessons.sourceVerified,
            })
            .from(lessons)
            .where(and(inArray(lessons.unitId, gradeUnitIds), eq(lessons.sourceVerified, true)))
        : [];
      const gradeUnits = allUnits;
      const gradeLessons = allLessons;

      const upcomingAssessments = await db
        .select()
        .from(ministryAssessments)
        .where(
          and(
            eq(ministryAssessments.gradeCode, gradeCode),
            eq(ministryAssessments.academicYear, academicYear),
            eq(ministryAssessments.semester, semester),
            eq(ministryAssessments.isOfficialVerified, true)
          )
        )
        .orderBy(desc(ministryAssessments.publicationDate))
        .limit(6);

      let progressRecords: typeof studentProgress.$inferSelect[] = [];
      let summaries: typeof savedSummaries.$inferSelect[] = [];
      let recentChats: typeof aiConversations.$inferSelect[] = [];
      let recentExams: typeof practiceExams.$inferSelect[] = [];

      if (req.dbUser) {
        [progressRecords, summaries, recentChats, recentExams] = await Promise.all([
          db
            .select()
            .from(studentProgress)
            .where(
              and(
                eq(studentProgress.userUid, req.dbUser.uid),
                inArray(studentProgress.lessonId, gradeLessons.map((lesson) => lesson.id))
              )
            ),
          db
            .select()
            .from(savedSummaries)
            .where(
              and(
                eq(savedSummaries.userUid, req.dbUser.uid),
                inArray(savedSummaries.lessonId, gradeLessons.map((lesson) => lesson.id))
              )
            )
            .orderBy(desc(savedSummaries.createdAt))
            .limit(8),
          db
            .select()
            .from(aiConversations)
            .where(
              and(
                eq(aiConversations.userUid, req.dbUser.uid),
                eq(aiConversations.gradeCode, gradeCode),
                eq(aiConversations.academicYear, academicYear),
                eq(aiConversations.semester, semester)
              )
            )
            .orderBy(desc(aiConversations.updatedAt))
            .limit(6),
          db
            .select()
            .from(practiceExams)
            .where(
              and(
                eq(practiceExams.userUid, req.dbUser.uid),
                eq(practiceExams.gradeCode, gradeCode),
                eq(practiceExams.academicYear, academicYear),
                eq(practiceExams.semester, semester)
              )
            )
            .orderBy(desc(practiceExams.createdAt))
            .limit(6),
        ]);
      }

      const completedLessonIds = new Set(
        progressRecords.filter((p) => p.completed).map((p) => p.lessonId)
      );
      const masteryByLesson = new Map(progressRecords.map((p) => [p.lessonId, p.masteryScore]));

      const subjectStats = gradeSubjects.map((s) => {
        const sUnits = gradeUnits.filter((u) => u.subjectId === s.id);
        const sUnitIds = new Set(sUnits.map((u) => u.id));
        const sLessons = gradeLessons.filter((l) => sUnitIds.has(l.unitId));
        const completed = sLessons.filter((l) => completedLessonIds.has(l.id)).length;
        return {
          ...s,
          totalLessons: sLessons.length,
          completedLessons: completed,
          progressPercent: sLessons.length > 0 ? Math.round((completed / sLessons.length) * 100) : 0,
        };
      });

      // Weak topics: studied lessons with mastery < 70 or low practice exam scores
      const weakTopics = gradeLessons
        .filter((l) => {
          const score = masteryByLesson.get(l.id);
          return typeof score === 'number' && score > 0 && score < 70;
        })
        .map((l) => ({
          lessonId: l.id,
          titleAr: l.titleAr,
          titleEn: l.titleEn,
          masteryScore: masteryByLesson.get(l.id) ?? 0,
        }));

      const recommendedLessons = gradeLessons
        .filter((l) => !completedLessonIds.has(l.id))
        .slice(0, 4)
        .map((l) => {
          const u = gradeUnits.find((unit) => unit.id === l.unitId);
          const s = gradeSubjects.find((sub) => sub.id === u?.subjectId);
          return {
            lessonId: l.id,
            titleAr: l.titleAr,
            titleEn: l.titleEn,
            subjectCode: s?.code ?? '',
            subjectNameAr: s?.nameAr ?? '',
            subjectNameEn: s?.nameEn ?? '',
          };
        });

      const totalCompletedInGrade = gradeLessons.filter((l) => completedLessonIds.has(l.id)).length;

      res.json({
        gradeCode,
        academicYear,
        semester,
        stats: {
          totalSubjects: gradeSubjects.length,
          totalLessons: gradeLessons.length,
          completedLessons: totalCompletedInGrade,
          completionPercent:
            gradeLessons.length > 0 ? Math.round((totalCompletedInGrade / gradeLessons.length) * 100) : 0,
          savedSummariesCount: summaries.length,
          practiceExamsCount: recentExams.length,
          aiSessionsCount: recentChats.length,
        },
        subjects: subjectStats,
        upcomingAssessments,
        savedSummaries: summaries,
        recentConversations: recentChats,
        recentPracticeExams: recentExams,
        weakTopics,
        recommendedLessons,
      });
    } catch (error: any) {
      console.error('Student dashboard error:', error);
      res.status(500).json({ error: 'Failed to load student dashboard.' });
    }
  });

  app.post('/api/student/progress', requireAuth, async (req: AuthRequest, res) => {
    try {
      const { lessonId, completed = true, masteryScore = 85 } = req.body;
      if (!lessonId) return res.status(400).json({ error: 'lessonId is required.' });

      const existing = await db
        .select()
        .from(studentProgress)
        .where(
          and(
            eq(studentProgress.userUid, req.dbUser!.uid),
            eq(studentProgress.lessonId, Number(lessonId))
          )
        )
        .limit(1);

      let record;
      if (existing.length > 0) {
        const updated = await db
          .update(studentProgress)
          .set({
            completed: Boolean(completed),
            masteryScore: Number(masteryScore),
            lastStudiedAt: new Date(),
          })
          .where(eq(studentProgress.id, existing[0].id))
          .returning();
        record = updated[0];
      } else {
        const inserted = await db
          .insert(studentProgress)
          .values({
            userUid: req.dbUser!.uid,
            lessonId: Number(lessonId),
            completed: Boolean(completed),
            masteryScore: Number(masteryScore),
          })
          .returning();
        record = inserted[0];
      }
      res.json({ progress: record });
    } catch (error: any) {
      console.error('Progress update error:', error);
      res.status(500).json({ error: 'Failed to update lesson progress.' });
    }
  });

  // ==================== ADMIN CONTROL PANEL & MOE UPDATE ENGINE ====================
  app.get('/api/admin/overview', requireAuth, requireAdmin, async (_req: AuthRequest, res) => {
    try {
      const [
        allSubjects,
        allVersions,
        allAssessments,
        monitorLogs,
        allUsers,
        allYears,
        allGrades,
        allTextbooks,
        auditLogs,
      ] = await Promise.all([
        db.select().from(subjects).orderBy(subjects.gradeCode, subjects.nameEn),
        db.select().from(curriculumVersions).orderBy(desc(curriculumVersions.createdAt)).limit(30),
        db.select().from(ministryAssessments).orderBy(desc(ministryAssessments.createdAt)).limit(50),
        db.select().from(ministryMonitorLogs).orderBy(desc(ministryMonitorLogs.checkedAt)).limit(20),
        db.select().from(users).orderBy(desc(users.createdAt)).limit(50),
        db.select().from(academicYears).orderBy(desc(academicYears.isActive), academicYears.code),
        db.select().from(grades).orderBy(grades.orderIndex),
        db.select().from(textbooks).orderBy(desc(textbooks.uploadedAt)).limit(100),
        db.select().from(adminAuditLogs).orderBy(desc(adminAuditLogs.createdAt)).limit(40),
      ]);

      res.json({
        subjects: allSubjects,
        versions: allVersions,
        assessments: allAssessments,
        monitorLogs,
        users: allUsers,
        academicYears: allYears,
        grades: allGrades,
        textbooks: allTextbooks.map(({ extractedText: _text, ...book }) => book),
        auditLogs,
      });
    } catch (error: any) {
      console.error('Admin overview error:', error);
      res.status(500).json({ error: 'Failed to load admin control panel.' });
    }
  });

  // Live Ministry of Education (moe.gov.eg) discovery check
  app.post('/api/admin/moe-check', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const targetUrl =
        typeof req.body.targetUrl === 'string' && req.body.targetUrl.trim()
          ? req.body.targetUrl.trim()
          : 'https://studentbooks.moe.gov.eg/Performance_Assessments/';

      const checkResult = await runMoePortalDiscovery(targetUrl);

      const inserted = await db
        .insert(ministryMonitorLogs)
        .values({
          targetUrl,
          status: checkResult.status,
          discoveredCount: checkResult.discovered.length,
          discoveredResourcesJson: checkResult.discovered,
          notes: checkResult.notes,
        })
        .returning();

      await logAdminAction(req, 'MOE_PORTAL_SCAN', 'ministry_portal', targetUrl, {
        status: checkResult.status,
        discoveredCount: checkResult.discovered.length,
      });

      res.json({ log: inserted[0], discovered: checkResult.discovered });
    } catch (error: any) {
      console.error('MOE check error:', error);
      res.status(400).json({ error: error.message || 'Ministry portal check failed.' });
    }
  });

  // Upload Official Curriculum PDF -> Extract Text -> AI Diff against stored curriculum -> Queue Pending Version (NEVER auto-overwrite!)
  app.post(
    '/api/admin/upload-curriculum',
    requireAuth,
    requireAdmin,
    uploadPdf.single('file'),
    async (req: AuthRequest, res) => {
      try {
        const subjectId = Number(req.body.subjectId);
        const versionLabel = String(req.body.versionLabel || `v${Date.now()}`);
        const academicYear = String(req.body.academicYear || '2026-2027');
        const semester = Number(req.body.semester ?? req.body.term ?? 1);
        const sourceUrl = String(req.body.sourceUrl || 'https://studentbooks.moe.gov.eg/');
        const documentTitle = String(
          req.body.documentTitle || req.file?.originalname || 'Official Curriculum Document'
        );

        if (!subjectId || Number.isNaN(subjectId)) {
          return res.status(400).json({ error: 'Valid subjectId is required.' });
        }
        if (!req.file) {
          return res.status(400).json({ error: 'Official PDF or text document file is required.' });
        }
        if (!/^\d{4}-\d{4}$/.test(academicYear) || (semester !== 1 && semester !== 2)) {
          return res.status(400).json({ error: 'Select a valid academic year and Egyptian term.' });
        }

        const subjRows = await db.select().from(subjects).where(eq(subjects.id, subjectId)).limit(1);
        if (subjRows.length === 0) return res.status(404).json({ error: 'Subject not found.' });
        const subject = subjRows[0];
        if (subject.academicYear !== academicYear) {
          return res.status(400).json({ error: 'The subject does not belong to the selected academic year.' });
        }
        const sourceCheck = isVerifiedMoeUrl(sourceUrl);
        if (!sourceCheck.verified || new URL(sourceUrl).protocol !== 'https:') {
          return res.status(400).json({ error: 'Curriculum source must be an HTTPS Ministry of Education address.' });
        }

        const buffer = fs.readFileSync(req.file.path);
        const extractedText = await extractTextFromPdfBuffer(buffer, req.file.mimetype);

        // Fetch existing lessons to compare against
        const subjUnits = await db.select().from(units).where(eq(units.subjectId, subject.id));
        const unitIds = new Set(subjUnits.map((u) => u.id));
        const existingLessons = (await db.select().from(lessons)).filter((l) => unitIds.has(l.unitId));
        const existingSummary = existingLessons
          .map((l) => `- ${l.titleAr} (${l.titleEn}): ${l.contentAr.slice(0, 220)}`)
          .join('\n');

        const diffReport = await analyzeCurriculumDiffAndExtract({
          subjectNameAr: subject.nameAr,
          subjectNameEn: subject.nameEn,
          existingLessonsSummary: existingSummary,
          extractedDocumentText: extractedText,
          documentTitle,
        });

        const inserted = await db
          .insert(curriculumVersions)
          .values({
            subjectId: subject.id,
            versionLabel,
            academicYear,
            semester,
            sourceUrl,
            documentTitle,
            localFilePath: `/uploads/${req.file.filename}`,
            extractedText: extractedText.slice(0, 50000),
            diffSummaryAr: diffReport.diffSummaryAr ?? '',
            diffSummaryEn: diffReport.diffSummaryEn ?? '',
            changeReportJson: {
              addedTopics: diffReport.addedTopics ?? [],
              modifiedLessons: diffReport.modifiedLessons ?? [],
              removedChapters: diffReport.removedChapters ?? [],
              extractedLessonsPreview: diffReport.extractedLessonsPreview ?? [],
            },
            status: 'pending_review',
            uploadedByUid: req.dbUser!.uid,
          })
          .returning();

        await logAdminAction(req, 'UPLOAD_CURRICULUM_VERSION', 'curriculum_version', String(inserted[0].id), {
          subjectCode: subject.code,
          versionLabel,
          documentTitle,
        });

        res.json({ version: inserted[0] });
      } catch (error: any) {
        console.error('Upload curriculum error:', error);
        res.status(error.status || 500).json({ error: error.message || 'Failed to process curriculum PDF.' });
      }
    }
  );

  app.post(
    '/api/admin/upload-textbook',
    requireAuth,
    requireAdmin,
    uploadPrivatePdf.single('file'),
    async (req: AuthRequest, res) => {
      let storedPath: string | null = null;
      try {
        const { title, academicYear, gradeCode, subjectCode, sourceUrl, version } = req.body;
        const term = Number(req.body.term);
        if (!req.file) {
          return res.status(400).json({ error: 'An official PDF textbook file is required.' });
        }
        if (
          !req.file.originalname.toLowerCase().endsWith('.pdf') ||
          !req.file.buffer.subarray(0, 5).equals(Buffer.from('%PDF-'))
        ) {
          return res.status(400).json({ error: 'The uploaded file is not a valid PDF textbook.' });
        }
        if (!title || !academicYear || !gradeCode || !subjectCode || !sourceUrl || !version) {
          return res.status(400).json({ error: 'Title, academic year, grade, term, subject, source URL, and version are required.' });
        }
        if (req.body.permissionConfirmed !== 'true') {
          return res.status(400).json({ error: 'Confirm that local storage and student access are legally permitted before uploading.' });
        }
        if (!/^\d{4}-\d{4}$/.test(String(academicYear)) || (term !== 1 && term !== 2)) {
          return res.status(400).json({ error: 'Use a valid academic year and select term 1 or 2.' });
        }

        const source = isVerifiedMoeUrl(String(sourceUrl));
        if (!source.verified || new URL(String(sourceUrl)).protocol !== 'https:') {
          return res.status(400).json({ error: 'The source must be an HTTPS address on an official moe.gov.eg domain.' });
        }
        const [yearRows, gradeRows, subjectRows] = await Promise.all([
          db.select().from(academicYears).where(eq(academicYears.code, String(academicYear))).limit(1),
          db.select().from(grades).where(eq(grades.code, String(gradeCode))).limit(1),
          db.select().from(subjects).where(eq(subjects.code, String(subjectCode))).limit(1),
        ]);
        if (yearRows.length === 0 || gradeRows.length === 0) {
          return res.status(400).json({ error: 'Academic year or Egyptian grade is not configured.' });
        }
        const grade = gradeRows[0];
        const subject = subjectRows[0];
        if (!subject || subject.gradeCode !== grade.code || subject.academicYear !== String(academicYear)) {
          return res.status(400).json({ error: 'The subject must match the selected grade and academic year.' });
        }
        if (!['preparatory', 'secondary'].includes(grade.stage)) {
          return res.status(400).json({ error: 'The selected grade has an unrecognized Egyptian educational stage.' });
        }
        const gradeNumber = grade.code.match(/\d+$/)?.[0];
        if (!gradeNumber) return res.status(400).json({ error: 'The grade code does not contain a valid grade number.' });
        const subjectDirectory = subject.code.split('-').slice(1).join('-') || subject.code;
        const versionDirectory = String(version).trim().toLowerCase().replace(/[^a-z0-9._-]/g, '_');
        if (!/^[a-z0-9._-]{1,40}$/.test(versionDirectory)) {
          return res.status(400).json({ error: 'Version may contain only letters, numbers, dots, underscores, and hyphens.' });
        }

        const stageGradeDirectory = `grade_${gradeNumber}`;
        const target = path.resolve(
          CURRICULUM_STORAGE_DIR,
          String(academicYear),
          grade.stage,
          stageGradeDirectory,
          `term_${term}`,
          subjectDirectory,
          `version_${versionDirectory}`,
          'textbook.pdf'
        );
        if (!target.startsWith(`${CURRICULUM_STORAGE_DIR}${path.sep}`)) {
          return res.status(400).json({ error: 'Invalid textbook storage path.' });
        }
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        await fs.promises.writeFile(target, req.file.buffer, { flag: 'wx' });
        storedPath = target;
        const extractedText = await extractTextFromPdfBuffer(req.file.buffer, 'application/pdf');
        if (!extractedText.trim()) {
          throw new Error('No readable textbook text was extracted. Scanned PDFs require a successful OCR pass before import.');
        }

        const inserted = await db
          .insert(textbooks)
          .values({
            title: String(title).trim(),
            academicYear: String(academicYear),
            stage: grade.stage,
            gradeCode: grade.code,
            term,
            subjectCode: subject.code,
            subjectNameAr: subject.nameAr,
            subjectNameEn: subject.nameEn,
            sourceUrl: String(sourceUrl),
            sourceDomain: source.domain,
            version: String(version).trim(),
            permissionConfirmed: true,
            verificationStatus: 'pending_review',
            localFilePath: path.relative(process.cwd(), target),
            extractedText: extractedText.slice(0, 100000),
            uploadedByUid: req.dbUser!.uid,
          })
          .returning();
        await logAdminAction(req, 'UPLOAD_EGYPTIAN_TEXTBOOK', 'textbook', String(inserted[0].id), {
          academicYear,
          gradeCode,
          term,
          subjectCode,
          sourceDomain: source.domain,
          verificationStatus: 'pending_review',
        });
        res.json({ textbook: inserted[0] });
      } catch (error: any) {
        if (storedPath && fs.existsSync(storedPath)) {
          await fs.promises.unlink(storedPath).catch((cleanupError) => {
            console.error('Failed to remove incomplete textbook upload:', cleanupError);
          });
        }
        console.error('Textbook upload error:', error);
        res.status(500).json({ error: error.message || 'Failed to store textbook PDF.' });
      }
    }
  );

  app.post('/api/admin/textbooks/:id/verification', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);
      const status = req.body.status;
      if (!Number.isSafeInteger(id) || id < 1 || !['verified', 'rejected'].includes(status)) {
        return res.status(400).json({ error: 'A valid textbook ID and verification status are required.' });
      }
      const records = await db.select().from(textbooks).where(eq(textbooks.id, id)).limit(1);
      const textbook = records[0];
      if (!textbook) return res.status(404).json({ error: 'Textbook record not found.' });
      if (status === 'verified' && !textbook.permissionConfirmed) {
        return res.status(400).json({ error: 'Textbook storage permission has not been confirmed.' });
      }
      const source = isVerifiedMoeUrl(textbook.sourceUrl);
      if (status === 'verified' && (!source.verified || new URL(textbook.sourceUrl).protocol !== 'https:')) {
        return res.status(400).json({ error: 'Only textbooks with an HTTPS Ministry source can be verified.' });
      }
      const updated = await db
        .update(textbooks)
        .set({ verificationStatus: status })
        .where(eq(textbooks.id, id))
        .returning();
      await logAdminAction(req, 'VERIFY_EGYPTIAN_TEXTBOOK', 'textbook', String(id), {
        status,
        sourceDomain: textbook.sourceDomain,
      });
      res.json({ textbook: updated[0] });
    } catch (error) {
      console.error('Textbook verification error:', error);
      res.status(500).json({ error: 'Failed to update textbook verification status.' });
    }
  });

  // Admin explicitly approves a queued curriculum version -> publishes new lessons & archives old version
  app.post('/api/admin/versions/:id/approve', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);
      const rows = await db
        .select()
        .from(curriculumVersions)
        .where(eq(curriculumVersions.id, id))
        .limit(1);
      if (rows.length === 0) return res.status(404).json({ error: 'Version not found.' });
      const version = rows[0];

      // Archive previously approved versions for this subject
      await db
        .update(curriculumVersions)
        .set({ status: 'archived' })
        .where(
          and(
            eq(curriculumVersions.subjectId, version.subjectId),
          eq(curriculumVersions.academicYear, version.academicYear),
          eq(curriculumVersions.semester, version.semester),
          eq(curriculumVersions.status, 'approved')
          )
        );

      // Publish extracted lessons preview into a versioned unit if present
      const previews = version.changeReportJson?.extractedLessonsPreview ?? [];
      if (previews.length > 0) {
        const existingUnits = await db
          .select()
          .from(units)
          .where(eq(units.subjectId, version.subjectId));
        const existingTermUnit = existingUnits.find((unit) => unit.semester === version.semester);
        let targetUnitId = existingTermUnit?.id;
        if (!targetUnitId) {
          const newUnit = await db
            .insert(units)
            .values({
              subjectId: version.subjectId,
              semester: version.semester,
              orderIndex: 1,
              titleAr: previews[0].unitTitleAr || `تحديث ${version.versionLabel}`,
              titleEn: `Update ${version.versionLabel}`,
              descriptionAr: version.diffSummaryAr,
              descriptionEn: version.diffSummaryEn,
            })
            .returning();
          targetUnitId = newUnit[0].id;
        }

        for (let i = 0; i < previews.length; i++) {
          const p = previews[i];
          await db.insert(lessons).values({
            unitId: targetUnitId,
            chapterAr: p.unitTitleAr || version.versionLabel,
            chapterEn: version.versionLabel,
            orderIndex: 10 + i,
            titleAr: p.titleAr,
            titleEn: p.titleEn || p.titleAr,
            contentAr: p.summaryAr || version.extractedText.slice(0, 2000),
            contentEn: null,
            isOfficialEn: false,
            learningObjectivesAr: p.objectivesAr ?? [],
            learningObjectivesEn: [],
            officialSourceUrl: version.sourceUrl || 'https://studentbooks.moe.gov.eg/',
            sourceVerified: isVerifiedMoeUrl(version.sourceUrl || '').verified,
            publishedDate: new Date().toISOString().slice(0, 10),
            versionNumber: 2,
          });
        }
      }

      const updated = await db
        .update(curriculumVersions)
        .set({
          status: 'approved',
          approvedByUid: req.dbUser!.uid,
          publishedAt: new Date(),
        })
        .where(eq(curriculumVersions.id, id))
        .returning();

      await logAdminAction(req, 'APPROVE_CURRICULUM_VERSION', 'curriculum_version', String(id), {
        versionLabel: version.versionLabel,
        lessonsPublished: previews.length,
      });

      res.json({ version: updated[0] });
    } catch (error: any) {
      console.error('Approve version error:', error);
      res.status(500).json({ error: 'Failed to approve curriculum version.' });
    }
  });

  app.post('/api/admin/versions/:id/reject', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);
      const updated = await db
        .update(curriculumVersions)
        .set({ status: 'rejected', approvedByUid: req.dbUser!.uid })
        .where(eq(curriculumVersions.id, id))
        .returning();

      await logAdminAction(req, 'REJECT_CURRICULUM_VERSION', 'curriculum_version', String(id), {});
      res.json({ version: updated[0] });
    } catch (error: any) {
      res.status(500).json({ error: 'Failed to reject version.' });
    }
  });

  // Upload Official Ministry Assessment PDF (keeps original PDF intact!)
  app.post(
    '/api/admin/upload-assessment',
    requireAuth,
    requireAdmin,
    uploadPdf.single('file'),
    async (req: AuthRequest, res) => {
      try {
        const {
          titleAr,
          titleEn,
          gradeCode,
          subjectCode,
          academicYear = '2026-2027',
          semester = 1,
          periodLabelAr = 'الأسبوع الأول',
          periodLabelEn = 'Week 1',
          assessmentType = 'weekly',
          officialSourceUrl = 'https://studentbooks.moe.gov.eg/Performance_Assessments/',
          publicationDate = new Date().toISOString().slice(0, 10),
          descriptionAr = '',
          descriptionEn = '',
        } = req.body;

        if (!titleAr || !gradeCode || !subjectCode) {
          return res.status(400).json({ error: 'titleAr, gradeCode, and subjectCode are required.' });
        }
        if (!req.file) {
          return res.status(400).json({ error: 'An official assessment PDF is required.' });
        }
        if (
          !req.file.originalname.toLowerCase().endsWith('.pdf') ||
          !fs.readFileSync(req.file.path).subarray(0, 5).equals(Buffer.from('%PDF-'))
        ) {
          await fs.promises.unlink(req.file.path);
          return res.status(400).json({ error: 'The uploaded assessment file is not a valid PDF.' });
        }

        const check = isVerifiedMoeUrl(officialSourceUrl);
        const selectionError = await validateCurriculumSelection({
          gradeCode,
          academicYear,
          term: Number(semester),
          subjectCode,
        });
        if (selectionError) return res.status(400).json({ error: selectionError });
        if (!check.verified || new URL(officialSourceUrl).protocol !== 'https:') {
          return res.status(400).json({ error: 'Assessment source must be an HTTPS Ministry of Education address.' });
        }

        const inserted = await db
          .insert(ministryAssessments)
          .values({
            titleAr,
            titleEn: titleEn || titleAr,
            gradeCode,
            subjectCode,
            academicYear,
            semester: Number(semester),
            periodLabelAr,
            periodLabelEn,
            assessmentType,
            officialSourceUrl,
            sourceDomain: check.domain,
            isOfficialVerified: check.verified && Boolean(req.file),
            localFilePath: `/uploads/${req.file.filename}`,
            publicationDate,
            descriptionAr,
            descriptionEn,
            practiceQuestionsJson: [],
          })
          .returning();

        await logAdminAction(req, 'UPLOAD_ASSESSMENT', 'ministry_assessment', String(inserted[0].id), {
          titleAr,
          isOfficialVerified: check.verified && Boolean(req.file),
          hasPdf: true,
        });

        res.json({ assessment: inserted[0] });
      } catch (error: any) {
        console.error('Upload assessment error:', error);
        res.status(500).json({ error: error.message || 'Failed to add assessment.' });
      }
    }
  );

  app.post('/api/admin/subjects', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const {
        code,
        gradeCode,
        nameAr,
        nameEn,
        track = 'all',
        languageTrack = 'arabic_and_english',
        academicYear = '2026-2027',
        descriptionAr = '',
        descriptionEn = '',
        officialBookUrlAr = 'https://studentbooks.moe.gov.eg/',
        officialBookUrlEn = null,
      } = req.body;

      if (!code || !gradeCode || !nameAr || !nameEn) {
        return res.status(400).json({ error: 'code, gradeCode, nameAr, and nameEn are required.' });
      }
      if (!/^[a-z0-9-]+$/.test(String(code).toLowerCase())) {
        return res.status(400).json({ error: 'Subject codes may contain only lowercase letters, numbers, and hyphens.' });
      }
      const [gradeRows, yearRows] = await Promise.all([
        db.select().from(grades).where(eq(grades.code, String(gradeCode))).limit(1),
        db.select().from(academicYears).where(eq(academicYears.code, String(academicYear))).limit(1),
      ]);
      if (gradeRows.length === 0 || yearRows.length === 0) {
        return res.status(400).json({ error: 'Select a configured Egyptian grade and academic year.' });
      }

      const inserted = await db
        .insert(subjects)
        .values({
          code: code.toLowerCase().trim(),
          gradeCode,
          nameAr,
          nameEn,
          track,
          languageTrack,
          academicYear,
          descriptionAr,
          descriptionEn,
          officialBookUrlAr,
          officialBookUrlEn: officialBookUrlEn || null,
        })
        .returning();

      await logAdminAction(req, 'CREATE_SUBJECT', 'subject', inserted[0].code, { gradeCode, nameEn });
      res.json({ subject: inserted[0] });
    } catch (error: any) {
      res.status(400).json({ error: error.message || 'Failed to create subject.' });
    }
  });

  app.post('/api/admin/academic-years', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const { code, labelAr, labelEn, isActive = false } = req.body;
      if (!code || !labelAr || !labelEn || !/^\d{4}-\d{4}$/.test(String(code))) {
        return res.status(400).json({ error: 'code, labelAr, and labelEn are required.' });
      }
      if (isActive) {
        await db.update(academicYears).set({ isActive: false });
      }
      const inserted = await db
        .insert(academicYears)
        .values({ code, labelAr, labelEn, isActive: Boolean(isActive) })
        .returning();

      await logAdminAction(req, 'CREATE_ACADEMIC_YEAR', 'academic_year', code, { isActive });
      res.json({ academicYear: inserted[0] });
    } catch (error: any) {
      res.status(400).json({ error: error.message || 'Failed to create academic year.' });
    }
  });

  app.post('/api/admin/grades', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const { code, stage, nameAr, nameEn, shortAr, shortEn, orderIndex } = req.body;
      const validStages = ['preparatory', 'secondary'];
      if (
        typeof code !== 'string' ||
        !/^(prep[1-3]|sec[1-3])$/.test(code) ||
        !validStages.includes(stage) ||
        !nameAr ||
        !nameEn ||
        !shortAr ||
        !shortEn ||
        !Number.isInteger(Number(orderIndex))
      ) {
        return res.status(400).json({ error: 'Provide a valid Egyptian grade code, stage, bilingual names, and display order.' });
      }
      const expectedStage = code.startsWith('prep')
        ? 'preparatory'
        : 'secondary';
      if (stage !== expectedStage) {
        return res.status(400).json({ error: 'Grade code and educational stage do not match.' });
      }
      const inserted = await db
        .insert(grades)
        .values({
          code,
          stage,
          nameAr: String(nameAr).trim(),
          nameEn: String(nameEn).trim(),
          shortAr: String(shortAr).trim(),
          shortEn: String(shortEn).trim(),
          orderIndex: Number(orderIndex),
        })
        .returning();
      await logAdminAction(req, 'CREATE_EGYPTIAN_GRADE', 'grade', code, { stage, orderIndex });
      res.json({ grade: inserted[0] });
    } catch (error: any) {
      res.status(400).json({ error: error.message || 'Failed to create grade.' });
    }
  });

  app.patch('/api/admin/users/:id/role', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);
      const role = req.body.role === 'admin' ? 'admin' : 'student';
      const updated = await db
        .update(users)
        .set({ role, updatedAt: new Date() })
        .where(eq(users.id, id))
        .returning();

      await logAdminAction(req, 'UPDATE_USER_ROLE', 'user', String(id), { newRole: role });
      res.json({ user: updated[0] });
    } catch (error: any) {
      res.status(500).json({ error: 'Failed to update user role.' });
    }
  });

  // RAG diagnostic endpoint (for verifying semantic retrieval on any query)
  app.get('/api/rag/retrieve', async (req, res) => {
    try {
      const q = typeof req.query.q === 'string' ? req.query.q : '';
      const grade = typeof req.query.grade === 'string' ? req.query.grade : undefined;
      const subject = typeof req.query.subject === 'string' ? req.query.subject : undefined;
      const chunks = await retrieveCurriculumContext({
        query: q,
        gradeCode: grade,
        subjectCode: subject,
        topK: 4,
      });
      res.json({ chunks });
    } catch (error: any) {
      res.status(500).json({ error: 'RAG retrieval failed.' });
    }
  });

  // Always return JSON for API failures so the frontend never tries to parse an HTML error page.
  app.use((error: any, req: any, res: any, next: any) => {
    const detail = error instanceof Error
      ? { name: error.name, message: error.message, code: (error as NodeJS.ErrnoException).code, stack: error.stack }
      : { value: String(error) };
    console.error('Unhandled Express request error:', JSON.stringify(detail));
    if (req.path === '/api' || req.path.startsWith('/api/')) {
      return res.status(500).json({ error: 'The API request failed. Check the Worker database connection and logs.' });
    }
    return next(error);
  });

  // The Worker serves frontend assets through the ASSETS binding.
  // Keep the existing Vite/static server path for local Node.js development.
  if (process.env.CLOUDFLARE_WORKER !== 'true') {
    if (process.env.NODE_ENV !== 'production') {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      app.use(vite.middlewares);
    } else {
      const distPath = path.resolve(process.cwd(), 'dist');
      app.use(express.static(distPath));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distPath, 'index.html'));
      });
    }

    app.listen(PORT, '0.0.0.0', () => {
      console.log(`Smart Study Egyptian Education Platform listening on http://0.0.0.0:${PORT}`);
    });
  }

  return app;
}

if (process.env.CLOUDFLARE_WORKER !== 'true') {
  createApp().catch((err) => {
    console.error('Fatal server startup error:', err);
    process.exit(1);
  });
}
