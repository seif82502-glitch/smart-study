import React, { useState } from 'react';
import { LogIn, Mail, X } from 'lucide-react';
import { useApp } from '../context/AppContext';

interface LocalAuthModalProps {
  onClose: () => void;
}

export const LocalAuthModal: React.FC<LocalAuthModalProps> = ({ onClose }) => {
  const {
    lang,
    t,
    signInWithEmail,
    signUpWithEmail,
    requestPasswordReset,
  } = useApp();
  const [mode, setMode] = useState<'login' | 'signup' | 'forgot'>('login');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState('');
  const [resetRequested, setResetRequested] = useState(false);
  const [developmentResetUrl, setDevelopmentResetUrl] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError('');
    if (mode === 'signup' && password !== confirmPassword) {
      setError(t('كلمتا المرور غير متطابقتين.', 'Passwords do not match.'));
      return;
    }

    setSubmitting(true);
    try {
      if (mode === 'forgot') {
        setDevelopmentResetUrl(await requestPasswordReset(email));
        setResetRequested(true);
        return;
      } else if (mode === 'signup') {
        await signUpWithEmail(displayName, email, password);
      } else {
        await signInWithEmail(email, password);
      }
      onClose();
    } catch (authError) {
      setError(
        authError instanceof Error
          ? authError.message
          : t('تعذر تسجيل الدخول. حاول مرة أخرى.', 'Could not sign in. Please try again.')
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-slate-950/55 p-4 backdrop-blur-sm"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !submitting) onClose();
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="local-auth-title"
        dir={lang === 'ar' ? 'rtl' : 'ltr'}
        className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-2xl dark:border-slate-700 dark:bg-[#111827]"
      >
        <div className="mb-5 flex items-start justify-between gap-3">
          <div>
            <h2 id="local-auth-title" className="text-lg font-bold text-slate-900 dark:text-white">
              {mode === 'login'
                ? t('مرحباً بعودتك', 'Welcome back')
                : mode === 'signup'
                  ? t('إنشاء حساب طالب', 'Create a student account')
                  : t('استعادة كلمة المرور', 'Reset your password')}
            </h2>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              {t('احفظ تقدمك وإعداداتك على هذا التطبيق.', 'Save your progress and preferences in this app.')}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            aria-label={t('إغلاق', 'Close')}
            className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 disabled:opacity-50 dark:hover:bg-slate-800"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {mode === 'forgot' ? (
          <button
            type="button"
            onClick={() => {
              setMode('login');
              setError('');
              setResetRequested(false);
              setDevelopmentResetUrl(null);
            }}
            className="mb-5 text-xs font-semibold text-[#0E5A6D] hover:underline dark:text-[#4DD0E1]"
          >
            {t('العودة إلى تسجيل الدخول', 'Back to sign in')}
          </button>
        ) : (
          <div className="mb-5 grid grid-cols-2 rounded-xl bg-slate-100 p-1 dark:bg-slate-900">
            <button
              type="button"
              onClick={() => {
                setMode('login');
                setError('');
              }}
              className={`rounded-lg px-3 py-2 text-xs font-semibold ${
                mode === 'login'
                  ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-700 dark:text-white'
                  : 'text-slate-500 dark:text-slate-400'
              }`}
            >
              {t('تسجيل الدخول', 'Sign in')}
            </button>
            <button
              type="button"
              onClick={() => {
                setMode('signup');
                setError('');
              }}
              className={`rounded-lg px-3 py-2 text-xs font-semibold ${
                mode === 'signup'
                  ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-700 dark:text-white'
                  : 'text-slate-500 dark:text-slate-400'
              }`}
            >
              {t('حساب جديد', 'Create account')}
            </button>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          {mode === 'signup' && (
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-700 dark:text-slate-300">{t('الاسم', 'Name')}</span>
              <input
                type="text"
                autoComplete="name"
                maxLength={80}
                required
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2.5 text-sm text-slate-900 outline-none focus:ring-2 focus:ring-[#0E5A6D] dark:border-slate-700 dark:bg-slate-900 dark:text-white"
              />
            </label>
          )}
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-slate-700 dark:text-slate-300">{t('البريد الإلكتروني', 'Email')}</span>
            <input
              type="email"
              autoComplete="email"
              maxLength={254}
              required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              dir="ltr"
              className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2.5 text-left text-sm text-slate-900 outline-none focus:ring-2 focus:ring-[#0E5A6D] dark:border-slate-700 dark:bg-slate-900 dark:text-white"
            />
          </label>
          {mode !== 'forgot' && (
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-700 dark:text-slate-300">{t('كلمة المرور', 'Password')}</span>
              <input
                type="password"
                autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
                minLength={8}
                maxLength={128}
                required
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                dir="ltr"
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2.5 text-left text-sm text-slate-900 outline-none focus:ring-2 focus:ring-[#0E5A6D] dark:border-slate-700 dark:bg-slate-900 dark:text-white"
              />
            </label>
          )}
          {mode === 'signup' && (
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
          )}

          {mode === 'login' && (
            <button
              type="button"
              onClick={() => {
                setMode('forgot');
                setError('');
                setResetRequested(false);
                setDevelopmentResetUrl(null);
              }}
              className="text-xs font-semibold text-[#0E5A6D] hover:underline dark:text-[#4DD0E1]"
            >
              {t('نسيت كلمة المرور؟', 'Forgot password?')}
            </button>
          )}

          {mode === 'forgot' && resetRequested && (
            <div role="status" className="space-y-2 rounded-lg bg-emerald-50 px-3 py-2 text-xs text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300">
              <p>
                {developmentResetUrl
                  ? t(
                      'وضع التطوير المحلي: افتح رابط إعادة التعيين أدناه. لم يتم إرسال بريد إلكتروني.',
                      'Local development mode: use the reset link below. No email was sent.'
                    )
                  : t(
                      'إذا كان البريد مرتبطاً بحساب، فستصلك رسالة برابط إعادة التعيين.',
                      'If an account exists for that email, a password reset link has been sent.'
                    )}
              </p>
              {developmentResetUrl && (
                <a
                  href={developmentResetUrl}
                  className="inline-block font-semibold underline"
                >
                  {t('فتح رابط إعادة التعيين', 'Open password reset link')}
                </a>
              )}
            </div>
          )}

          {error && (
            <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-950/40 dark:text-red-300">
              {error}
            </p>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="flex w-full items-center justify-center gap-2 rounded-lg bg-[#0E5A6D] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#0B4A5A] disabled:opacity-50 dark:bg-[#1A7D94]"
          >
            {mode === 'forgot' ? <Mail className="h-4 w-4" /> : <LogIn className="h-4 w-4" />}
            {submitting
              ? t('يرجى الانتظار...', 'Please wait...')
              : mode === 'forgot'
                ? resetRequested
                  ? t('إرسال مرة أخرى', 'Send another link')
                  : t('إرسال رابط الاستعادة', 'Send reset link')
                : mode === 'login'
                  ? t('تسجيل الدخول', 'Sign in')
                  : t('إنشاء الحساب', 'Create account')}
          </button>
        </form>
      </section>
    </div>
  );
};
