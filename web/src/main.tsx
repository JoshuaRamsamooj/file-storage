import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { AuthGate, AuthProvider } from './components/auth/AuthProvider';
import { AuthPage } from './components/auth/AuthPage';
import { PublicShare } from './components/PublicShare';
import { ToastProvider } from './components/Toasts';
import { useRoute } from './hooks/useHashLocation';
import './styles.css';

/** Public links work for everyone, signed in or not; everything else needs an account. */
function Root() {
  const [route] = useRoute();
  if (route.view === 'public') return <PublicShare token={route.token} folderId={route.folderId} />;
  return (
    <AuthGate fallback={<AuthPage />}>
      <App />
    </AuthGate>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ToastProvider>
      <AuthProvider>
        <Root />
      </AuthProvider>
    </ToastProvider>
  </StrictMode>,
);
