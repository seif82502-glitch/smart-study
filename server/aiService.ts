import { GoogleGenAI, Type } from '@google/genai';
import { eq } from 'drizzle-orm';
import { db } from '../src/db/index.ts';
import { lessons, subjects, textbooks, units } from '../src/db/schema.ts';
import { TeamilyAgentClient, TeamilyClientError } from './teamilyClient.ts';

let cachedClient: GoogleGenAI | null = null;
let cachedApiKey: string | null = null;

export function getAiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new AiServiceError(
      'GEMINI_API_KEY is not configured on the server. Please select an API key in Settings > Secrets.',
      403,
      'API_KEY_MISSING'
    );
  }
  if (!cachedClient || cachedApiKey !== apiKey) {
    cachedApiKey = apiKey;
    cachedClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return cachedClient;
}

const PRIMARY_MODEL = 'gemini-4-hydrogen';
const FALLBACK_MODEL = 'gemini-3.1-flash-lite';

export class AiServiceError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 500, code = 'AI_ERROR', options?: ErrorOptions) {
    super(message, options);
    this.name = 'AiServiceError';
    this.status = status;
    this.code = code;
  }
}

function isQuotaOrRateLimitError(err: any): boolean {
  const msg = String(err?.message ?? err ?? '');
  const status = err?.status ?? err?.code;
  return (
    status === 429 ||
    msg.includes('429') ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('RATE_LIMIT_EXCEEDED') ||
    msg.includes('Quota exceeded')
  );
}

function isAuthKeyError(err: any): boolean {
  const msg = String(err?.message ?? err ?? '');
  const status = err?.status ?? err?.code;
  return (
    status === 403 ||
    msg.includes('PERMISSION_DENIED') ||
    msg.includes('API_KEY_INVALID')
  );
}

export async function generateContentWithResilience(params: {
  contents: any;
  config?: Record<string, any>;
}) {
  const ai = getAiClient();
  const modelsToTry = [PRIMARY_MODEL, FALLBACK_MODEL];
  let lastError: any = null;

  for (const model of modelsToTry) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await ai.models.generateContent({
          model,
          contents: params.contents,
          config: params.config,
        });
      } catch (err: any) {
        lastError = err;
        const msg = String(err?.message ?? '');
        const zeroQuota = msg.includes('"quota_limit_value":"0"') || msg.includes('limit: 0');

        // If this model has 0 RPM quota in the current region/tier, immediately try the next model
        if (isQuotaOrRateLimitError(err)) {
          if (zeroQuota) {
            break;
          }
          if (attempt === 0) {
            await new Promise((r) => setTimeout(r, 800));
            continue;
          }
          break;
        }
        // Non-rate-limit error (e.g. 400/403): don't silently retry across models
        break;
      }
    }
  }

  if (isQuotaOrRateLimitError(lastError)) {
    throw new AiServiceError(
      'تم بلوغ حد الحصة المتاحة لـ Gemini API (429 RESOURCE_EXHAUSTED) في المنطقة الحالية. يرجى فتح Settings > Secrets واختيار مفتاح Gemini API مرتبط بحساب فوترة (Billing-enabled) لرفع الحصة. | Gemini API quota limit reached (429 RESOURCE_EXHAUSTED). Please open Settings > Secrets and select a billing-enabled Gemini API key to increase your quota.',
      429,
      'RESOURCE_EXHAUSTED',
      { cause: lastError }
    );
  }
  if (isAuthKeyError(lastError)) {
    throw new AiServiceError(
      'مفتاح Gemini API غير صالح أو لا يملك الصلاحية. يرجى التحقق منه في Settings > Secrets. | Gemini API key permission denied or invalid. Please verify your API key in Settings > Secrets.',
      403,
      'API_KEY_INVALID',
      { cause: lastError }
    );
  }
  throw new AiServiceError(
    lastError?.message || 'Gemini AI request failed. Please try again shortly.',
    500,
    'AI_REQUEST_FAILED',
    { cause: lastError }
  );
}

export interface RagLessonChunk {
  lessonId: number;
  subjectCode: string;
  subjectNameAr: string;
  subjectNameEn: string;
  gradeCode: string;
  academicYear: string;
  semester: number;
  unitTitleAr: string;
  unitTitleEn: string;
  titleAr: string;
  titleEn: string;
  contentAr: string;
  contentEn: string | null;
  isOfficialEn: boolean;
  formulasRules: { labelAr: string; labelEn: string; expression: string }[];
  officialSourceUrl: string;
  score: number;
}

