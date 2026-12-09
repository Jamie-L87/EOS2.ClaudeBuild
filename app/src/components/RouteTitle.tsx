import { useEffect } from 'react';
import { Outlet, useLocation } from 'react-router-dom';

const SUFFIX = 'EOS Cloud 2';

function titleFor(pathname: string): string {
  const parts = pathname.split('/').filter(Boolean);
  if (parts.length === 0) return 'Import';
  if (parts[0] === 'orders') return parts[1] ? `Order ${decodeURIComponent(parts[1])}` : 'Orders';
  if (parts[0] === 'admin' && parts[1] === 'catalogue-access') {
    if (parts[2] === 'catalogue-groups') return 'Catalogue group';
    if (parts[2] === 'customer-groups') return 'Customer group';
    return 'Catalogue Management';
  }
  if (parts[0] === 'admin' && parts[1] === 'notifications') return 'Notification Manager';
  if (parts[0] === 'preferences') return 'Preferences';
  if (parts[0] === 'scenarios') return parts[1] ? `Scenario ${parts[1]}` : 'Scenarios';
  return SUFFIX;
}

/** Layout route: sets a per-page document.title so screen readers announce page changes. */
export default function RouteTitle() {
  const { pathname } = useLocation();
  useEffect(() => {
    const page = titleFor(pathname);
    document.title = page === SUFFIX ? SUFFIX : `${page} - ${SUFFIX}`;
  }, [pathname]);
  return <Outlet />;
}
