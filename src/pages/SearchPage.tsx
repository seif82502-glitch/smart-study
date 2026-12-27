import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { BookOpen, ClipboardCheck, Search } from 'lucide-react';
import { useApp } from '../context/AppContext';
import { cachedFetch } from '../lib/requestCache';
import { Skeleton } from '../components/Skeleton';

interface SearchLessonHit {
  id: number;
  titleAr: string;
  titleEn: string;
  chapterAr: string;
  chapterEn: string;
  unitTitleAr: string;
  unitTitleEn: string;
  semester: number;
  subjectCode: string;
  subjectNameAr: string;
  subjectNameEn: string;
  gradeCode: string;
  isOfficialEn: boolean;
  snippetAr: string;
  snippetEn: string | null;
  formulasCount: number;
  definitionsCount: number;
}

interface SearchAssessmentHit {
  id: number;
  titleAr: string;
  titleEn: string;
  gradeCode: string;
  assessmentType: string;
  periodLabelAr: string;
  periodLabelEn: string;
  publicationDate: string;
  isOfficialVerified: boolean;
}

export const SearchPage: React.FC = () => {
  const { lang, t, grades, academicYears, selectedGrade, setSelectedGrade, selectedYear, setSelectedYear, selectedTerm, setSelectedTerm } = useApp();

  const [query, setQuery] = useState('');

  const [lessons, setLessons] = useState<SearchLessonHit[]>([]);
  const [assessments, setAssessments] = useState<SearchAssessmentHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [searchError, setSearchError] = useState('');

  const runSearch = async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (query.trim()) qs.set('q', query.trim());
      qs.set('grade', selectedGrade);
      qs.set('semester', String(selectedTerm));
      qs.set('year', selectedYear);

      const res = await cachedFetch(`/api/search?${qs.toString()}`);
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Search failed.');
      setSearchError('');
      setLessons(json.lessons ?? []);
      setAssessments(json.assessments ?? []);
    } catch (err) {
      setSearchError(err instanceof Error ? err.message : 'Search failed.');
      setLessons([]);
      setAssessments([]);
      console.error('Search error:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const timer = setTimeout(() => {
      runSearch();
    }, 140);
    return () => clearTimeout(timer);
  }, [query, selectedGrade, selectedTerm, selectedYear]);

  return (
    <div className="space-y-6">
      <section className="bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white">
            {t('محرك البحث في المناهج والتقييمات المصرية', 'Bilingual Egyptian Curriculum Search Engine')}
          </h1>
          <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-400 mt-1">
            {t(
              'ابحث بالعربية أو الإنجليزية في أسماء الدروس، التعريفات، القوانين الرياضية والعلمية، والاختبارات الرسمية.',
              'Search in Arabic or English across lessons, definitions, formulas, topics, and official Ministry assessments.'
            )}
          </p>
        </div>

        <div className="relative">
          <Search className="w-4 h-4 text-slate-400 absolute top-1/2 -translate-y-1/2 start-3.5" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t(
              'ابحث مثل: قانون أوم، كيرشوف، كثافة الماء، الذرة، المشتقات، Snell...',
              'Search e.g. Ohm’s Law, Kirchhoff, water density, quantum numbers, كيرشوف...'
            )}
            className="w-full ps-10 pe-4 py-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-sm focus:outline-none focus:ring-2 focus:ring-[#0E5A6D]"
          />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <select
            value={selectedGrade}
            onChange={(e) => setSelectedGrade(e.target.value)}
            className="text-xs px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900"
          >
            {grades.map((g) => (
              <option key={g.code} value={g.code}>
                {lang === 'ar' ? g.nameAr : g.nameEn}
              </option>
            ))}
          </select>

          <select
            value={selectedTerm}
            onChange={(e) => setSelectedTerm(Number(e.target.value) as 1 | 2)}
            className="text-xs px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900"
          >
            <option value="1">{t('الترم الأول', 'First Term')}</option>
            <option value="2">{t('الترم الثاني', 'Second Term')}</option>
          </select>

          <select
            value={selectedYear}
            onChange={(e) => setSelectedYear(e.target.value)}
            className="text-xs px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900"
          >
            {academicYears.map((y) => (
              <option key={y.code} value={y.code}>
                {lang === 'ar' ? y.labelAr : y.labelEn}
              </option>
            ))}
          </select>
        </div>
      </section>

      {searchError ? (
        <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-700">{searchError}</div>
      ) : loading ? (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6" aria-busy="true">
          <div className="lg:col-span-8 space-y-3">
            {[1, 2, 3].map((i) => <Skeleton key={i} className="h-28 rounded-xl" />)}
          </div>
          <div className="lg:col-span-4 space-y-3">
            {[1, 2].map((i) => <Skeleton key={i} className="h-28 rounded-xl" />)}
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Lessons Results */}
          <section className="lg:col-span-8 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <BookOpen className="w-4 h-4 text-[#0E5A6D] dark:text-[#4DD0E1]" />
                <span>
                  {t('الدروس والموضوعات والقوانين', 'Lessons, Definitions & Formulas')} ({lessons.length})
                </span>
              </h2>
            </div>

            {lessons.length === 0 ? (
              <div className="bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl p-6 text-sm text-slate-500">
                {t('لم يتم العثور على دروس مطابقة لبحثك.', 'No matching lessons found.')}
              </div>
            ) : (
              <div className="space-y-3">
                {lessons.map((hit) => (
                  <Link
                    key={hit.id}
                    to={`/lesson/${hit.id}`}
                    className="block bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 hover:border-[#0E5A6D] dark:hover:border-[#22A6B3] rounded-xl p-5 transition-colors"
                  >
                    <div className="text-xs text-slate-500 dark:text-slate-400 mb-1">
                      {lang === 'ar' ? hit.subjectNameAr : hit.subjectNameEn}
                      {' · '}
                      {lang === 'ar' ? hit.unitTitleAr : hit.unitTitleEn}
                      {' · '}
                      <span className="font-mono tabular-nums">
                        {hit.formulasCount} {t('قوانين', 'formulas')} · {hit.definitionsCount}{' '}
                        {t('تعريفات', 'definitions')}
                      </span>
                    </div>
                    <h3 className="text-base font-bold text-slate-900 dark:text-white">
                      {lang === 'ar' ? hit.titleAr : hit.titleEn}
                    </h3>
                    <p className="text-xs text-slate-600 dark:text-slate-400 mt-1.5 leading-relaxed">
                      {lang === 'en' && hit.snippetEn ? hit.snippetEn : hit.snippetAr}
                    </p>
                  </Link>
                ))}
              </div>
            )}
          </section>

          {/* Assessments Results */}
          <section className="lg:col-span-4 space-y-3">
            <h2 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
              <ClipboardCheck className="w-4 h-4 text-[#0E5A6D] dark:text-[#4DD0E1]" />
              <span>
                {t('تقييمات الوزارة المطابقة', 'Matching Assessments')} ({assessments.length})
              </span>
            </h2>

            {assessments.length === 0 ? (
              <div className="bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl p-6 text-xs text-slate-500">
                {t('لا توجد تقييمات مطابقة.', 'No matching assessments.')}
              </div>
            ) : (
              <div className="space-y-3">
                {assessments.map((a) => (
                  <Link
                    key={a.id}
                    to="/assessments"
                    className="block bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 hover:border-[#0E5A6D] rounded-xl p-4 transition-colors"
                  >
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                      {a.gradeCode.toUpperCase()} · {lang === 'ar' ? a.periodLabelAr : a.periodLabelEn} ·{' '}
                      <span className="font-mono">{a.publicationDate}</span>
                    </div>
                    <div className="text-sm font-semibold text-slate-900 dark:text-white">
                      {lang === 'ar' ? a.titleAr : a.titleEn}
                    </div>
                  </Link>
                ))}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
};
