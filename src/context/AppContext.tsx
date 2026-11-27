import React, { createContext, useContext, useEffect, useState, useCallback } from 'react';
import { onAuthStateChanged, signOut, User as FirebaseUser } from 'firebase/auth';
import { auth } from '../lib/firebase';
import { cachedFetch, clearRequestCache } from '../lib/requestCache';

export type Language = 'ar' | 'en';
export type ThemeMode = 'light' | 'dark';

export interface GradeInfo {
  id: number;
  code: string;
  stage: string;
  nameAr: string;
  nameEn: string;
  shortAr: string;
  shortEn: string;
  orderIndex: number;
}

export interface AcademicYearInfo {
  id: number;
  code: string;
  labelAr: string;
  labelEn: string;
  isActive: boolean;
}

export interface UserProfile {
  id: number;
  uid: string;
  email: string;
  displayName: string;
  photoUrl: string;
  role: 'student' | 'admin';
  gradeCode: string;
  track: string;
  academicYear: string;
  semester: number;
  preferredLang: string;
}

interface AppContextValue {
  lang: Language;
  setLang: (l: Language) => void;
  t: (ar: string, en: string) => string;
  theme: ThemeMode;
  toggleTheme: () => void;
  firebaseUser: FirebaseUser | null;
  profile: UserProfile | null;
  isAuthenticated: boolean;
  authLoading: boolean;
  authModalOpen: boolean;
  openAuthModal: () => void;
  closeAuthModal: () => void;
  signInWithEmail: (email: string, password: string) => Promise<void>;
  signUpWithEmail: (displayName: string, email: string, password: string) => Promise<void>;
  requestPasswordReset: (email: string) => Promise<string | null>;
  resetPassword: (token: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  authFetch: (url: string, init?: RequestInit) => Promise<Response>;
  grades: GradeInfo[];
  academicYears: AcademicYearInfo[];
  selectedGrade: string;
  setSelectedGrade: (code: string) => void;
  selectedTrack: string;
  setSelectedTrack: (track: string) => void;
  selectedYear: string;
  setSelectedYear: (year: string) => void;
  selectedTerm: 1 | 2;
  setSelectedTerm: (term: 1 | 2) => void;
  localSyncTime: string | null;
  syncingLocal: boolean;
  syncCurriculumLocally: () => Promise<void>;
  refreshBootstrap: () => Promise<void>;
}

const AppContext = createContext<AppContextValue | undefined>(undefined);

const LOCAL_CURRICULUM_KEY = 'smart_study_egypt_curriculum_snapshot_v1';
const LOCAL_AUTH_TOKEN_KEY = 'smart_study_local_auth_token_v1';
const THEME_PREFERENCE_VERSION = 'dark-neon-1';

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [lang, setLangState] = useState<Language>(() => {
    const saved = localStorage.getItem('smart_study_lang');
    return saved === 'en' ? 'en' : 'ar';
  });
  const [theme, setTheme] = useState<ThemeMode>(() => {
    if (localStorage.getItem('smart_study_theme_version') !== THEME_PREFERENCE_VERSION) {
      return 'dark';
    }
    const saved = localStorage.getItem('smart_study_theme');
    if (saved === 'dark' || saved === 'light') return saved;
    return 'dark';
  });

  const [firebaseUser, setFirebaseUser] = useState<FirebaseUser | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [localAuthToken, setLocalAuthToken] = useState<string | null>(() =>
    localStorage.getItem(LOCAL_AUTH_TOKEN_KEY)
  );
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [authLoading, setAuthLoading] = useState(true);
  const isAuthenticated = Boolean(firebaseUser || (localAuthToken && profile));

