import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App.jsx';
// Brand typography, bundled locally (no Google Fonts requests — privacy/CSP).
// Latin subset only, only the weights the UI actually uses; @fontsource
// declares font-display: swap. Inter = interface, Poppins = headings/KPIs.
import '@fontsource/inter/latin-400.css';
import '@fontsource/inter/latin-500.css';
import '@fontsource/inter/latin-600.css';
import '@fontsource/inter/latin-700.css';
import '@fontsource/inter/latin-800.css';
import '@fontsource/poppins/latin-500.css';
import '@fontsource/poppins/latin-600.css';
import '@fontsource/poppins/latin-700.css';
import './design-system/tokens.css';
import { applyStoredTheme } from './lib/theme.js';

// Applied before the first render so a user who already chose a theme
// never sees a flash of the other one on load.
applyStoredTheme();

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
