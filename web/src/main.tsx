import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { AuthGate, AuthProvider } from './components/auth/AuthProvider';
import { AuthPage } from './components/auth/AuthPage';
import { ToastProvider } from './components/Toasts';
import './styles.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ToastProvider>
      <AuthProvider>
        <AuthGate fallback={<AuthPage />}>
          <App />
        </AuthGate>
      </AuthProvider>
    </ToastProvider>
  </StrictMode>,
);