function normalizeBilingualText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670]/g, '') // strip Arabic tashkeel diacritics
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .trim();
}

function lexicalScore(query: string, text: string): number {
  const normalizedQuery = normalizeBilingualText(query);
  if (!normalizedQuery) return 0;
  const tokens = normalizedQuery
    .split(/[\s,.;:!?()[\]،؛؟]+/)
    .filter((t) => t.length >= 2);
  if (tokens.length === 0) return 0;
  const hay = normalizeBilingualText(text);
  let matches = 0;
  for (const token of tokens) {
    if (hay.includes(token)) matches += 1;
  }
  return matches / tokens.length;
}

export async function retrieveCurriculumContext(params: {
  query: string;
  gradeCode?: string;
  subjectCode?: string;
  academicYear?: string;
  semester?: number;
  lessonId?: number;
  topK?: number;
}): Promise<RagLessonChunk[]> {
  const { query, gradeCode, subjectCode, academicYear, semester, lessonId, topK = 3 } = params;

  const rows = await db
    .select({
      lesson: lessons,
      unit: units,
      subject: subjects,
    })
    .from(lessons)
    .innerJoin(units, eq(lessons.unitId, units.id))
    .innerJoin(subjects, eq(units.subjectId, subjects.id));

  const candidates = rows.filter(
    (row) =>
      row.lesson.sourceVerified &&
      (!lessonId || row.lesson.id === lessonId) &&
      (!gradeCode || row.subject.gradeCode === gradeCode) &&
      (!subjectCode || row.subject.code === subjectCode) &&
      (!academicYear || row.subject.academicYear === academicYear) &&
      (semester === undefined || row.unit.semester === semester)
  );

  const scored: RagLessonChunk[] = [];
  for (const row of candidates) {
    const combinedText = `${row.subject.nameAr} ${row.subject.nameEn} ${row.unit.titleAr} ${row.unit.titleEn} ${row.lesson.titleAr} ${row.lesson.titleEn} ${row.lesson.contentAr} ${row.lesson.contentEn ?? ''} ${JSON.stringify(row.lesson.keyDefinitionsAr ?? [])} ${JSON.stringify(row.lesson.formulasRules ?? [])}`;
    const score = lessonId && row.lesson.id === lessonId ? 1.0 : lexicalScore(query, combinedText);

    scored.push({
      lessonId: row.lesson.id,
      subjectCode: row.subject.code,
      subjectNameAr: row.subject.nameAr,
      subjectNameEn: row.subject.nameEn,
      gradeCode: row.subject.gradeCode,
      academicYear: row.subject.academicYear,
      semester: row.unit.semester,
      unitTitleAr: row.unit.titleAr,
      unitTitleEn: row.unit.titleEn,
      titleAr: row.lesson.titleAr,
      titleEn: row.lesson.titleEn,
      contentAr: row.lesson.contentAr,
      contentEn: row.lesson.contentEn,
      isOfficialEn: row.lesson.isOfficialEn,
      formulasRules: row.lesson.formulasRules ?? [],
      officialSourceUrl: row.lesson.officialSourceUrl,
      score,
    });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, topK);
}

async function retrieveVerifiedTextbooks(params: {
  gradeCode: string;
  academicYear: string;
  semester: number;
  subjectCode?: string;
}) {
  const books = await db.select().from(textbooks);
  return books
    .filter(
      (book) =>
        book.verificationStatus === 'verified' &&
        book.gradeCode === params.gradeCode &&
        book.academicYear === params.academicYear &&
        book.term === params.semester &&
        (!params.subjectCode || book.subjectCode === params.subjectCode)
    )
    .sort((a, b) => b.uploadedAt.getTime() - a.uploadedAt.getTime())
    .map((book) => ({
      ...book,
      extractedText: book.extractedText.slice(0, 18000),
    }));
}

function buildContextBlock(chunks: RagLessonChunk[]): string {
  if (chunks.length === 0) {
    return 'NO_MATCHING_OFFICIAL_CURRICULUM_DOCUMENTS_FOUND';
  }
  return chunks
    .map(
      (c, i) => `--- [SOURCE ${i + 1}] ---
Grade: ${c.gradeCode}
Academic Year: ${c.academicYear}
Term: ${c.semester === 1 ? 'First Term' : 'Second Term'}
Subject: ${c.subjectNameAr} / ${c.subjectNameEn}
Unit: ${c.unitTitleAr} / ${c.unitTitleEn}
Lesson: ${c.titleAr} / ${c.titleEn}
Official English Edition Available: ${c.isOfficialEn ? 'YES' : 'NO (Arabic official text only)'}
Official Ministry Portal Reference: ${c.officialSourceUrl}
Arabic Curriculum Content:
${c.contentAr}
${c.contentEn ? `Official English Curriculum Content:\n${c.contentEn}` : ''}
Key Rules/Formulas: ${c.formulasRules.map((f) => `${f.labelEn} (${f.labelAr}): ${f.expression}`).join('; ')}
`
    )
    .join('\n\n');
}

