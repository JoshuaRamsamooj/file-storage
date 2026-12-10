import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api } from '../../api/client';
import type { User } from '../../api/types';
import { resetUploadManager } from '../../upload';

type AuthState =
  | { status: 'loading' }
  | { status: 'signed-out'; reason?: 'expired' }
  | { status: 'signed-in'; user: User };

interface AuthContextValue {
  state: AuthState;
  signIn(email: string, password: string): Promise<void>;
  signUp(name: string, email: string, password: string): Promise<void>;
  signOut(): Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>');
  return ctx;
}

/** The signed-in user. Only valid below <AuthGate>. */
export function useCurrentUser(): User {
  const { state } = useAuth();
  if (state.status !== 'signed-in') throw new Error('No signed-in user');
  return state.user;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({ status: 'loading' });

  useEffect(() => {
    const ctl = new AbortController();
    api
      .me(ctl.signal)
      .then(({ user }) => setState({ status: 'signed-in', user }))
      .catch((err) => {
        if (err?.name !== 'AbortError') setState({ status: 'signed-out' });
      });
    return () => ctl.abort();
  }, []);

  // Any API call rejected with 401 means the session is gone (expired or
  // revoked elsewhere): drop back to the sign-in screen.
  useEffect(() => {
    api.onUnauthorized = () => {
      resetUploadManager();
      setState((s) => (s.status === 'signed-in' ? { status: 'signed-out', reason: 'expired' } : s));
    };
    return () => {
      api.onUnauthorized = undefined;
    };
  }, []);

  const signIn = useCallback(async (email: string, password: string) => {
    const { user } = await api.signIn({ email, password });
    setState({ status: 'signed-in', user });
  }, []);

  const signUp = useCallback(async (name: string, email: string, password: string) => {
    const { user } = await api.signUp({ name, email, password });
    setState({ status: 'signed-in', user });
  }, []);

  const signOut = useCallback(async () => {
    resetUploadManager();
    try {
      await api.signOut();
    } finally {
      setState({ status: 'signed-out' });
    }
  }, []);

  const value = useMemo(() => ({ state, signIn, signUp, signOut }), [state, signIn, signUp, signOut]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

/** Renders children only for a signed-in user; otherwise the sign-in/up screen. */
export function AuthGate({ children, fallback }: { children: ReactNode; fallback: ReactNode }) {
  const { state } = useAuth();
  if (state.status === 'loading') return <div className="auth-loading" aria-busy="true" />;
  if (state.status === 'signed-out') return <>{fallback}</>;
  return <>{children}</>;
}
