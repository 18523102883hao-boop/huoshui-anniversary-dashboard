import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { HashRouter } from 'react-router-dom';
import { AuthProvider } from './context/AuthContext';
import { ToastProvider } from './components/Toast';
import { App } from './App';
import './styles/global.css';
import './styles/s4.css';
import './styles/marketing.css';
import './styles/crm-pool.css';
import './styles/ops-ui-v1.css';
import './styles/ops-modules-v1.css';
import './styles/ops-manager-reports-v1.css';
import './styles/ops-marketing-v1.css';
import './styles/ops-shell-ext-v1.css';

/**
 * 使用 HashRouter 的原因：产物以相对路径 base './' 打包，
 * 无论挂载在 /assessment/ 还是 /console/ 下，深链接刷新都不会因相对资源路径而丢样式。
 */
createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <HashRouter>
      <ToastProvider>
        <AuthProvider>
          <App />
        </AuthProvider>
      </ToastProvider>
    </HashRouter>
  </StrictMode>
);