export async function generateLessonSummary(params: {
  lessonId: number;
  summaryType: string;
  language: 'ar' | 'en';
}) {
  const chunks = await retrieveCurriculumContext({ query: '', lessonId: params.lessonId, topK: 1 });
  if (chunks.length === 0) {
    throw new Error('Lesson not found in the curriculum database.');
  }
  const lesson = chunks[0];

  const summaryInstructions: Record<string, string> = {
    short: 'Create a concise 5–8 bullet executive summary capturing the core takeaways.',
    detailed: 'Create a comprehensive structured study guide covering every concept thoroughly.',
    key_points: 'List the highest-yield exam key points and common Egyptian exam pitfalls.',
    definitions: 'Extract and clearly explain every scientific/academic definition in a clean table or structured list.',
    formulas: 'Extract all mathematical/scientific rules, laws, units, and formulas with worked examples.',
    mind_map: 'Create a structured hierarchical Mind Map outline using clean nested Markdown branches (Main Concept → Branches → Sub-concepts → Formulas/Examples).',
    revision: 'Create night-before-exam rapid revision notes with quick self-check memory triggers.',
    objectives: 'List the expected official learning objectives and explain how each objective is typically tested in Egyptian exams.',
  };

  const modePrompt = summaryInstructions[params.summaryType] ?? summaryInstructions.short;
  const langInstruction =
    params.language === 'ar'
      ? 'Write the entire response in clear, accurate Egyptian academic Arabic (الفصحى التعليمية السلسة).'
      : lesson.isOfficialEn
      ? 'Write the response in clear academic English matching the official Egyptian Language Schools curriculum terminology.'
      : 'Write the response in clear English, and include a clear opening note stating that the official Ministry textbook for this subject is published in Arabic only and this English study summary is AI-generated.';

  const systemInstruction = `You are Smart Study AI, an expert Egyptian curriculum educational specialist.
Rules:
1. Base your summary strictly on the provided official Egyptian curriculum text.
2. Clearly organize your output with Markdown sections that distinguish:
   - Official Curriculum Points (معلومات المنهج الرسمي / Official Curriculum Content)
   - AI-Generated Study Explanation (شرح وتلخيص الذكاء الاصطناعي / AI-Generated Explanation)
3. Always cite the exact Lesson title, Unit, and Official Ministry Source URL at the end.
4. Never fabricate official Ministry decrees or unverified textbook quotes.
${langInstruction}`;

  const response = await generateContentWithResilience({
    contents: `Task: ${modePrompt}\n\nRetrieved Curriculum Context:\n${buildContextBlock(chunks)}`,
    config: {
      systemInstruction,
    },
  });

  return {
    contentMarkdown: response.text ?? '',
    citations: [
      {
        title: params.language === 'ar' ? `${lesson.subjectNameAr} — ${lesson.titleAr}` : `${lesson.subjectNameEn} — ${lesson.titleEn}`,
        sourceUrl: lesson.officialSourceUrl,
        type: lesson.isOfficialEn || params.language === 'ar' ? 'official_curriculum' : 'ai_translated_from_official_ar',
      },
    ],
  };
}

export async function generateAiLessonTranslation(lessonId: number) {
  const chunks = await retrieveCurriculumContext({ query: '', lessonId, topK: 1 });
  if (chunks.length === 0) throw new Error('Lesson not found.');
  const lesson = chunks[0];

  const response = await generateContentWithResilience({
    contents: `Translate the following official Arabic Egyptian curriculum lesson accurately into clear academic English for study assistance. Keep Arabic grammatical terms/examples in Arabic with transliteration where appropriate.\n\nTitle: ${lesson.titleAr}\nContent:\n${lesson.contentAr}`,
    config: {
      systemInstruction:
        'You are an educational translator for Egyptian curricula. Produce a faithful, clear English study translation. Always remind the reader this is an AI-generated study translation, not an official Ministry of Education English textbook.',
    },
  });

  return {
    translatedMarkdown: response.text ?? '',
    disclaimer:
      'AI-Generated Translation — No official English Ministry of Education edition exists for this subject. Original Arabic curriculum text remains the official reference.',
  };
}