  const [grades, setGrades] = useState<GradeInfo[]>([]);
  const [academicYears, setAcademicYears] = useState<AcademicYearInfo[]>([]);
  const [selectedGrade, setSelectedGradeState] = useState<string>(
    () => localStorage.getItem('smart_study_grade') || 'sec3'
  );
  const [selectedTrack, setSelectedTrackState] = useState<string>(
    () => localStorage.getItem('smart_study_track') || 'all'
  );
  const [selectedYear, setSelectedYearState] = useState<string>(
    () => localStorage.getItem('smart_study_year') || '2026-2027'
  );
  const [selectedTerm, setSelectedTermState] = useState<1 | 2>(() => {
    const saved = localStorage.getItem('smart_study_term');
    return saved === '2' ? 2 : 1;
  });

  const [localSyncTime, setLocalSyncTime] = useState<string | null>(() => {
    try {
      const raw = localStorage.getItem(LOCAL_CURRICULUM_KEY);
      if (raw) return JSON.parse(raw).syncedAt ?? null;
    } catch {
      return null;
    }
    return null;
  });
  const [syncingLocal, setSyncingLocal] = useState(false);

  // Sync HTML dir and lang attributes
  useEffect(() => {
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
    localStorage.setItem('smart_study_lang', lang);
  }, [lang]);

  // Sync Tailwind dark class
  useEffect(() => {
    if (theme === 'dark') {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
    localStorage.setItem('smart_study_theme', theme);
    localStorage.setItem('smart_study_theme_version', THEME_PREFERENCE_VERSION);
  }, [theme]);

  const authFetch = useCallback(
    async (url: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers || {});
      const currentUser = auth.currentUser;
      if (currentUser) {
        try {
          const idToken = await currentUser.getIdToken();
          headers.set('Authorization', `Bearer ${idToken}`);
        } catch (err) {
          console.warn('Could not retrieve Firebase ID token:', err);
        }
      } else {
        const token = localStorage.getItem(LOCAL_AUTH_TOKEN_KEY);
        if (token) headers.set('Authorization', `Bearer ${token}`);
      }
      const requestInit = { ...init, headers };
      if ((requestInit.method ?? 'GET').toUpperCase() !== 'GET') clearRequestCache();
      return cachedFetch(url, requestInit);
    },
    []
  );

