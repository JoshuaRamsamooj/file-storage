import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api } from '../../api/client';
import type { User } from '../../api/types';
import { resetUploadManager } from '../../upload';

type AuthState =
  | { status: 'loading' }
  | { status: 'signed-out'; reason?: 'expired' }
  | { status: 'signed-in'; user: User };

export interface SignUpInput {
  organizationName: string;
  name: string;
  email: string;
  password: string;
}

interface AuthContextValue {
  state: AuthState;
  signIn(email: string, password: string): Promise<void>;
  /** Registers a new organization with the caller as its admin. */
  signUp(input: SignUpInput): Promise<void>;
  /** Creates an account in the inviting organization. */
  acceptInvitation(token: string, name: string, password: string): Promise<void>;
  /** Reloads the signed-in user (e.g. after their role or organization name changed). */
  refreshUser(): Promise<void>;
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

  const signUp = useCallback(async (input: SignUpInput) => {
    const { user } = await api.signUp(input);
    setState({ status: 'signed-in', user });
  }, []);

  const acceptInvitation = useCallback(async (token: string, name: string, password: string) => {
    const { user } = await api.acceptInvitation(token, { name, password });
    setState({ status: 'signed-in', user });
  }, []);

  const refreshUser = useCallback(async () => {
    const { user } = await api.me();
    setState((s) => (s.status === 'signed-in' ? { status: 'signed-in', user } : s));
  }, []);

  const signOut = useCallback(async () => {
    resetUploadManager();
    try {
      await api.signOut();
    } finally {
      setState({ status: 'signed-out' });
    }
  }, []);

  const value = useMemo(
    () => ({ state, signIn, signUp, acceptInvitation, refreshUser, signOut }),
    [state, signIn, signUp, acceptInvitation, refreshUser, signOut],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

/** Renders children only for a signed-in user; otherwise the sign-in/up screen. */
export function AuthGate({ children, fallback }: { children: ReactNode; fallback: ReactNode }) {
  const { state } = useAuth();
  if (state.status === 'loading') return <div className="auth-loading" aria-busy="true" />;
  if (state.status === 'signed-out') return <>{fallback}</>;
  return <>{children}</>;
}