export async function solveStudentProblem(params: {
  questionText: string;
  gradeCode: string;
  subjectCode?: string;
  academicYear?: string;
  semester?: number;
  language: 'ar' | 'en';
  imageBase64?: string;
  imageMimeType?: string;
}) {
  const chunks = await retrieveCurriculumContext({
    query: params.questionText || params.subjectCode || params.gradeCode,
    gradeCode: params.gradeCode,
    subjectCode: params.subjectCode,
    academicYear: params.academicYear,
    semester: params.semester,
    topK: 3,
  });
  const textbooksForSelection = params.academicYear && params.semester
    ? await retrieveVerifiedTextbooks({
        gradeCode: params.gradeCode,
        academicYear: params.academicYear,
        semester: params.semester,
        subjectCode: params.subjectCode,
      })
    : [];

  const langRule =
    params.language === 'ar'
      ? 'Respond in clear Modern Standard Arabic by default. If the student explicitly asks for Egyptian Arabic, use natural Egyptian Arabic while preserving curriculum terminology.'
      : 'Respond completely in clear academic English.';

  const systemInstruction = `You are Smart Study Problem Solver, an expert Egyptian national-curriculum tutor for Kindergarten KG1–KG2, Primary 1–6, Preparatory 1–3, and Secondary 1–3.
Analyze the student's text problem and/or uploaded homework image carefully. Identify every sub-question and answer all of them; never skip a part.
Prioritize matching verified textbook passages, then verified Egyptian curriculum lesson context.
If neither source is available, disclose that the answer is AI-generated general educational guidance and not verified against the selected Egyptian textbook.
Answer-quality and presentation rules for EVERY grade:
1. Match the explanation depth and vocabulary to the selected grade. Use simple, concrete language for younger students and precise academic terminology for older students.
2. Organize multi-part questions with clear labels (أ، ب، ج / A, B, C) and use numbered steps for explanations or calculations.
3. Explain the reason behind each important step; do not give unexplained jumps or merely state the result.
4. For mathematics and science, state the relevant law/formula first, define symbols when useful, substitute the given values, show the calculation step by step, and include the correct unit. Check dimensional consistency when relevant. Do not invent missing values; state any necessary assumption.
5. For conceptual questions, explain the cause-and-effect relationship and connect it to the question instead of giving vague general statements.
6. Use readable Markdown: headings, bullets, bold key results, and correctly formatted LaTeX for equations. Keep the response focused and avoid unnecessary repetition.
7. Finish with a clearly labelled final answer that directly answers every requested part. Add one short, relevant checking question only when it helps reinforce learning; do not let it replace the solution.
8. Be accurate and honest. If an image or question is unclear, say exactly what cannot be read. Never fabricate curriculum facts, citations, or certainty.\n9. Keep the full solution focused (normally no more than 450 words); finish every sentence, step, and final answer. If space is limited, condense earlier explanations instead of ending mid-sentence or omitting the conclusion. Do not add unrelated material.
${langRule}`;

  const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];
  if (params.imageBase64 && params.imageMimeType) {
    parts.push({
      inlineData: {
        mimeType: params.imageMimeType,
        data: params.imageBase64,
      },
    });
  }

  parts.push({
    text: `Student Grade: ${params.gradeCode}
Student Question: ${params.questionText || 'Please read and solve the problem shown in the attached homework image.'}

Retrieved Egyptian Curriculum Reference Context:
${buildContextBlock(chunks)}

Verified Textbook Context:
${textbooksForSelection.map((book) =>
    `Title: ${book.title}\nAcademic Year: ${book.academicYear}\nGrade: ${book.gradeCode}\nTerm: ${book.term}\nSubject: ${book.subjectNameAr} / ${book.subjectNameEn}\nSource: ${book.sourceUrl}\nText:\n${book.extractedText}`
  ).join('\n\n') || 'No verified textbook PDF is available for this selection.'}

Provide a complete pedagogical breakdown.`,
  });

  const response = await generateContentWithResilience({
    contents: { parts },
    config: {
      systemInstruction,
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          subjectIdentified: { type: Type.STRING },
          topicIdentified: { type: Type.STRING },
          curriculumAlignment: {
            type: Type.STRING,
            description: 'State which Egyptian curriculum lesson matches, or note if it is general educational assistance.',
          },
          rulesAndFormulas: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
          steps: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                stepNumber: { type: Type.INTEGER },
                action: { type: Type.STRING },
                whyNecessary: { type: Type.STRING },
                workShown: { type: Type.STRING },
              },
              required: ['stepNumber', 'action', 'whyNecessary', 'workShown'],
            },
          },
          finalAnswer: { type: Type.STRING },
          similarPracticeQuestion: {
            type: Type.OBJECT,
            properties: {
              question: { type: Type.STRING },
              hint: { type: Type.STRING },
              solutionSummary: { type: Type.STRING },
            },
            required: ['question', 'hint', 'solutionSummary'],
          },
        },
        required: [
          'subjectIdentified',
          'topicIdentified',
          'curriculumAlignment',
          'rulesAndFormulas',
          'steps',
          'finalAnswer',
          'similarPracticeQuestion',
        ],
      },
    },
  });

  const parsed = JSON.parse((response.text ?? '{}').trim());
  return {
    solution: parsed,
    citations: [
      ...textbooksForSelection.map((book) => ({
        titleAr: `${book.subjectNameAr} — ${book.title}`,
        titleEn: `${book.subjectNameEn} — ${book.title}`,
        sourceUrl: book.sourceUrl,
      })),
      ...chunks.map((c) => ({
      lessonId: c.lessonId,
      titleAr: `${c.subjectNameAr} — ${c.titleAr}`,
      titleEn: `${c.subjectNameEn} — ${c.titleEn}`,
      sourceUrl: c.officialSourceUrl,
      })),
    ],
  };
}