  const refreshBootstrap = useCallback(async () => {
    try {
      const res = await authFetch('/api/bootstrap');
      if (!res.ok) return;
      const data = await res.json();
      setGrades(data.grades || []);
      setAcademicYears(data.academicYears || []);
      if (data.user) {
        setProfile(data.user);
      } else {
        setProfile(null);
        if (localStorage.getItem(LOCAL_AUTH_TOKEN_KEY)) {
          localStorage.removeItem(LOCAL_AUTH_TOKEN_KEY);
          setLocalAuthToken(null);
        }
      }
    } catch (err) {
      console.error('Failed to load bootstrap metadata:', err);
    }
  }, [authFetch]);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (fbUser) => {
      setFirebaseUser(fbUser);
      await refreshBootstrap();
      setAuthLoading(false);
    });
    return () => unsub();
  }, [refreshBootstrap]);

  const setLang = (l: Language) => {
    setLangState(l);
    if (isAuthenticated) {
      authFetch('/api/student/profile', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preferredLang: l }),
      }).catch(() => {});
    }
  };

  const toggleTheme = () => setTheme((prev) => (prev === 'light' ? 'dark' : 'light'));

  const setSelectedGrade = (code: string) => {
    setSelectedGradeState(code);
    localStorage.setItem('smart_study_grade', code);
    if (isAuthenticated) {
      authFetch('/api/student/profile', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ gradeCode: code }),
      }).catch(() => {});
    }
  };

  const setSelectedTrack = (track: string) => {
    setSelectedTrackState(track);
    localStorage.setItem('smart_study_track', track);
    if (isAuthenticated) {
      authFetch('/api/student/profile', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ track }),
      }).catch(() => {});
    }
  };

  const setSelectedYear = (year: string) => {
    setSelectedYearState(year);
    localStorage.setItem('smart_study_year', year);
    if (isAuthenticated) {
      authFetch('/api/student/profile', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ academicYear: year }),
      }).catch(() => {});
    }
  };

  const setSelectedTerm = (term: 1 | 2) => {
    setSelectedTermState(term);
    localStorage.setItem('smart_study_term', String(term));
    if (isAuthenticated) {
      authFetch('/api/student/profile', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ semester: term }),
      }).catch(() => {});
    }
  };

  const signInWithEmail = async (email: string, password: string) => {
    const response = await fetch('/api/auth/local/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not sign in.');
    localStorage.setItem(LOCAL_AUTH_TOKEN_KEY, data.token);
    setLocalAuthToken(data.token);
    await refreshBootstrap();
  };

  const signUpWithEmail = async (displayName: string, email: string, password: string) => {
    const response = await fetch('/api/auth/local/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName, email, password }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not create the account.');
    localStorage.setItem(LOCAL_AUTH_TOKEN_KEY, data.token);
    setLocalAuthToken(data.token);
    await refreshBootstrap();
  };

  const requestPasswordReset = async (email: string) => {
    const response = await fetch('/api/auth/local/forgot-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not request a password reset.');
    return typeof data.developmentResetUrl === 'string' ? data.developmentResetUrl : null;
  };

  const resetPassword = async (token: string, password: string) => {
    const response = await fetch('/api/auth/local/reset-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, password }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not reset the password.');
    localStorage.removeItem(LOCAL_AUTH_TOKEN_KEY);
    setLocalAuthToken(null);
    setProfile(null);
  };

  const openAuthModal = () => setAuthModalOpen(true);
  const closeAuthModal = () => setAuthModalOpen(false);

  const logout = async () => {
    const token = localStorage.getItem(LOCAL_AUTH_TOKEN_KEY);
    if (token) {
      try {
        await fetch('/api/auth/local/logout', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
        });
      } catch (error) {
        console.warn('Could not revoke the local sign-in session:', error);
      }
      localStorage.removeItem(LOCAL_AUTH_TOKEN_KEY);
      setLocalAuthToken(null);
    }
    if (auth.currentUser) await signOut(auth);
    setProfile(null);
  };

  const syncCurriculumLocally = useCallback(async () => {
    setSyncingLocal(true);
    try {
      const params = new URLSearchParams({
        grade: selectedGrade,
        year: selectedYear,
        term: String(selectedTerm),
      });
      const res = await fetch(`/api/curriculum/snapshot?${params.toString()}`);
      if (res.ok) {
        const snapshot = await res.json();
        localStorage.setItem(LOCAL_CURRICULUM_KEY, JSON.stringify(snapshot));
        setLocalSyncTime(snapshot.syncedAt);
      }
    } catch (err) {
      console.error('Local curriculum sync failed:', err);
    } finally {
      setSyncingLocal(false);
    }
  }, [selectedGrade, selectedYear, selectedTerm]);

  // Automatically cache local Egyptian curriculum snapshot once on load if absent
  useEffect(() => {
    if (!localSyncTime) {
      syncCurriculumLocally();
    }
  }, [localSyncTime, syncCurriculumLocally]);

  const t = useCallback((ar: string, en: string) => (lang === 'ar' ? ar : en), [lang]);

  return (
    <AppContext.Provider
      value={{
        lang,
        setLang,
        t,
        theme,
        toggleTheme,
        firebaseUser,
        profile,
        isAuthenticated,
        authLoading,
        authModalOpen,
        openAuthModal,
        closeAuthModal,
        signInWithEmail,
        signUpWithEmail,
        requestPasswordReset,
        resetPassword,
        logout,
        authFetch,
        grades,
        academicYears,
        selectedGrade,
        setSelectedGrade,
        selectedTrack,
        setSelectedTrack,
        selectedYear,
        setSelectedYear,
        selectedTerm,
        setSelectedTerm,
        localSyncTime,
        syncingLocal,
        syncCurriculumLocally,
        refreshBootstrap,
      }}
    >
      {children}
    </AppContext.Provider>
  );
};

export function useApp() {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp must be used inside AppProvider');
  return ctx;
}
