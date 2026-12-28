import React from 'react';
import { ExternalLink, ShieldCheck } from 'lucide-react';
import { useApp } from '../context/AppContext';

const MINISTRY_ASSESSMENTS_URL = 'https://ellibrary.moe.gov.eg/Performance_Assessments/';

export const AssessmentsPage: React.FC = () => {
  const { lang, t, grades, academicYears, selectedGrade, setSelectedGrade, selectedYear, setSelectedYear, selectedTerm, setSelectedTerm } = useApp();

  return (
    <div className="space-y-6">
      <section className="relative rounded-xl overflow-hidden border border-slate-200 dark:border-slate-800 bg-slate-900 min-h-[200px] flex items-end">
        <div className="absolute inset-0 bg-gradient-to-br from-[#0E5A6D] via-slate-900 to-slate-950" />
        <div className="relative z-10 p-6 sm:p-8 max-w-3xl space-y-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-emerald-300">
            <ShieldCheck className="w-4 h-4" />
            <span>{t('بوابة وزارة التربية والتعليم المصرية', 'Egyptian Ministry of Education Portal')}</span>
          </div>
          <h1 className="text-2xl sm:text-3xl font-bold text-white">
            {t('تقييمات وزارة التربية والتعليم', 'Ministry of Education Assessments')}
          </h1>
          <p className="text-xs sm:text-sm text-slate-200 leading-relaxed">
            {t(
              'اختر صفك الدراسي، ثم انتقل مباشرة إلى بوابة الوزارة للاطلاع على التقييمات.',
              'Choose your grade, then open the Ministry portal to view its assessments.'
            )}
          </p>
        </div>
      </section>

      <section className="bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl p-5 sm:p-6 space-y-4">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div>
            <label htmlFor="assessment-grade" className="block text-sm font-semibold text-slate-700 dark:text-slate-200 mb-2">
              {t('الصف الدراسي', 'Grade')}
            </label>
            <select
              id="assessment-grade"
              value={selectedGrade}
              onChange={(e) => setSelectedGrade(e.target.value)}
              className="w-full min-h-12 text-sm px-3 py-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#0E5A6D]"
            >
              {grades.map((g) => (
                <option key={g.code} value={g.code}>
                  {lang === 'ar' ? g.nameAr : g.nameEn}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="assessment-semester" className="block text-sm font-semibold text-slate-700 dark:text-slate-200 mb-2">
              {t('الفصل الدراسي', 'Semester')}
            </label>
            <select
              id="assessment-semester"
              value={selectedTerm}
              onChange={(e) => setSelectedTerm(Number(e.target.value) as 1 | 2)}
              className="w-full min-h-12 text-sm px-3 py-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#0E5A6D]"
            >
              <option value="1">{t('الترم الأول', 'First Term')}</option>
              <option value="2">{t('الترم الثاني', 'Second Term')}</option>
            </select>
          </div>

          <div>
            <label htmlFor="assessment-year" className="block text-sm font-semibold text-slate-700 dark:text-slate-200 mb-2">
              {t('العام الدراسي', 'Academic Year')}
            </label>
            <select
              id="assessment-year"
              value={selectedYear}
              onChange={(e) => setSelectedYear(e.target.value)}
              className="w-full min-h-12 text-sm px-3 py-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#0E5A6D]"
            >
              {academicYears.map((year) => (
                <option key={year.code} value={year.code}>
                  {lang === 'ar' ? year.labelAr : year.labelEn}
                </option>
              ))}
            </select>
          </div>
        </div>

        <a
          href={MINISTRY_ASSESSMENTS_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-12 items-center justify-center gap-2 px-5 py-3 rounded-xl bg-[#0E5A6D] hover:bg-[#0B4A5A] dark:bg-[#1A7D94] text-white text-sm font-bold transition-colors"
        >
          <ExternalLink className="w-4 h-4" />
          <span>{t('فتح بوابة الوزاره مباشرة', 'Open Ministry Portal Directly')}</span>
        </a>
      </section>
    </div>
  );
};