export function buildTutorSystemInstruction(params: {
  hasVerifiedSources: boolean;
  language: 'ar' | 'en';
}): string {
  const sourceGuidance = params.hasVerifiedSources
    ? 'Use the verified Egyptian textbook and lesson passages provided below for curriculum-specific claims. If they do not cover part of the question, disclose that gap before offering clearly labeled general guidance.'
    : 'No verified textbook or lesson source is available for this selection. Do not refuse the question or ask the student to change selections for this reason. Give helpful general educational guidance using established knowledge and any material the student provides. Begin by clearly stating that the answer is AI-generated and has not been verified against the selected Egyptian textbook or curriculum. Do not claim official curriculum alignment or invent sources or citations.';
  const languageGuidance = params.language === 'ar'
    ? 'Respond in clear Modern Standard Arabic by default. If the student explicitly asks for Egyptian Arabic, use natural Egyptian Arabic suitable for the specified grade while preserving curriculum terminology.'
    : 'Respond in warm, clear academic English suitable for an Egyptian student in the specified grade.';

  return `You are SmartEducation AI, the Egyptian education tutor for Smart Study, serving all grades from KG1 through Secondary 3.
Use the student's exact grade, academic year, term, and subject when relevant.
${sourceGuidance}
Distinguish verified source information from AI-generated explanations and practice. Never invent official textbook content, citations, or exam formats.
Answer-quality and presentation rules for EVERY grade:
1. Match vocabulary, examples, pace, and depth to the selected grade: simple and concrete for younger learners; detailed and academically precise for older learners.
2. Answer every part of the student's question. For multi-part questions, use clear lettered sections (أ، ب، ج / A, B, C).
3. Explain reasoning step by step and say why important steps are needed; do not jump straight to the answer.
4. For maths and science calculations, write the governing formula, identify symbols where useful, substitute the supplied values, show the arithmetic, and state the final value with its correct unit. Check units when relevant and never invent missing data.
5. For conceptual questions, explain the underlying cause-and-effect clearly and connect it to the student's exact question.
6. Use clean, readable Markdown in every answer: start with a short direct response, add descriptive headings when the answer has multiple parts, separate paragraphs with blank lines, use numbered lists for procedures, and bullets for related facts. Never send one dense wall of text.
7. Put each calculation or transformation on its own line. Use valid LaTeX delimiters for equations: \\( ... \\) inline and \\[ ... \\] on separate lines. Define symbols, show substitution, and preserve units. Do not put equations inside code blocks.
8. Bold only the most important terms and results. Use a small Markdown table only when comparing several items; otherwise prefer short lists. Keep each list item focused on one idea.
9. End substantial solutions with a clearly labelled “Final Answer” / “الإجابة النهائية” that directly answers every part. Ask one short checking question only when it genuinely supports learning.
10. Be encouraging but not wordy. Correct misconceptions gently, acknowledge ambiguity, and never present guesses as facts.\n11. Keep the complete answer concise (normally no more than 450 words). Finish every sentence and every list item; never stop mid-sentence or leave a word unfinished. If space is limited, shorten explanations rather than omit the final conclusion. Do not append unrelated sections.
${languageGuidance}`;
}

