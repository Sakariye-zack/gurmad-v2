import React from 'react';
import CompanyLogo from './CompanyLogo.jsx';
import { useCompanyName } from '../hooks/useSettings.js';

// Sidebar / mobile-drawer brand block. The logo file keeps its own colours and
// proportions (never recoloured or stretched); it sits on a white rounded tile
// that spans the sidebar width with a soft ring + shadow so it reads as a
// deliberate badge on both the light and the dark sidebar. Under it: the
// company name in the heading font and a small green→orange brand accent.
export default function BrandMark({ logoHeight = 40 }) {
  const { data } = useCompanyName();
  const companyName = data?.data?.company_name || 'GURMAD V2';
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'stretch', gap: '10px', minWidth: 0 }}>
      <div style={{
        background: '#ffffff',
        borderRadius: '16px',
        padding: '10px 14px',
        boxShadow: '0 0 0 1px rgba(148,163,184,0.35), 0 8px 20px -8px rgba(15,23,42,0.35)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        minHeight: `${logoHeight + 20}px`,
      }}>
        <CompanyLogo
          height={logoHeight}
          style={{ maxWidth: '100%', width: 'auto', objectFit: 'contain' }}
          fallback={<span style={{ fontFamily: 'var(--font-display)', fontWeight: 700, fontSize: '18px', color: 'var(--brand-ink, #14532D)', lineHeight: `${logoHeight}px` }}>{companyName}</span>}
        />
      </div>
      <div style={{ minWidth: 0, paddingLeft: '2px' }}>
        <div style={{
          fontFamily: 'var(--font-display)', fontWeight: 700, fontSize: '15px', letterSpacing: '-0.01em',
          color: 'var(--text)', lineHeight: 1.2, maxWidth: '100%', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
        }}>
          {companyName}
        </div>
        <div aria-hidden="true" style={{
          marginTop: '6px', height: '3px', width: '40px', borderRadius: '999px',
          background: 'linear-gradient(90deg, #3EAF2C 0%, #3EAF2C 62%, #F8A41E 62%, #F8A41E 100%)',
        }} />
      </div>
    </div>
  );
}
