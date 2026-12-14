import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../../api/client';
import { ApiError, errorMessage } from '../../api/errors';
import type { InvitationPreview } from '../../api/types';
import { useRoute } from '../../hooks/useHashLocation';
import { Icon } from '../Icon';
import { useAuth } from './AuthProvider';

/** signup = register a new organization; invite = join one through an invitation link. */
type Mode = 'signin' | 'signup' | 'invite';
type Field = 'organizationName' | 'name' | 'email' | 'password';
type FieldErrors = Partial<Record<Field, string>>;

const MIN_PASSWORD = 8;
const FIELDS: Field[] = ['organizationName', 'name', 'email', 'password'];

/** Client-side checks mirror the server's rules for fast feedback; the server remains authoritative. */
function validate(mode: Mode, v: Record<Field, string>): FieldErrors {
  const errors: FieldErrors = {};
  const creating = mode !== 'signin';
  if (mode === 'signup' && !v.organizationName.trim()) errors.organizationName = 'Enter your organization’s name';
  if (creating && !v.name.trim()) errors.name = 'Enter your name';
  if (mode !== 'invite' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.email.trim())) errors.email = 'Enter a valid email address';
  if (creating && v.password.length < MIN_PASSWORD) errors.password = `Use at least ${MIN_PASSWORD} characters`;
  if (mode === 'signin' && !v.password) errors.password = 'Enter your password';
  return errors;
}

export function AuthPage() {
  const { state, signIn, signUp, acceptInvitation } = useAuth();
  const [route, go] = useRoute();
  const inviteToken = route.view === 'invite' ? route.token : null;
  const [invitation, setInvitation] = useState<InvitationPreview | null>(null);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>(inviteToken ? 'invite' : 'signin');
  const [organizationName, setOrganizationName] = useState('');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const expired = state.status === 'signed-out' && state.reason === 'expired';

  // Look up the invitation so the page can say who is inviting whom.
  useEffect(() => {
    if (!inviteToken) return;
    setMode('invite');
    const ctl = new AbortController();
    api
      .getInvitation(inviteToken, ctl.signal)
      .then((r) => {
        setInvitation(r.invitation);
        setInviteError(null);
      })
      .catch((err) => {
        if (err?.name !== 'AbortError') setInviteError(errorMessage(err));
      });
    return () => ctl.abort();
  }, [inviteToken]);

  const switchMode = (next: Mode) => {
    if (mode === 'invite') go('#/');
    setMode(next);
    setFieldErrors({});
    setFormError(null);
    setPassword('');
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const errors = validate(mode, { organizationName, name, email, password });
    setFieldErrors(errors);
    setFormError(null);
    if (Object.keys(errors).length) return;
    setBusy(true);
    try {
      if (mode === 'signup') {
        await signUp({ organizationName: organizationName.trim(), name: name.trim(), email: email.trim(), password });
      } else if (mode === 'invite' && inviteToken) {
        await acceptInvitation(inviteToken, name.trim(), password);
      } else {
        await signIn(email.trim(), password);
      }
      if (mode === 'invite') go('#/');
    } catch (err) {
      if (err instanceof ApiError && err.code === 'VALIDATION_FAILED' && Array.isArray(err.details)) {
        const server: FieldErrors = {};
        for (const d of err.details as { path: string; message: string }[]) {
          if ((FIELDS as string[]).includes(d.path)) server[d.path as Field] = d.message;
        }
        setFieldErrors(server);
      } else if (err instanceof ApiError && err.code === 'EMAIL_TAKEN') {
        if (mode === 'invite') setFormError('An account with this email already exists. Sign in instead.');
        else setFieldErrors({ email: 'An account with this email already exists. Sign in instead?' });
      } else if (err instanceof ApiError && err.code === 'INVITATION_INVALID') {
        setInviteError(err.message);
      } else {
        setFormError(errorMessage(err));
      }
      setBusy(false);
    }
  };

  const isSignup = mode === 'signup';
  const isInvite = mode === 'invite';
  const creating = isSignup || isInvite;
  const title = isInvite
    ? invitation
      ? `Join ${invitation.organizationName}`
      : 'Accept invitation'
    : isSignup
      ? 'Register your organization'
      : 'Sign in';

  if (isInvite && inviteError) {
    return (
      <div className="auth-page">
        <div className="auth-card">
          <div className="auth-brand">
            <Icon name="folder" size={22} className="icon-folder" /> File Storage
          </div>
          <h1 id="auth-title">Invitation unavailable</h1>
          <p className="auth-notice">{inviteError}</p>
          <p className="muted">Ask an admin of your organization to send you a new invitation.</p>
          <button type="button" className="btn btn-block" onClick={() => switchMode('signin')}>
            Go to sign in
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="auth-page">
      <form className="auth-card" onSubmit={submit} noValidate aria-labelledby="auth-title">
        <div className="auth-brand">
          <Icon name="folder" size={22} className="icon-folder" /> File Storage
        </div>
        <h1 id="auth-title">{title}</h1>
        {expired && mode === 'signin' && <p className="auth-notice">Your session has ended. Please sign in again.</p>}
        {isSignup && (
          <p className="muted auth-lead">
            Create a workspace for your company. You’ll be its admin and can invite your colleagues.
          </p>
        )}
        {isInvite && invitation && (
          <p className="muted auth-lead">
            You’ve been invited to join <strong>{invitation.organizationName}</strong> as {invitation.role === 'admin' ? 'an admin' : 'a member'}.
          </p>
        )}

        {isSignup && (
          <Field label="Organization name" error={fieldErrors.organizationName}>
            <input
              name="organization"
              autoComplete="organization"
              value={organizationName}
              maxLength={100}
              autoFocus
              aria-invalid={!!fieldErrors.organizationName}
              onChange={(e) => setOrganizationName(e.target.value)}
            />
          </Field>
        )}
        {creating && (
          <Field label="Your name" error={fieldErrors.name}>
            <input
              name="name"
              autoComplete="name"
              value={name}
              maxLength={100}
              autoFocus={isInvite}
              aria-invalid={!!fieldErrors.name}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
        )}
        <Field label={isSignup ? 'Work email' : 'Email'} error={fieldErrors.email}>
          <input
            name="email"
            type="email"
            autoComplete={creating ? 'email' : 'username'}
            value={isInvite ? (invitation?.email ?? '') : email}
            readOnly={isInvite}
            maxLength={254}
            autoFocus={mode === 'signin'}
            aria-invalid={!!fieldErrors.email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </Field>
        <Field
          label="Password"
          error={fieldErrors.password}
          hint={creating ? `At least ${MIN_PASSWORD} characters` : undefined}
        >
          <div className="password-input">
            <input
              name="password"
              type={showPassword ? 'text' : 'password'}
              autoComplete={creating ? 'new-password' : 'current-password'}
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

        <button type="submit" className="btn btn-primary btn-block auth-submit" disabled={busy || (isInvite && !invitation)}>
          {busy ? 'Please wait…' : isSignup ? 'Create organization' : isInvite ? 'Join organization' : 'Sign in'}
        </button>

        {mode === 'signin' ? (
          <p className="auth-switch">
            New here?{' '}
            <button type="button" className="link" onClick={() => switchMode('signup')}>
              Register your organization
            </button>
            <br />
            <span className="muted">Joining a colleague? Use the invitation link from your admin.</span>
          </p>
        ) : (
          <p className="auth-switch">
            Already have an account?{' '}
            <button type="button" className="link" onClick={() => switchMode('signin')}>
              Sign in
            </button>
          </p>
        )}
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