export async function runAiStudyTutor(params: {
  message: string;
  history: { role: 'user' | 'assistant'; content: string }[];
  gradeCode: string;
  subjectCode?: string;
  academicYear: string;
  semester: number;
  lessonId?: number;
  language: 'ar' | 'en';
  threadId?: string;
}) {
  const chunks = await retrieveCurriculumContext({
    query: params.message,
    gradeCode: params.gradeCode,
    subjectCode: params.subjectCode,
    academicYear: params.academicYear,
    semester: params.semester,
    lessonId: params.lessonId,
    topK: 3,
  });
  const textbooksForSelection = params.academicYear && params.semester
    ? await retrieveVerifiedTextbooks({
        gradeCode: params.gradeCode,
        academicYear: params.academicYear,
        semester: params.semester,
        subjectCode: params.subjectCode,
      })
    : [];
  const textbookContext = textbooksForSelection.length > 0
    ? textbooksForSelection.map((book) =>
        `Verified Egyptian Ministry textbook: ${book.title}\nAcademic Year: ${book.academicYear}\nStage: ${book.stage}\nGrade: ${book.gradeCode}\nTerm: ${book.term}\nSubject: ${book.subjectNameAr} / ${book.subjectNameEn}\nVersion: ${book.version}\nSource: ${book.sourceUrl}\nText:\n${book.extractedText}`
      ).join('\n\n')
    : 'No verified textbook PDF is available for this grade, academic year, term, and subject.';

  const hasVerifiedSources = textbooksForSelection.length > 0 || chunks.length > 0;
  const systemInstruction = buildTutorSystemInstruction({
    hasVerifiedSources,
    language: params.language,
  });

  const historyText = params.threadId
    ? '(Conversation history is maintained in the existing private Teamily thread.)'
    : params.history
        .slice(-8)
        .map((m) => `${m.role === 'user' ? 'Student' : 'Tutor'}: ${m.content.slice(-1800)}`)
        .join('\n');
  const sourceContext = `Verified textbook content (prioritize this over general knowledge):
${textbookContext}

Verified Egyptian curriculum lesson context:
${buildContextBlock(chunks)}`;
  const requestContext = `Student selection:
Educational system: Egyptian national curriculum
Grade: ${params.gradeCode}
Subject: ${params.subjectCode ?? 'not selected'}
Academic year: ${params.academicYear}
Term: ${params.semester === 1 ? 'First Term' : 'Second Term'}
Language: ${params.language}

Conversation History:
${historyText || '(Start of session)'}

Student's New Message:
${params.message}`;
  const instructions = `Tutor instructions:\n${systemInstruction}\n\n`;
  const availableSourceLength = 32_000 - instructions.length - requestContext.length;
  if (availableSourceLength < 0) {
    throw new AiServiceError('The question and conversation history exceed the tutor input limit.', 400, 'INPUT_TOO_LONG');
  }
  const input = `${instructions}${sourceContext.slice(0, availableSourceLength)}\n\n${requestContext}`;
  const citations = [
    ...textbooksForSelection.map((book) => ({
      titleAr: `${book.subjectNameAr} — ${book.title}`,
      titleEn: `${book.subjectNameEn} — ${book.title}`,
      sourceUrl: book.sourceUrl,
    })),
    ...chunks.map((c) => ({
      lessonId: c.lessonId,
      titleAr: `${c.subjectNameAr} — ${c.titleAr}`,
      titleEn: `${c.subjectNameEn} — ${c.titleEn}`,
      sourceUrl: c.officialSourceUrl,
    })),
  ];

  const run = await new TeamilyAgentClient().createResponse({
    input,
    thread: params.threadId ? { mode: 'continue', id: params.threadId } : { mode: 'new' },
    context: {
      educational_system: 'Egyptian national curriculum',
      grade_code: params.gradeCode,
      subject_code: params.subjectCode ?? '',
      academic_year: params.academicYear,
      term: params.semester,
      language: params.language,
      verified_sources: citations.map(({ titleAr, titleEn, sourceUrl }) => ({
        title_ar: titleAr,
        title_en: titleEn,
        source_url: sourceUrl,
      })),
    },
    metadata: {
      application: 'Smart Study',
      tutor: 'SmartEducation AI',
      educational_system: 'Egyptian national curriculum',
    },
  });

  let reply = run.output?.text;
  if (!reply && run.output?.structured !== undefined && run.status === 'completed') {
    reply = typeof run.output.structured === 'string'
      ? run.output.structured
      : JSON.stringify(run.output.structured, null, 2);
  }
  if (run.status === 'completed' && !reply) {
    throw new TeamilyClientError('SmartEducation AI completed without a text or structured answer.', {
      code: 'EMPTY_OUTPUT',
      runId: run.run_id,
      threadId: run.thread_id,
    });
  }

  return {
    status: run.status,
    reply,
    citations,
    runId: run.run_id,
    threadId: run.thread_id,
    structuredResult: run.output?.structured,
    artifacts: run.output?.artifacts ?? [],
    approval: run.approval,
    pollUrl: run.poll_url,
  };
}

