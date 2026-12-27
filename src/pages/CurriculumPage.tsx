import React, { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  CheckCircle2,
  Circle,
  ExternalLink,
  History,
  RefreshCw,
  Search,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { cachedFetch } from '../lib/requestCache';
import { Skeleton } from '../components/Skeleton';

const PREP_IMG = '/src/assets/images/stage_preparatory_card_1794931541669.jpg';
const SEC_IMG = '/src/assets/images/stage_secondary_card_1794931541731.jpg';

function openMinistryPdf(event: React.MouseEvent<HTMLAnchorElement>, url: string) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  const opened = window.open(url, '_blank');
  if (opened) {
    opened.opener = null;
  } else {
    // If the browser blocks a new tab, still open the PDF instead of doing nothing.
    window.location.assign(url);
  }
}

interface SubjectSummary {
  id: number;
  code: string;
  gradeCode: string;
  nameAr: string;
  nameEn: string;
  track: string;
  languageTrack: string;
  academicYear: string;
  descriptionAr: string;
  descriptionEn: string;
  officialBookUrlAr: string;
  officialBookUrlEn: string | null;
  unitsCount: number;
  lessonsCount: number;
  textbooksCount: number;
  semesters: number[];
}

interface SubjectDetailData {
  subject: SubjectSummary;
  units: {
    id: number;
    semester: number;
    orderIndex: number;
    titleAr: string;
    titleEn: string;
    descriptionAr: string;
    descriptionEn: string;
    lessons: {
      id: number;
      chapterAr: string;
      chapterEn: string;
      titleAr: string;
      titleEn: string;
      isOfficialEn: boolean;
      sourceVerified: boolean;
      publishedDate: string;
      versionNumber: number;
      completed: boolean;
    }[];
  }[];
  assessments: {
    id: number;
    titleAr: string;
    titleEn: string;
    assessmentType: string;
    periodLabelAr: string;
    periodLabelEn: string;
    publicationDate: string;
  }[];
  versions: {
    id: number;
    versionLabel: string;
    documentTitle: string;
    status: string;
    publishedAt: string | null;
    createdAt: string;
  }[];
  textbooks: {
    id: number;
    title: string;
    academicYear: string;
    gradeCode: string;
    term: number;
    subjectNameAr: string;
    subjectNameEn: string;
    sourceUrl: string;
    uploadedAt: string;
    version: string;
    verificationStatus: string;
    downloadUrl: string;
  }[];
}


interface MinistryTextbookLink {
  gradeCode: string;
  gradeNameAr: string;
  termNameAr: string;
  subjectNameAr: string;
  resourceTitleAr: string;
  format: string;
  sourceUrl: string;
  sourceStatus: string;
}

