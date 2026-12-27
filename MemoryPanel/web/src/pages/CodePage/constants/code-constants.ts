/**
 * code-constants - constants, types and pure utility functions of the Code asset page.
 * Split out of CodeSourcesPanel.tsx.
 *
 * Generic asset types and formatShortTime have been consolidated into @/lib/asset-common; re-exported here
 * to keep the existing import paths unchanged.
 */
export type { SubView, ViewMode, StatusFilter, ScopeTab } from '@/lib/asset-common';
export { formatShortTime } from '@/lib/asset-common';

// Azure DevOps and TFS clone URLs use /_git/<repo> without a .git suffix.
export function isValidGitHttpUrl(raw: string): boolean {
  const value = raw.trim();
  if (!value.startsWith('https://') || /[\s\\?#]/.test(value)) return false;
  try {
    const url = new URL(value);
    if (!url.hostname.includes('.') || url.password) return false;
    return /\/[^/]+\.git$/i.test(url.pathname) || /\/_git\/[^/]+\/?$/i.test(url.pathname);
  } catch {
    return false;
  }
}

/**
 * Extract a readable repository name from a Git URL.
 *
 * repo_name may be empty (legacy data), and falling back to the URL would look very long.
 * Here the last two path segments are extracted as the `namespace/repo` format:
 *   https://gitlab.example.com/namespace/repo.git → namespace/repo
 *   https://github.com/org/project.git → org/project
 *   https://git.example.com/group/sub/repo.git → sub/repo
 * If there is only one path segment, return that segment directly (with the .git suffix removed).
 * On parse failure return the original URL (as a safeguard).
 */
export function formatRepoName(repoName: string, repoUrl: string): string {
  if (repoName && !repoName.startsWith('http')) return repoName;
  const url = repoName || repoUrl;
  if (!url) return '';
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname.replace(/\.git$/, '').split('/').filter(Boolean);
    if (segments.length >= 2) return `${segments[segments.length - 2]}/${segments[segments.length - 1]}`;
    if (segments.length === 1) return segments[0];
  } catch {
    // fallback
  }
  return url;
}