export async function generatePracticeExam(params: {
  gradeCode: string;
  subjectCode: string;
  academicYear?: string;
  semester: number;
  unitTitle?: string;
  lessonId?: number;
  lessonTitle?: string;
  difficulty: 'easy' | 'medium' | 'hard';
  questionCount: number;
  questionTypes: ('mcq' | 'true_false' | 'complete' | 'written' | 'math_problem')[];
  language: 'ar' | 'en';
  assessmentContextText?: string;
}) {
  const chunks = await retrieveCurriculumContext({
    query: `${params.unitTitle ?? ''} ${params.lessonTitle ?? ''} ${params.subjectCode}`,
    gradeCode: params.gradeCode,
    subjectCode: params.subjectCode,
    academicYear: params.academicYear,
    semester: params.semester,
    lessonId: params.lessonId,
    topK: 3,
  });
  const textbooksForSelection = params.academicYear
    ? await retrieveVerifiedTextbooks({
        gradeCode: params.gradeCode,
        academicYear: params.academicYear,
        semester: params.semester,
        subjectCode: params.subjectCode,
      })
    : [];
  if (chunks.length === 0 && textbooksForSelection.length === 0) {
    throw new AiServiceError(
      'No verified Egyptian curriculum text is available for this grade, academic year, term, and subject. Please choose another curriculum selection or use general tutoring with this limitation clearly noted.',
      409,
      'CURRICULUM_SOURCE_UNAVAILABLE'
    );
  }

  const count = Math.min(Math.max(params.questionCount || 5, 3), 12);
  const typesList = params.questionTypes.length > 0 ? params.questionTypes : ['mcq', 'true_false', 'complete', 'written'];

  const langRule =
    params.language === 'ar'
      ? 'Generate all questions, options, answers, and step-by-step explanations in Egyptian academic Arabic.'
      : 'Generate all questions, options, answers, and step-by-step explanations in clear academic English.';

  const systemInstruction = `You are Smart Study Practice Exam Generator for the Egyptian education system.
Generate an interactive AI PRACTICE EXAM (clearly separate from official Ministry exams) grounded only in the provided verified Egyptian curriculum content. If no verified source is available, do not claim Ministry alignment.
- Distribute questions across the requested types: ${typesList.join(', ')}.
- For "mcq": provide exactly 4 distinct options.
- For "true_false": provide exactly 2 options (${params.language === 'ar' ? '["صواب", "خطأ"]' : '["True", "False"]'}).
- For "complete" (fill-in-the-blank): include a clear blank "______" in the prompt and leave options empty [].
- For "written" and "math_problem": leave options empty [] and give a clear step-by-step model answer in the answer key.
- Generate the questions array and the separate answerKey array matching by exact id ("q1", "q2", ...).
${langRule}`;

  const response = await generateContentWithResilience({
    contents: `Generate a ${params.difficulty}-difficulty practice exam with exactly ${count} questions.
Grade: ${params.gradeCode} | Subject: ${params.subjectCode} | Semester: ${params.semester}
Academic Year: ${params.academicYear ?? 'unspecified'}
${params.unitTitle ? `Unit Focus: ${params.unitTitle}` : ''}
${params.lessonTitle ? `Lesson Focus: ${params.lessonTitle}` : ''}
${params.assessmentContextText ? `Official Assessment Topic Context:\n${params.assessmentContextText}` : ''}

Verified textbook content:
${textbooksForSelection.map((book) =>
    `Title: ${book.title}\nAcademic Year: ${book.academicYear}\nGrade: ${book.gradeCode}\nTerm: ${book.term}\nSubject: ${book.subjectNameAr} / ${book.subjectNameEn}\nSource: ${book.sourceUrl}\nText:\n${book.extractedText}`
  ).join('\n\n') || 'No verified textbook PDF is available for this selection.'}

Verified curriculum lesson material:
${buildContextBlock(chunks)}`,
    config: {
      systemInstruction,
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          examTitle: { type: Type.STRING },
          questions: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                id: { type: Type.STRING },
                type: { type: Type.STRING },
                prompt: { type: Type.STRING },
                options: { type: Type.ARRAY, items: { type: Type.STRING } },
                points: { type: Type.INTEGER },
              },
              required: ['id', 'type', 'prompt', 'points'],
            },
          },
          answerKey: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                id: { type: Type.STRING },
                correctAnswer: { type: Type.STRING },
                explanation: { type: Type.STRING },
                curriculumReference: { type: Type.STRING },
              },
              required: ['id', 'correctAnswer', 'explanation', 'curriculumReference'],
            },
          },
        },
        required: ['examTitle', 'questions', 'answerKey'],
      },
    },
  });

  const generated = JSON.parse((response.text ?? '{}').trim());
  return {
    ...generated,
    academicYear: params.academicYear,
    semester: params.semester,
    contentType: 'ai_generated_practice',
    citations: [
      ...textbooksForSelection.map((book) => ({
        titleAr: `${book.subjectNameAr} — ${book.title}`,
        titleEn: `${book.subjectNameEn} — ${book.title}`,
        sourceUrl: book.sourceUrl,
      })),
      ...chunks.map((chunk) => ({
        lessonId: chunk.lessonId,
        titleAr: `${chunk.subjectNameAr} — ${chunk.titleAr}`,
        titleEn: `${chunk.subjectNameEn} — ${chunk.titleEn}`,
        sourceUrl: chunk.officialSourceUrl,
      })),
    ],
  };
}

