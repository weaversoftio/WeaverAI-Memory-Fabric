import { useCallback, useEffect, useRef, useState } from 'react';
import { Navigate } from 'react-router-dom';
import { RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui';
import { usersApi } from '@/lib/api/users';
import type { PublicUser } from '@/lib/api/types';
import { feedback } from '@/lib/feedback';
import { isInstanceAdminType } from '@/services/permissions';
import { useAuthStore } from '@/stores/auth';
import './PermissionsPage.css';

export function PermissionsPage() {
  const { auth } = useAuthStore();
  if (!auth) return null;
  if (!auth.isAdmin) return <Navigate to="/" replace />;
  return <Directory key={auth.instance_id + '/' + auth.user_id} self={auth.user_id} />;
}

function Directory({ self }: { self: string }) {
  const [users, setUsers] = useState<PublicUser[]>([]);
  const [query, setQuery] = useState('');
  const [admins, setAdmins] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const request = useRef(0);
  const load = useCallback(async () => {
    const id = ++request.current;
    setBusy(true);
    setError('');
    try {
      const rows = await usersApi.directory();
      if (id === request.current) setUsers(rows);
    } catch {
      if (id === request.current) {
        setUsers([]);
        setError('Unable to load accounts. Check your admin access and refresh.');
      }
    } finally {
      if (id === request.current) setBusy(false);
    }
  }, []);
  useEffect(() => {
    void load();
    return () => { request.current++; };
  }, [load]);

  async function change(user: PublicUser) {
    if (busy || user.user_id === self || !['normal', 'admin'].includes(user.user_type ?? '')) return;
    const grant = user.user_type === 'normal';
    const action = grant ? 'Grant admin' : 'Revoke admin';
    const id = request.current;
    setBusy(true);
    setNotice('');
    try {
      const ok = await feedback.confirm({
        message: action + (grant ? ' to ' : ' from ') + user.username + ' (' + user.user_id + ')?',
        description: grant
          ? 'This gives access to all teams and private assets, including the ability to grant admin rights to others.'
          : 'This removes instance-wide access. Existing team memberships and team roles remain.',
        okText: action,
      });
      if (!ok || id !== request.current) return;
      const updated = await usersApi.setAdmin(user.user_id, grant);
      if (updated.user_type !== (grant ? 'admin' : 'normal')) throw new Error();
      setNotice(user.username + (grant ? ' is now an instance admin.' : ' no longer has instance admin access.'));
      await load();
    } catch {
      await load();
      setError('Could not confirm the role change. Refresh to verify current permissions.');
    } finally {
      if (id === request.current) setBusy(false);
    }
  }

  const needle = query.trim().toLowerCase();
  const rows = users.filter(u => (!admins || isInstanceAdminType(u.user_type)) &&
    [u.username, u.user_id].some(value => value?.toLowerCase().includes(needle)));
  return <section className="permissions-panel">
    <header>
      <h2>Permissions</h2>
      <Button disabled={busy} icon={<RefreshCw size={14} />} onClick={() => { setNotice(''); void load(); }}>Refresh</Button>
    </header>
    <p>Instance admins can manage every team, access private assets and grant admin rights. Manage individual team roles in Members.</p>
    <header>
      <input type="search" aria-label="Search accounts" placeholder="Search by username or user ID"
        value={query} onChange={e => setQuery(e.target.value)} />
      <label><input type="checkbox" checked={admins} onChange={e => setAdmins(e.target.checked)} /> Admins only</label>
      <span role="status">{busy ? 'Updating…' : rows.length + ' of ' + users.length + ' accounts'}</span>
    </header>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    <div className="permissions-scroll">
      <table aria-label="Memory Fabric accounts">
        <thead><tr><th>Account</th><th>Instance role</th><th>Access</th></tr></thead>
        <tbody>{rows.map(u => {
          const root = u.user_type === 'system_admin';
          const admin = u.user_type === 'admin';
          const role = root ? 'System admin' : admin ? 'Instance admin' : u.user_type === 'normal' ? 'User' : 'Unknown';
          return <tr key={u.user_id}>
            <td><strong>{u.username}</strong>{self === u.user_id && ' (you)'}<small>{u.user_id}</small></td>
            <td>{root || admin ? <b>{role}</b> : role}</td>
            <td>{root ? 'Protected account' : self === u.user_id ? 'Your account' : role === 'Unknown' ? 'Unavailable' :
              <Button disabled={busy} type={admin ? 'default' : 'weak'} onClick={() => void change(u)}>
                {admin ? 'Revoke admin' : 'Grant admin'}
              </Button>}</td>
          </tr>;
        })}</tbody>
      </table>
    </div>
    {!busy && !error && !rows.length && <p>No matching accounts.</p>}
  </section>;
}
