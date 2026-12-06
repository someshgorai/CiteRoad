import { Link, useLocation } from 'react-router';
import { useAuth } from '../context/AuthContext';
import { APP_META } from '../meta';

export function AppHeader() {
  const { user, logout } = useAuth();
  const location = useLocation();

  return (
    <header className="border-b border-slate-800 bg-[#0F172A]/95 backdrop-blur">
      <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
        <div className="flex items-center gap-6">
          <Link
            to="/"
            className="flex items-center gap-3 rounded-lg focus-visible:outline-none"
          >
            <img
              src="/citeroad-logo.svg"
              alt="CiteRoad"
              className="h-9 w-9 shrink-0 rounded-lg"
            />
            <div>
              <span className="block text-base font-bold tracking-tight text-white">
                {APP_META.name}
              </span>
              <span className="block text-xs text-[#FBBF24]">{APP_META.tagline}</span>
            </div>
          </Link>

          {user && (
            <nav aria-label="Primary navigation" className="flex items-center gap-1.5">
              <Link
                to="/"
                className={`rounded-md px-3 py-1.5 text-sm font-medium transition ${
                  location.pathname === '/'
                    ? 'bg-[#1E3A8A] text-white'
                    : 'text-slate-300 hover:bg-slate-800 hover:text-white'
                }`}
              >
                Chat
              </Link>
              {user.role === 'admin' && (
                <Link
                  to="/admin"
                  className={`rounded-md px-3 py-1.5 text-sm font-medium transition ${
                    location.pathname.startsWith('/admin')
                      ? 'bg-[#1E3A8A] text-white'
                      : 'text-slate-300 hover:bg-slate-800 hover:text-white'
                  }`}
                >
                  Admin
                </Link>
              )}
            </nav>
          )}
        </div>

        {user && (
          <div className="flex items-center gap-3">
            <div className="hidden text-right sm:block">
              <div className="text-sm font-medium text-slate-100">{user.name}</div>
              <div className="flex items-center justify-end gap-1.5 text-xs text-slate-400">
                <span className="rounded bg-[#1E3A8A]/70 px-1.5 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-blue-100">
                  {user.role}
                </span>
                {user.packages.length > 0 && (
                  <span className="rounded bg-amber-400/15 px-1.5 py-0.5 text-[11px] font-medium text-[#FBBF24]">
                    {user.packages.join(', ')}
                  </span>
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={logout}
              className="rounded-md border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:border-slate-500 hover:bg-slate-800"
            >
              Sign out
            </button>
          </div>
        )}
      </div>
    </header>
  );
}