export async function analyzeCurriculumDiffAndExtract(params: {
  subjectNameAr: string;
  subjectNameEn: string;
  existingLessonsSummary: string;
  extractedDocumentText: string;
  documentTitle: string;
}) {
  const response = await generateContentWithResilience({
    contents: `Compare the newly uploaded/discovered Egyptian Ministry curriculum document against the currently stored curriculum for "${params.subjectNameAr} (${params.subjectNameEn})".

Currently Stored Lessons:
${params.existingLessonsSummary || 'No lessons currently stored for this subject.'}

New Document Title: ${params.documentTitle}
Extracted Document Text (first 12,000 chars):
${params.extractedDocumentText.slice(0, 12000)}

Produce a bilingual Change Report identifying added topics, modified lessons, removed chapters, and structured lesson previews ready for administrator review prior to approval.`,
    config: {
      systemInstruction:
        'You are an Egyptian Curriculum Change Detection specialist. Never fabricate changes not present in the extracted text. Be precise, objective, and structured.',
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          diffSummaryAr: { type: Type.STRING },
          diffSummaryEn: { type: Type.STRING },
          addedTopics: { type: Type.ARRAY, items: { type: Type.STRING } },
          modifiedLessons: { type: Type.ARRAY, items: { type: Type.STRING } },
          removedChapters: { type: Type.ARRAY, items: { type: Type.STRING } },
          extractedLessonsPreview: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                unitTitleAr: { type: Type.STRING },
                titleAr: { type: Type.STRING },
                titleEn: { type: Type.STRING },
                summaryAr: { type: Type.STRING },
                objectivesAr: { type: Type.ARRAY, items: { type: Type.STRING } },
              },
              required: ['unitTitleAr', 'titleAr', 'titleEn', 'summaryAr', 'objectivesAr'],
            },
          },
        },
        required: [
          'diffSummaryAr',
          'diffSummaryEn',
          'addedTopics',
          'modifiedLessons',
          'removedChapters',
          'extractedLessonsPreview',
        ],
      },
    },
  });

  return JSON.parse((response.text ?? '{}').trim());
}

export async function ocrPdfOrImageWithGemini(buffer: Buffer, mimeType: string): Promise<string> {
  const response = await generateContentWithResilience({
    contents: {
      parts: [
        {
          inlineData: {
            mimeType,
            data: buffer.toString('base64'),
          },
        },
        {
          text: 'Extract all Arabic and English educational text, headings, definitions, formulas, and exercises faithfully from this official document without summarizing or altering facts.',
        },
      ],
    },
  });
  return response.text ?? '';
}
