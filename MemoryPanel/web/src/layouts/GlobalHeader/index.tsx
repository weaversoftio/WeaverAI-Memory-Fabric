/**
 * GlobalHeader - top bar of the content column (the brand sits at the top of the sidebar)
 *
 *   Left: team switcher (TeamSwitcher)
 *   Right: usage guide + language switcher + user avatar menu (profile / my AI connection / logout)
 */
import { useState } from 'react';
import {
  Avatar,
  Button,
  Copy,
  Dropdown,
  Input,
  InputAdornment,
  Justify,
  List,
  Modal,
  Tag,
  Text,
} from '@/components/ui';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';
import { IntegrationDiagnostics } from '@/components/IntegrationDiagnostics';
import { SettingsDialog } from '@/components/SettingsDialog';
import { type TeamRole } from '@/services/useCurrentRole';
import { TeamSwitcher } from './TeamSwitcher';
import { LanguageSwitcher } from './LanguageSwitcher';
import './style.css';

export function GlobalHeader({
  isAdmin,
  userRole,
  currentUser,
  currentUserId,
  instanceName,
  onLogout,
}: {
  isAdmin: boolean;
  userRole: TeamRole | null;
  currentUser: string;
  currentUserId?: string;
  /** Name of the memory instance the user is currently logged into (from auth.instance_name), shown in "My profile" */
  instanceName?: string;
  onLogout: () => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);

  return (
    <header className="_memory-global-header">
      {/* Left: team switcher (the brand lives at the top of the sidebar) */}
      <div className="_memory-global-header-left">
        <TeamSwitcher userRole={userRole} />
      </div>

      {/* Right: sync status + language switcher + user menu */}
      <div className="_memory-global-header-right">
        {/* <span className="_memory-global-header-sync" title={t('header.sync.title')}>
        <span className="_memory-global-header-sync-dot" />
        {t('header.sync')}
      </span> */}

        {/* Usage guide: goes to the standalone onboarding page; shown as active when currently on that page */}
        <button
          type="button"
          className={`_memory-global-header-guide-btn${location.pathname === '/guide' ? ' is-active' : ''}`}
          onClick={() => navigate('/guide')}
        >
          {t('header.guide')}
        </button>

        <LanguageSwitcher />

        <Dropdown
          appearance="pure"
          button={
            <button type="button" className="_memory-global-header-user-btn">
              <span className="_memory-global-header-avatar">
                {currentUser.slice(0, 1).toUpperCase()}
              </span>
              <span className="_memory-global-header-username">{currentUser}</span>
            </button>
          }
        >
          {(close) => (
            <List type="option">
              <List.Item
                onClick={() => {
                  close();
                  setProfileOpen(true);
                }}
              >
                {t('header.profile')}
              </List.Item>
              <List.Item
                onClick={() => {
                  close();
                  setSettingsOpen(true);
                }}
              >
                {t('header.aiConnection')}
              </List.Item>
              {isAdmin && <List.Item onClick={() => { close(); setDiagnosticsOpen(true); }}>
                {t('header.diagnostics')}
              </List.Item>}
              <List.Item
                onClick={() => {
                  close();
                  onLogout();
                }}
              >
                {t('header.logout')}
              </List.Item>
            </List>
          )}
        </Dropdown>
      </div>

      {profileOpen && currentUserId && (
        <ProfileModal
          currentUser={currentUser}
          currentUserId={currentUserId}
          userRole={userRole}
          instanceName={instanceName}
          onClose={() => setProfileOpen(false)}
        />
      )}

      {isAdmin && diagnosticsOpen && <IntegrationDiagnostics onClose={() => setDiagnosticsOpen(false)} />}
      {settingsOpen && <SettingsDialog onClose={() => setSettingsOpen(false)} />}
    </header>
  );
}

// =================== Profile Modal ===================

/** TeamRole -> display text + Tag theme color */
function roleDisplay(role: TeamRole | null): { label: string; theme: 'primary' | 'default' | 'warning' } {
  if (role === 'admin') return { label: 'admin', theme: 'primary' };
  if (role === 'reviewer') return { label: 'reviewer', theme: 'warning' };
  return { label: 'member', theme: 'default' };
}

/**
 * "My profile" modal: UI kit Avatar + Justify + Text/Tag descriptive display.
 *
 * Key design points:
 *   - Header Avatar + username + role Tag on one line (Justify aligns left and right)
 *   - User ID uses InputAdornment + Copy for one-line copying, avoiding a separate block
 *   - The owning instance (if any) is grouped separately in Card.Body, to distinguish its semantics from User ID
 */
function ProfileModal({
  currentUser,
  currentUserId,
  userRole,
  instanceName,
  onClose,
}: {
  currentUser: string;
  currentUserId: string;
  userRole: TeamRole | null;
  instanceName?: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const initial = currentUser.slice(0, 1).toUpperCase();
  const role = roleDisplay(userRole);

  return (
    <Modal visible size="s" onClose={onClose} caption={t('header.profile.caption')}>
      <Modal.Body>
        {/* Header: Avatar + username + role Tag */}
        <Justify
          left={
            <div className="_memory-profile-identity">
              <Avatar
                color={currentUserId}
                text={initial}
                width={48}
                height={48}
              />
              <div className="_memory-profile-identity-meta">
                <Text theme="strong" parent="div" className="_memory-profile-identity-name">
                  {currentUser}
                </Text>
                <Text theme="weak" parent="div" className="_memory-profile-identity-id">
                  {currentUserId}
                </Text>
              </div>
            </div>
          }
          right={<Tag theme={role.theme} variant="soft">{t(`header.profile.role.${role.label}`)}</Tag>}
        />

        <div className="_memory-profile-divider" />

        {/* User ID: its own block + Copy, used by admins when inviting members */}
        <div className="_memory-profile-section">
          <Text theme="label" parent="div" className="_memory-profile-section-label">
            {t('header.profile.userId')}
          </Text>
          <InputAdornment after={<Copy text={currentUserId} />} className="_memory-profile-input-adornment">
            <Input value={currentUserId} readonly size="full" />
          </InputAdornment>
          <Text theme="weak" parent="div" className="_memory-profile-section-hint">
            {t('header.profile.userIdHint')}
          </Text>
        </div>

        {/* Username: plain-text hint, so users can check their registered name */}
        <div className="_memory-profile-section">
          <Text theme="label" parent="div" className="_memory-profile-section-label">
            {t('header.profile.username')}
          </Text>
          <Input value={currentUser} readonly size="full" />
          <Text theme="weak" parent="div" className="_memory-profile-section-hint">
            {t('header.profile.usernameHint')}
          </Text>
        </div>

        {/* Owning instance (optional) - lets multi-instance users know which one they are connected to */}
        {instanceName && (
          <div className="_memory-profile-section">
            <Text theme="label" parent="div" className="_memory-profile-section-label">
              {t('header.profile.instance')}
            </Text>
            <InputAdornment
              after={<Tag size="sm" variant="outlined">{currentUserId.split('-')[0]}</Tag>}
              className="_memory-profile-input-adornment"
            >
              <Input value={instanceName} readonly size="full" />
            </InputAdornment>
          </div>
        )}
      </Modal.Body>
      <Modal.Footer>
        <Button onClick={onClose}>{t('header.profile.close')}</Button>
      </Modal.Footer>
    </Modal>
  );
}