import { useState, type FormEvent } from 'react';
import { ApiError, errorMessage } from '../../api/errors';
import { Icon } from '../Icon';
import { useAuth } from './AuthProvider';

type Mode = 'signin' | 'signup';
type FieldErrors = Partial<Record<'name' | 'email' | 'password', string>>;

const MIN_PASSWORD = 8;

/** Client-side checks mirror the server's rules for fast feedback; the server remains authoritative. */
function validate(mode: Mode, name: string, email: string, password: string): FieldErrors {
  const errors: FieldErrors = {};
  if (mode === 'signup' && !name.trim()) errors.name = 'Enter your name';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) errors.email = 'Enter a valid email address';
  if (mode === 'signup' && password.length < MIN_PASSWORD) errors.password = `Use at least ${MIN_PASSWORD} characters`;
  if (mode === 'signin' && !password) errors.password = 'Enter your password';
  return errors;
}

export function AuthPage() {
  const { state, signIn, signUp } = useAuth();
  const [mode, setMode] = useState<Mode>('signin');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const expired = state.status === 'signed-out' && state.reason === 'expired';

  const switchMode = (next: Mode) => {
    setMode(next);
    setFieldErrors({});
    setFormError(null);
    setPassword('');
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const errors = validate(mode, name, email, password);
    setFieldErrors(errors);
    setFormError(null);
    if (Object.keys(errors).length) return;
    setBusy(true);
    try {
      if (mode === 'signup') await signUp(name.trim(), email.trim(), password);
      else await signIn(email.trim(), password);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'VALIDATION_FAILED' && Array.isArray(err.details)) {
        const server: FieldErrors = {};
        for (const d of err.details as { path: string; message: string }[]) {
          if (d.path === 'name' || d.path === 'email' || d.path === 'password') server[d.path] = d.message;
        }
        setFieldErrors(server);
      } else if (err instanceof ApiError && err.code === 'EMAIL_TAKEN') {
        setFieldErrors({ email: 'An account with this email already exists. Sign in instead?' });
      } else {
        setFormError(errorMessage(err));
      }
      setBusy(false);
    }
  };

  const isSignup = mode === 'signup';
  return (
    <div className="auth-page">
      <form className="auth-card" onSubmit={submit} noValidate aria-labelledby="auth-title">
        <div className="auth-brand">
          <Icon name="folder" size={22} className="icon-folder" /> File Storage
        </div>
        <h1 id="auth-title">{isSignup ? 'Create your account' : 'Sign in'}</h1>
        {expired && !isSignup && <p className="auth-notice">Your session has ended. Please sign in again.</p>}

        {isSignup && (
          <Field label="Name" error={fieldErrors.name}>
            <input
              name="name"
              autoComplete="name"
              value={name}
              maxLength={100}
              autoFocus
              aria-invalid={!!fieldErrors.name}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
        )}
        <Field label="Email" error={fieldErrors.email}>
          <input
            name="email"
            type="email"
            autoComplete={isSignup ? 'email' : 'username'}
            value={email}
            maxLength={254}
            autoFocus={!isSignup}
            aria-invalid={!!fieldErrors.email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </Field>
        <Field
          label="Password"
          error={fieldErrors.password}
          hint={isSignup ? `At least ${MIN_PASSWORD} characters` : undefined}
        >
          <div className="password-input">
            <input
              name="password"
              type={showPassword ? 'text' : 'password'}
              autoComplete={isSignup ? 'new-password' : 'current-password'}
              value={password}
              maxLength={128}
              aria-invalid={!!fieldErrors.password}
              onChange={(e) => setPassword(e.target.value)}
            />
            <button type="button" className="link muted" onClick={() => setShowPassword((v) => !v)}>
              {showPassword ? 'Hide' : 'Show'}
            </button>
          </div>
        </Field>

        {formError && (
          <p className="form-error" role="alert">
            {formError}
          </p>
        )}

        <button type="submit" className="btn btn-primary btn-block auth-submit" disabled={busy}>
          {busy ? 'Please wait…' : isSignup ? 'Create account' : 'Sign in'}
        </button>

        <p className="auth-switch">
          {isSignup ? 'Already have an account?' : 'New here?'}{' '}
          <button type="button" className="link" onClick={() => switchMode(isSignup ? 'signin' : 'signup')}>
            {isSignup ? 'Sign in' : 'Create an account'}
          </button>
        </p>
      </form>
    </div>
  );
}

function Field({
  label,
  error,
  hint,
  children,
}: {
  label: string;
  error?: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="field auth-field">
      <span>{label}</span>
      {children}
      {error ? <small className="field-error">{error}</small> : hint ? <small className="muted">{hint}</small> : null}
    </label>
  );
}
