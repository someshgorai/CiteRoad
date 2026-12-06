import type { ReactNode } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router';
import { AuthProvider, useAuth } from './context/AuthContext';
import { AdminPage } from './pages/AdminPage';
import { ChatPage } from './pages/ChatPage';
import { LoginPage } from './pages/LoginPage';

function LoadingScreen() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-[#0F172A]">
      <div className="flex flex-col items-center gap-3 animate-pulse">
        <img src="/citeroad-logo.svg" alt="CiteRoad" className="h-12 w-12 rounded-xl" />
        <p className="text-xs text-slate-400">Loading workspace...</p>
      </div>
    </div>
  );
}

function RequireAuthRoute({
  children,
  adminOnly = false,
}: {
  children: ReactNode;
  adminOnly?: boolean;
}) {
  const { user, loading } = useAuth();

  if (loading) {
    return <LoadingScreen />;
  }

  if (!user) {
    return <Navigate to="/login" replace />;
  }

  if (adminOnly && user.role !== 'admin') {
    return <Navigate to="/" replace />;
  }

  return <>{children}</>;
}

export function App() {
  return (
    <AuthProvider>
      <BrowserRouter>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route
            path="/"
            element={
              <RequireAuthRoute>
                <ChatPage />
              </RequireAuthRoute>
            }
          />
          <Route
            path="/admin"
            element={
              <RequireAuthRoute adminOnly>
                <AdminPage />
              </RequireAuthRoute>
            }
          />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </BrowserRouter>
    </AuthProvider>
  );
}