export const CurriculumPage: React.FC = () => {
  const { subjectCode } = useParams();
  const {
    lang,
    t,
    grades,
    selectedGrade,
    setSelectedGrade,
    selectedYear,
    selectedTerm,
    setSelectedTerm,
    authFetch,
    syncCurriculumLocally,
    syncingLocal,
    localSyncTime,
  } = useApp();

  const [subjectsList, setSubjectsList] = useState<SubjectSummary[]>([]);
  const [ministryBooks, setMinistryBooks] = useState<MinistryTextbookLink[]>([]);
  const [detail, setDetail] = useState<SubjectDetailData | null>(null);
  const [loading, setLoading] = useState(true);
  const [prepImgErr, setPrepImgErr] = useState(false);
  const [secImgErr, setSecImgErr] = useState(false);
  const [subjectSearch, setSubjectSearch] = useState('');

  const DirArrow = lang === 'ar' ? ArrowLeft : ArrowRight;
  const BackArrow = lang === 'ar' ? ArrowRight : ArrowLeft;

  useEffect(() => {
    let active = true;
    setLoading(true);
    if (subjectCode) {
      authFetch(
        `/api/curriculum/subjects/${encodeURIComponent(subjectCode)}?year=${encodeURIComponent(selectedYear)}&term=${selectedTerm}`
      )
        .then((r) => r.json())
        .then((d) => {
          if (active) setDetail(d.subject ? d : null);
        })
        .catch((err) => console.error('Subject detail error:', err))
        .finally(() => active && setLoading(false));
    } else {
      const qs = new URLSearchParams();
      if (selectedGrade) qs.set('grade', selectedGrade);
      qs.set('year', selectedYear);
      qs.set('term', String(selectedTerm));
      cachedFetch(`/api/curriculum/subjects?${qs.toString()}`)
        .then((r) => r.json())
        .then((d) => {
          if (active) setSubjectsList(d.subjects ?? []);
        })
        .catch((err) => console.error('Subjects list error:', err))
        .finally(() => active && setLoading(false));
    }
    return () => {
      active = false;
    };
  }, [subjectCode, selectedGrade, selectedYear, selectedTerm, authFetch]);



  useEffect(() => {
    let active = true;
    cachedFetch(
      `/api/curriculum/textbooks?grade=${encodeURIComponent(selectedGrade)}&year=${encodeURIComponent(selectedYear)}&term=${selectedTerm}`
    )
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Failed to load Ministry textbook links.');
        return data;
      })
      .then((data) => {
        if (!active) return;
        const items = (data.items ?? []) as MinistryTextbookLink[];
        setMinistryBooks(items.filter((item) =>
          item.sourceStatus === 'listed_by_ministry' &&
          item.format.toLowerCase() === 'pdf' &&
          item.sourceUrl.includes('/StudentBook/')
        ));
      })
      .catch((error) => {
        console.error('Official Ministry textbook links failed to load:', error);
        if (active) setMinistryBooks([]);
      });
    return () => { active = false; };
  }, [selectedGrade, selectedYear, selectedTerm]);

  const normalizeSubject = (value: string) => value.toLocaleLowerCase().replace(/[ً-ْ]/g, '').replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(/[()–—&]/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const matchesMinistrySubject = (book: MinistryTextbookLink, subject: SubjectSummary) => {
    const bookName = normalizeSubject(book.subjectNameAr);
    const subjectNames = [normalizeSubject(subject.nameAr), normalizeSubject(subject.nameEn)];
    if (subjectNames.includes(bookName)) return true;
    if (bookName.includes('الانجليزي') && subjectNames.some((name) => name.includes('english'))) return true;
    if (bookName.includes('الرياضيات') && subjectNames.some((name) => name.includes('mathematics') || name.includes('math'))) return true;
    if (bookName.includes('الفيزياء') && subjectNames.some((name) => name.includes('physics'))) return true;
    if (bookName.includes('الكيمياء') && subjectNames.some((name) => name.includes('chemistry'))) return true;
    if (bookName.includes('الاحياء') && subjectNames.some((name) => name.includes('biology'))) return true;
    if (bookName.includes('اللغة العربية') && subjectNames.some((name) => name.includes('arabic'))) return true;
    if (bookName.includes('التاريخ') && subjectNames.some((name) => name.includes('history'))) return true;
    if (bookName.includes('الدراسات الاجتماعية') && subjectNames.some((name) => name.includes('social studies') || name.includes('social'))) return true;
    if ((bookName.includes('تكنولوجيا المعلومات') || bookName.includes('الحاسب')) && subjectNames.some((name) => name.includes('ict') || name.includes('information technology') || name.includes('computer'))) return true;
    if (bookName.includes('الدين') && subjectNames.some((name) => name.includes('religion') || name.includes('islamic') || name.includes('christian'))) return true;
    if (bookName.includes('المكتبات') && subjectNames.some((name) => name.includes('library') || name.includes('research skills'))) return true;
    if (bookName.includes('الفرنسية') && subjectNames.some((name) => name.includes('french'))) return true;
    if (bookName.includes('الايطالية') && subjectNames.some((name) => name.includes('italian'))) return true;
    return false;
  };

  const searchTerm = normalizeSubject(subjectSearch);
  const filteredMinistryBooks = ministryBooks.filter((book) =>
    !searchTerm || normalizeSubject(`${book.subjectNameAr} ${book.resourceTitleAr} ${book.gradeNameAr}`).includes(searchTerm)
  );
  const filteredSubjects = subjectsList.filter((subject) => {
    if (!searchTerm) return true;
    const subjectText = normalizeSubject(`${subject.nameAr} ${subject.nameEn}`);
    const matchingBookText = ministryBooks
      .filter((book) => book.gradeCode === subject.gradeCode && matchesMinistrySubject(book, subject))
      .map((book) => `${book.subjectNameAr} ${book.resourceTitleAr}`)
      .join(' ');
    return normalizeSubject(`${subjectText} ${matchingBookText}`).includes(searchTerm);
  });

  // Subject Detail View
  if (subjectCode) {
    if (loading) {
      return (
        <div className="space-y-4">
          <Skeleton className="h-32 rounded-xl" />
          <Skeleton className="h-64 rounded-xl" />
        </div>
      );
    }

    if (!detail) {
      return (
        <div className="bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl p-8 text-center">
          <p className="text-sm text-slate-600 dark:text-slate-400 mb-4">
            {t('المادة المطلوبة غير موجودة.', 'Requested subject was not found.')}
          </p>
          <Link to="/curriculum" className="text-xs font-semibold text-[#0E5A6D] dark:text-[#4DD0E1] hover:underline">
            {t('العودة إلى المناهج', 'Back to Curricula')}
          </Link>
        </div>
      );
    }

    const { subject, units, versions, textbooks } = detail;
    const subjectMinistryBooks = ministryBooks.filter((book) =>
      book.gradeCode === subject.gradeCode && matchesMinistrySubject(book, subject)
    );
    const hasVerifiedBookLink = textbooks.length > 0 || subjectMinistryBooks.length > 0;

    return (
      <div className="space-y-6">
        <Link
          to="/curriculum"
          className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white"
        >
          <BackArrow className="w-3.5 h-3.5" />
          <span>{t('العودة إلى جميع المواد', 'Back to All Subjects')}</span>
        </Link>

        {/* Subject Header */}
        <section className="bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl p-6 sm:p-7 flex flex-col lg:flex-row lg:items-center justify-between gap-6">
          <div className="space-y-2 max-w-3xl">
            <div className="text-xs text-slate-500 dark:text-slate-400">
              {grades.find((grade) => grade.code === subject.gradeCode)?.nameAr ?? subject.gradeCode}
              {' · '}
              <span className="font-mono tabular-nums">{selectedYear}</span>
              {' · '}
              {selectedTerm === 1 ? t('الترم الأول', 'First Term') : t('الترم الثاني', 'Second Term')}
              {' · '}
              {t('مادة من المنهج المصري', 'Egyptian national curriculum subject')}
            </div>
            <h1 className="text-2xl font-bold text-slate-900 dark:text-white">
              {lang === 'ar' ? subject.nameAr : subject.nameEn}
            </h1>
            <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
              {lang === 'ar' ? subject.descriptionAr : subject.descriptionEn}
            </p>
            {!hasVerifiedBookLink && (
              <p className="text-xs text-amber-800 dark:text-amber-300">
                {t(
                  'لا يتوفر كتاب PDF متحقق منه لهذا الصف والعام الدراسي والترم والمادة.',
                  'No Ministry-listed textbook PDF is available for this grade, academic year, term, and subject.'
                )}
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            {textbooks.map((book) => (
              <a
                key={book.id}
                href={book.downloadUrl}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#0E5A6D] hover:bg-[#0B4A5A] dark:bg-[#1A7D94] text-white text-xs font-semibold whitespace-nowrap"
              >
                <BookOpen className="w-3.5 h-3.5" />
                <span>{t('تحميل الكتاب المعتمد', 'Download Ministry-listed textbook')} · {book.version}</span>
              </a>
            ))}
            {subjectMinistryBooks.map((book) => (
              <a
                key={book.sourceUrl}
                href={book.sourceUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(event) => openMinistryPdf(event, book.sourceUrl)}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#0E5A6D] hover:bg-[#0B4A5A] dark:bg-[#1A7D94] text-white text-xs font-semibold whitespace-nowrap"
              >
                <BookOpen className="w-3.5 h-3.5" />
                <span>{t('فتح كتاب الوزارة المتحقق', 'Open Ministry-listed PDF')}</span>
                <ExternalLink className="w-3.5 h-3.5" />
              </a>
            ))}
            <Link
              to={`/ai-studio?tab=exam&grade=${subject.gradeCode}&subject=${subject.code}`}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-800 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap"
            >
              <span>{t('إنشاء اختبار تدريبي', 'Generate Practice Exam')}</span>
            </Link>
          </div>
        </section>

        {/* Single-term curriculum filter */}
        <div className="flex items-center justify-between flex-wrap gap-3">
          <div className="inline-flex items-center gap-1 p-1 bg-slate-200/70 dark:bg-slate-800/80 rounded-lg">
            {([1, 2] as const).map((sem) => (
              <button
                key={String(sem)}
                onClick={() => setSelectedTerm(sem)}
                className={`px-3.5 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                  selectedTerm === sem
                    ? 'bg-white dark:bg-[#111827] text-slate-900 dark:text-white shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                {sem === 1
                  ? t('الترم الأول', 'First Term')
                  : t('الترم الثاني', 'Second Term')}
              </button>
            ))}
          </div>

          <div className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
            {units.length} {t('وحدة دراسية', 'units')}
          </div>
        </div>

        {/* Units & Lessons Accordion/List */}
        <div className="space-y-5">
          {units.length === 0 ? (
            <div className="bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl p-8 text-center text-sm text-slate-500">
              {t('لا توجد وحدات متحقق منها لهذا الترم بعد.', 'No verified units are available for this term.')}
            </div>
          ) : (
            units.map((unit) => (
              <section
                key={unit.id}
                className="bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden"
              >
                <div className="px-6 py-4 bg-slate-50 dark:bg-slate-900/60 border-b border-slate-200 dark:border-slate-800">
                  <div className="text-xs text-slate-500 dark:text-slate-400 mb-0.5">
                    {unit.semester === 1 ? t('الترم الأول', 'First Term') : t('الترم الثاني', 'Second Term')}
                    {' · '}
                    <span className="tabular-nums">
                      {unit.lessons.length} {t('دروس', 'lessons')}
                    </span>
                  </div>
                  <h2 className="text-base font-bold text-slate-900 dark:text-white">
                    {lang === 'ar' ? unit.titleAr : unit.titleEn}
                  </h2>
                  <p className="text-xs text-slate-600 dark:text-slate-400 mt-1">
                    {lang === 'ar' ? unit.descriptionAr : unit.descriptionEn}
                  </p>
                </div>

                <div className="divide-y divide-slate-100 dark:divide-slate-800">
                  {unit.lessons.map((lesson) => (
                    <Link
                      key={lesson.id}
                      to={`/lesson/${lesson.id}`}
                      className="px-6 py-4 flex items-center justify-between gap-4 hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                    >
                      <div className="flex items-start gap-3 min-w-0">
                        {lesson.completed ? (
                          <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5" />
                        ) : (
                          <Circle className="w-5 h-5 text-slate-300 dark:text-slate-600 shrink-0 mt-0.5" />
                        )}
                        <div className="min-w-0">
                          <div className="text-xs text-slate-500 dark:text-slate-400">
                            {lang === 'ar' ? lesson.chapterAr : lesson.chapterEn}
                            {' · '}
                            {lesson.sourceVerified
                              ? t('مصدر المنهج مُتحقق منه', 'Verified curriculum source')
                              : t('محتوى غير مُتحقق منه من الوزارة', 'Not verified against an MOE source')}
                            {' · '}
                            <span className="font-mono tabular-nums">v{lesson.versionNumber}</span>
                          </div>
                          <div className="text-sm font-semibold text-slate-900 dark:text-white mt-0.5">
                            {lang === 'ar' ? lesson.titleAr : lesson.titleEn}
                          </div>
                        </div>
                      </div>
                      <span className="text-xs font-semibold text-[#0E5A6D] dark:text-[#4DD0E1] flex items-center gap-1 whitespace-nowrap shrink-0">
                        <span>{t('دراسة الدرس', 'Study Lesson')}</span>
                        <DirArrow className="w-3.5 h-3.5" />
                      </span>
                    </Link>
                  ))}
                </div>
              </section>
            ))
          )}
        </div>

        {/* Version History Log if present */}
        {versions.length > 0 && (
          <section className="bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-3">
            <div className="flex items-center gap-2 text-sm font-bold text-slate-900 dark:text-white">
              <History className="w-4 h-4 text-[#0E5A6D] dark:text-[#4DD0E1]" />
              <h3>{t('سجل إصدارات وتحديثات المنهج', 'Curriculum Version History')}</h3>
            </div>
            <div className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
              {versions.map((v) => (
                <div key={v.id} className="py-2.5 flex items-center justify-between gap-4">
                  <div>
                    <span className="font-semibold text-slate-900 dark:text-white">{v.versionLabel}</span>
                    {' · '}
                    <span className="text-slate-600 dark:text-slate-400">{v.documentTitle}</span>
                  </div>
                  <div className="font-mono text-slate-500">
                    {v.status} · {new Date(v.createdAt).toLocaleDateString()}
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
    );
  }

  // Grade availability comes from the configurable Egyptian grade catalog.

  return (
    <div className="space-y-8">
      {/* Stage Visual Cards: Preparatory vs Secondary */}
      <section className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-5">
        <div className="bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden flex flex-col">
          <div className="h-44 relative bg-slate-100 dark:bg-slate-900">
            {!prepImgErr && (
              <img
                src={PREP_IMG}
                alt={t('المرحلة الإعدادية', 'Preparatory Stage')}
                referrerPolicy="no-referrer"
                onError={() => setPrepImgErr(true)}
                className="w-full h-full object-cover"
              />
            )}
            <div className="absolute inset-0 bg-gradient-to-t from-slate-950/75 via-slate-950/20 to-transparent flex items-end p-5">
              <div>
                <div className="text-xs text-slate-200">
                  {t('الصف الأول · الثاني · الثالث الإعدادي', 'Preparatory 1 · Preparatory 2 · Preparatory 3')}
                </div>
                <h2 className="text-xl font-bold text-white mt-0.5">
                  {t('المرحلة الإعدادية', 'Preparatory Stage (الإعدادية)')}
                </h2>
              </div>
            </div>
          </div>
          <div className="p-4 flex flex-wrap gap-2">
            {grades
              .filter((g) => g.stage === 'preparatory')
              .map((g) => (
                <button
                  key={g.code}
                  onClick={() => {
                    setSelectedGrade(g.code);
                                      }}
                  className={`px-3.5 py-2 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap ${
                    selectedGrade === g.code
                      ? 'bg-[#0E5A6D] text-white dark:bg-[#1A7D94]'
                      : 'border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
                  }`}
                >
                  {lang === 'ar' ? g.nameAr : g.nameEn}
                </button>
              ))}
          </div>
        </div>

        <div className="bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden flex flex-col">
          <div className="h-44 relative bg-slate-100 dark:bg-slate-900">
            {!secImgErr && (
              <img
                src={SEC_IMG}
                alt={t('المرحلة الثانوية', 'Secondary Stage')}
                referrerPolicy="no-referrer"
                onError={() => setSecImgErr(true)}
                className="w-full h-full object-cover"
              />
            )}
            <div className="absolute inset-0 bg-gradient-to-t from-slate-950/75 via-slate-950/20 to-transparent flex items-end p-5">
              <div>
                <div className="text-xs text-slate-200">
                  {t('الأول · الثاني · الثالث الثانوي (علمي وأدبي)', 'Secondary 1 · Secondary 2 · Secondary 3')}
                </div>
                <h2 className="text-xl font-bold text-white mt-0.5">
                  {t('المرحلة الثانوية العامة', 'Secondary Stage (الثانوية العامة)')}
                </h2>
              </div>
            </div>
          </div>
          <div className="p-4 flex flex-wrap gap-2">
            {grades
              .filter((g) => g.stage === 'secondary')
              .map((g) => (
                <button
                  key={g.code}
                  onClick={() => {
                    setSelectedGrade(g.code);
                  }}
                  className={`px-3.5 py-2 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap ${
                    selectedGrade === g.code
                      ? 'bg-[#0E5A6D] text-white dark:bg-[#1A7D94]'
                      : 'border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
                  }`}
                >
                  {lang === 'ar' ? g.nameAr : g.nameEn}
                </button>
              ))}
          </div>
        </div>
      </section>

      {/* Filter Bar & Local Sync Info */}
      <section className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-4">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-lg font-bold text-slate-900 dark:text-white">
            {(() => {
              const g = grades.find((x) => x.code === selectedGrade);
              return g ? (lang === 'ar' ? g.nameAr : g.nameEn) : t('المواد الدراسية', 'Subjects');
            })()}
          </h1>

        </div>

        <button
          onClick={syncCurriculumLocally}
          disabled={syncingLocal}
          className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-white dark:hover:bg-slate-800 whitespace-nowrap"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${syncingLocal ? 'animate-spin' : ''}`} />
          <span>
            {localSyncTime
              ? t('تحديث النسخة المحلية', 'Refresh Local Cache')
              : t('حفظ المناهج محلياً', 'Cache Curricula Locally')}
          </span>
        </button>
      </section>


      {/* Fast local subject search */}
      <section className="relative">
        <Search className="w-4 h-4 text-slate-400 absolute top-1/2 -translate-y-1/2 start-3.5" />
        <input
          type="search"
          value={subjectSearch}
          onChange={(event) => setSubjectSearch(event.target.value)}
          placeholder={t('ابحث عن مادة أو كتاب...', 'Search subjects or textbooks...')}
          aria-label={t('البحث في المواد والكتب', 'Search subjects and textbooks')}
          className="w-full ps-10 pe-4 py-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#111827] text-sm focus:outline-none focus:ring-2 focus:ring-[#0E5A6D]"
        />
      </section>

      <section className="space-y-3" aria-labelledby="official-books-heading">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 id="official-books-heading" className="text-lg font-bold text-slate-900 dark:text-white">
              {t('كتب الوزارة الرسمية حسب المادة', 'Official Ministry Textbooks by Subject')}
            </h2>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              {t('كل سطر يفتح ملف كتاب مادة واحدة مستضافاً على خوادم الوزارة. لا تظهر هنا إلا الروابط التي تحققنا منها؛ وتبقى المواد الأخرى منفصلة أدناه دون الادعاء بأن كتبها رُفعت.', 'Each row opens one subject textbook hosted by the Ministry. Only individually verified links appear here; other subjects remain listed below without being falsely marked as uploaded.')}
            </p>
          </div>
          <span className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            {ministryBooks.length} {t('كتاباً متحققاً من رابطه', 'Ministry-listed PDFs')}
          </span>
        </div>
        {ministryBooks.length === 0 ? (
          <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111827] px-4 py-3 text-sm text-slate-500 dark:text-slate-400">
            {t('لا توجد ملفات كتب مباشرة متحققة لهذا الصف والترم في الفهرس حتى الآن. المواد أدناه تظل منفصلة، ويمكن فتح مصادر الوزارة من المكتبة الرسمية.', 'No direct textbook PDFs have been verified for this grade and term in the local catalog yet. Subjects remain listed separately below; use the official Ministry library for other available books.')}
            {' '}
            <a href="https://studentbooks.moe.gov.eg/Books/" target="_blank" rel="noopener noreferrer" className="font-semibold text-[#0E5A6D] dark:text-[#4DD0E1] hover:underline">
              {t('المكتبة الرسمية', 'Official library')}
            </a>
          </div>
        ) : (
          <div className="space-y-2">
            {filteredMinistryBooks.length === 0 ? (
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111827] px-4 py-3 text-sm text-slate-500 dark:text-slate-400">
                {t('لا توجد كتب مطابقة لبحثك.', 'No matching textbooks found.')}
              </div>
            ) : filteredMinistryBooks.map((book, index) => (
              <div key={book.sourceUrl} className="flex items-center justify-between gap-4 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111827] px-4 py-3">
                <div className="min-w-0">
                  <div className="text-sm font-semibold text-slate-900 dark:text-white">
                    {index + 1}. {book.subjectNameAr}
                  </div>
                  <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                    {book.gradeNameAr} · {book.termNameAr} · {book.resourceTitleAr}
                  </div>
                </div>
                <a href={book.sourceUrl} target="_blank" rel="noopener noreferrer" onClick={(event) => openMinistryPdf(event, book.sourceUrl)} className="inline-flex shrink-0 items-center gap-2 text-xs font-semibold text-[#0E5A6D] dark:text-[#4DD0E1] hover:underline">
                  {t('فتح كتاب الوزارة', 'Open Ministry textbook')}
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Subjects Grid */}
      {loading ? (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {[1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-44 rounded-xl" />
          ))}
        </div>
      ) : subjectsList.length === 0 ? (
        <div className="bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl p-8 text-center text-sm text-slate-500">
          {t(
            'لا توجد وحدات أو دروس مستوردة محلياً لهذا الصف حتى الآن. تظهر أعلاه روابط كتب الوزارة التي تحققنا منها فقط؛ ولا نعرض المواد غير المتحقق من كتبها كأنها مرفوعة.',
            'No in-app units or lessons have been imported for this grade yet. Only individually Ministry-listed Ministry textbook links appear above; unMinistry-listed books are not presented as uploaded.'
          )}
        </div>
      ) : filteredSubjects.length === 0 ? (
        <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111827] p-6 text-sm text-slate-500">{t('لا توجد مواد مطابقة لبحثك.', 'No matching subjects found.')}</div>
      ) : (
        <div className="space-y-2">
          {filteredSubjects.map((sub, index) => (
            <Link
              key={sub.code}
              to={`/curriculum/${sub.code}`}
              className="group flex items-center justify-between gap-4 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111827] px-4 py-3 hover:border-[#0E5A6D] dark:hover:border-[#22A6B3] transition-colors"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-xs text-slate-400 font-mono tabular-nums">{index + 1}.</span>
                  <h3 className="text-sm font-bold text-slate-900 dark:text-white group-hover:text-[#0E5A6D] dark:group-hover:text-[#4DD0E1]">
                    {lang === 'ar' ? sub.nameAr : sub.nameEn}
                  </h3>
                </div>
                <p className="mt-1 ps-5 text-xs text-slate-500 dark:text-slate-400">
                  {sub.unitsCount} {t('وحدة', 'units')} · {sub.lessonsCount} {t('درس', 'lessons')} · {Math.max(sub.textbooksCount, ministryBooks.filter((book) => book.gradeCode === sub.gradeCode && matchesMinistrySubject(book, sub)).length)} {t('كتب متحققة', 'Ministry-listed books')}
                </p>
              </div>
              <span className="inline-flex shrink-0 items-center gap-2 text-xs font-semibold text-[#0E5A6D] dark:text-[#4DD0E1]">
                {t('فتح المادة', 'Open subject')}
                <DirArrow className="w-3.5 h-3.5" />
              </span>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
};
