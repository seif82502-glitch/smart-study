import React, { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { KeyRound } from 'lucide-react';
import { useApp } from '../context/AppContext';

export const ResetPasswordPage: React.FC = () => {
  const { lang, t, resetPassword, openAuthModal } = useApp();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const token = searchParams.get('token') ?? '';
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [complete, setComplete] = useState(false);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError('');
    if (password !== confirmPassword) {
      setError(t('كلمتا المرور غير متطابقتين.', 'Passwords do not match.'));
      return;
    }

    setSubmitting(true);
    try {
      await resetPassword(token, password);
      setComplete(true);
    } catch (resetError) {
      setError(
        resetError instanceof Error
          ? resetError.message
          : t('تعذر إعادة تعيين كلمة المرور.', 'Could not reset the password.')
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section
      dir={lang === 'ar' ? 'rtl' : 'ltr'}
      className="mx-auto max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-sm dark:border-slate-800 dark:bg-[#111827]"
    >
      <KeyRound className="mb-4 h-8 w-8 text-[#0E5A6D] dark:text-[#4DD0E1]" />
      <h1 className="text-lg font-bold text-slate-900 dark:text-white">
        {t('إعادة تعيين كلمة المرور', 'Reset your password')}
      </h1>

      {complete ? (
        <div className="mt-4 space-y-4">
          <p role="status" className="text-sm text-emerald-700 dark:text-emerald-300">
            {t('تم تحديث كلمة المرور. سجّل الدخول باستخدام كلمة المرور الجديدة.', 'Password updated. Sign in with your new password.')}
          </p>
          <button
            type="button"
            onClick={() => {
              navigate('/ai-studio');
              openAuthModal();
            }}
            className="w-full rounded-lg bg-[#0E5A6D] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#0B4A5A] dark:bg-[#1A7D94]"
          >
            {t('العودة إلى تسجيل الدخول', 'Continue to sign in')}
          </button>
        </div>
      ) : !token ? (
        <p role="alert" className="mt-4 text-sm text-red-600 dark:text-red-400">
          {t('رابط إعادة التعيين غير صالح أو منتهي الصلاحية.', 'This password reset link is invalid or has expired.')}
        </p>
      ) : (
        <form onSubmit={handleSubmit} className="mt-5 space-y-4">
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-slate-700 dark:text-slate-300">{t('كلمة المرور الجديدة', 'New password')}</span>
            <input
              type="password"
              autoComplete="new-password"
              minLength={8}
              maxLength={128}
              required
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              dir="ltr"
              className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2.5 text-left text-sm text-slate-900 outline-none focus:ring-2 focus:ring-[#0E5A6D] dark:border-slate-700 dark:bg-slate-900 dark:text-white"
            />
          </label>
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-slate-700 dark:text-slate-300">{t('تأكيد كلمة المرور', 'Confirm password')}</span>
            <input
              type="password"
              autoComplete="new-password"
              minLength={8}
              maxLength={128}
              required
              value={confirmPassword}
              onChange={(event) => setConfirmPassword(event.target.value)}
              dir="ltr"
              className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2.5 text-left text-sm text-slate-900 outline-none focus:ring-2 focus:ring-[#0E5A6D] dark:border-slate-700 dark:bg-slate-900 dark:text-white"
            />
          </label>
          {error && (
            <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-950/40 dark:text-red-300">
              {error}
            </p>
          )}
          <button
            type="submit"
            disabled={submitting}
            className="w-full rounded-lg bg-[#0E5A6D] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#0B4A5A] disabled:opacity-50 dark:bg-[#1A7D94]"
          >
            {submitting ? t('يرجى الانتظار...', 'Please wait...') : t('حفظ كلمة المرور الجديدة', 'Save new password')}
          </button>
        </form>
      )}
    </section>
  );
};
