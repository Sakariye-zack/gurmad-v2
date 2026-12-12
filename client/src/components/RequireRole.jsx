import React from 'react';
import { Navigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext.jsx';

// Route guard: a signed-in user whose role is not listed is sent away
// instead of seeing a page whose every call the server would refuse. The
// server remains the enforced boundary; this only removes dead screens.
export default function RequireRole({ roles, to = '/', children }) {
  const { user } = useAuth();
  const role = (user?.role || '').toLowerCase();
  if (!user) return null;
  if (!roles.map((r) => r.toLowerCase()).includes(role)) return <Navigate to={to} replace />;
  return children;
}
