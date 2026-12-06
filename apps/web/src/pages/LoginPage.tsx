import { useState, type FormEvent } from 'react';
import { Navigate, useNavigate } from 'react-router';
import { ApiRequestError } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { APP_META } from '../meta';

interface DemoAccount {
  label: string;
  email: string;
  password: string;
  badge: string;
}

const DEMO_ACCOUNTS: readonly DemoAccount[] = [
  {
    label: 'Admin',
    email: 'admin@citeroad.dev',
    password: 'citeroad123',
    badge: 'admin',
  },
  {
    label: 'Engineer (PKG1)',
    email: 'eng1@citeroad.dev',
    password: 'citeroad123',
    badge: 'PKG1',
  },
  {
    label: 'Engineer (PKG2)',
    email: 'eng2@citeroad.dev',
    password: 'citeroad123',
    badge: 'PKG2',
  },
  {
    label: 'Head Office',
    email: 'ho@citeroad.dev',
    password: 'citeroad123',
    badge: 'head_office',
  },
];

export function LoginPage() {
  const { user, loading, login } = useAuth();
  const navigate = useNavigate();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!loading && user) {
    return <Navigate to="/" replace />;
  }

  async function handleSubmit(e: FormEvent): Promise<void> {
    e.preventDefault();
    setError(null);
    setSubmitting(true);

    try {
      await login(email, password);
      navigate('/', { replace: true });
    } catch (err) {
      if (err instanceof ApiRequestError) {
        setError(err.message);
      } else {
        setError('Unable to sign in. Please check your credentials.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  function applyDemoAccount(account: DemoAccount): void {
    setEmail(account.email);
    setPassword(account.password);
    setError(null);
  }

  return (
    <main className="flex min-h-screen flex-col items-center justify-center bg-[#0F172A] px-4 py-12">
      <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900/90 p-8 shadow-2xl">
        <div className="flex flex-col items-center text-center">
          <img
            src="/citeroad-logo.svg"
            alt="CiteRoad"
            className="h-14 w-14 rounded-xl shadow-md"
          />
          <h1 className="mt-4 text-2xl font-bold tracking-tight text-white">{APP_META.name}</h1>
          <p className="mt-1 text-sm font-medium text-[#FBBF24]">{APP_META.tagline}</p>
          <p className="mt-2 text-xs text-slate-400">
            Sign in to query road-project contracts, specifications, and circulars.
          </p>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="mt-6 space-y-4">
          {error && (
            <div
              role="alert"
              className="rounded-lg border border-red-500/40 bg-red-950/60 px-3.5 py-2.5 text-sm text-red-200"
            >
              {error}
            </div>
          )}

          <div>
            <label htmlFor="login-email" className="block text-sm font-medium text-slate-200">
              Email
            </label>
            <input
              id="login-email"
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="eng1@citeroad.dev"
              className="mt-1.5 w-full rounded-lg border border-slate-700 bg-[#0F172A] px-3.5 py-2 text-sm text-white placeholder-slate-500 focus:border-[#FBBF24] focus:outline-none"
            />
          </div>

          <div>
            <label htmlFor="login-password" className="block text-sm font-medium text-slate-200">
              Password
            </label>
            <input
              id="login-password"
              type="password"
              required
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
              className="mt-1.5 w-full rounded-lg border border-slate-700 bg-[#0F172A] px-3.5 py-2 text-sm text-white placeholder-slate-500 focus:border-[#FBBF24] focus:outline-none"
            />
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="w-full rounded-lg bg-[#1E3A8A] px-4 py-2.5 text-sm font-semibold text-white shadow transition hover:bg-blue-800 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {submitting ? 'Signing in...' : 'Sign in'}
          </button>
        </form>

        {import.meta.env.DEV && (
          <section
            aria-label="Development quick-fill accounts"
            className="mt-6 border-t border-slate-800 pt-5"
          >
            <p className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Dev Quick-Fill Accounts
            </p>
            <div className="mt-2.5 grid grid-cols-2 gap-2">
              {DEMO_ACCOUNTS.map((acct) => (
                <button
                  key={acct.email}
                  type="button"
                  onClick={() => applyDemoAccount(acct)}
                  className="flex items-center justify-between rounded-lg border border-slate-700/80 bg-[#0F172A] px-3 py-2 text-left text-xs text-slate-200 transition hover:border-[#FBBF24]/70 hover:bg-slate-800"
                >
                  <span className="font-medium">{acct.label}</span>
                  <span className="rounded bg-[#1E3A8A]/70 px-1.5 py-0.5 text-[10px] font-semibold text-[#FBBF24]">
                    {acct.badge}
                  </span>
                </button>
              ))}
            </div>
          </section>
        )}
      </div>
    </main>
  );
}
