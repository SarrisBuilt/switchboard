import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter';
import './styles.css';
import { App } from './App';

createRoot(document.getElementById('root')!).render(<App />);

// Lets Brave and Chrome offer "Install app" (a window of its own, no browser tabs).
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
