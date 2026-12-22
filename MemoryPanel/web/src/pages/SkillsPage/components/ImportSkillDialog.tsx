/**
 * ImportSkillDialog - dialog for importing a Skill. Supports ZIP archives and the following import methods:
 *
 *   1. Directory import (directory)
 *      The user picks a local directory; the frontend splits its Files into a "main file" (SKILL.md,
 *      which must be in the root or under <skill-name>/) and "resource files" (everything else, keeping
 *      relative paths). It then persists everything in one v3 create call (including resources, new = v1).
 *      The browser directory picker has no UI kit component equivalent, so a native <input type="file"
 *      webkitdirectory> is kept, hidden and triggered by a UI kit Button.
 *
 *   2. Session import (session)
 *      The user pastes a conversation with this agent (the JSON input of the skill/extract endpoint,
 *      containing a messages array). The frontend only validates the JSON and overrides the
 *      identity fields with the current context IDs, then calls extractSkills. The server-side LLM
 *      summarizes the skill name / description / content from the conversation and persists it
 *      via tool calls (the same path as SkillCore.create/update), without review.
 *      Supports sync (result returned directly) and async (a returned task_id counts as accepted;
 *      the user is told the expected time and the dialog closes, with no blocking poll in the frontend - the result is
 *      deposited asynchronously into the agent's skill list, and the user can refresh manually later to see it).
 *
 * Removal note: the former "paste SKILL.md text" mode has been retired - directory import already covers
 * that scenario, and hand-written frontmatter is error-prone (missing name/description,
 * YAML syntax errors); guiding users to place SKILL.md via directory import is more reliable.
 */

import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  createSkill,
  extractSkills,
  type SkillResourcePayload,
  type ExtractParams,
} from '@/lib/api/skill-api';
import { Alert, Button, Form, Input, Modal, Segment, Select } from '@/components/ui';
import { FolderOpenIcon } from '@/components/ui/icons';
import i18n from '@/i18n';
import '../styles/import-skill-dialog.css';

type Mode = 'zip' | 'directory' | 'session';

/**
 * Read a File as base64. Used for binary/executable resources where we
 * can't safely treat bytes as utf8.
 */
async function readAsBase64(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  // Browser-side base64: chunked to avoid stack-overflow on big files.
  let bin = '';
  const arr = new Uint8Array(buf);
  const chunk = 8192;
  for (let i = 0; i < arr.length; i += chunk) {
    bin += String.fromCharCode(...arr.subarray(i, i + chunk));
  }
  return btoa(bin);
}

async function readAsUtf8(file: File): Promise<string> {
  return file.text();
}

/**
 * Heuristic: extension-based + small-size = text. The gateway already
 * enforces a 5MB cap, but we want to send big binaries as base64 not
 * as a 5MB-of-mojibake string.
 */
function looksLikeText(file: File): boolean {
  const lower = file.name.toLowerCase();
  if (/\.(md|markdown|txt|json|yaml|yml|sh|js|ts|tsx|py|go|rs|toml|html|css|csv|conf|cfg)$/.test(lower)) {
    return true;
  }
  if (file.size < 64 * 1024) return true;
  return false;
}

/**
 * Walk webkitRelativePath like "my-skill/SKILL.md" or "my-skill/files/scripts/x.sh".
 * Returns { skillName, mainFile, resources }; resource paths are
 * normalised relative to `<skill-name>/files/`.
 */
function partitionFiles(files: File[]): {
  skillName: string | null;
  mainFile: File | null;
  resources: Array<{ path: string; file: File }>;
  warning?: string;
} {
  let mainFile: File | null = null;
  let mainRelPath = '';
  for (const f of files) {
    const rel = (f.webkitRelativePath || f.name).replace(/\\/g, '/');
    const segments = rel.split('/');
    const lastSegment = segments[segments.length - 1] ?? '';
    if (lastSegment === 'SKILL.md') {
      // Prefer the shallowest SKILL.md (depth = number of segments).
      if (!mainFile || segments.length < mainRelPath.split('/').length) {
        mainFile = f;
        mainRelPath = rel;
      }
    }
  }
  if (!mainFile) {
    return {
      skillName: null,
      mainFile: null,
      resources: [],
      warning: i18n.t('importSkill.directory.warning'),
    };
  }
  const mainSegments = mainRelPath.split('/');
  const baseDir = mainSegments.slice(0, -1).join('/');
  const skillName = mainSegments.length >= 2 ? mainSegments[mainSegments.length - 2] : null;

  const resources: Array<{ path: string; file: File }> = [];
  for (const f of files) {
    if (f === mainFile) continue;
    let rel = (f.webkitRelativePath || f.name).replace(/\\/g, '/');
    if (baseDir && rel.startsWith(baseDir + '/')) {
      rel = rel.slice(baseDir.length + 1);
    }
    if (rel.startsWith('files/')) rel = rel.slice('files/'.length);
    if (!rel) continue;
    resources.push({ path: rel, file: f });
  }
  return { skillName, mainFile, resources };
}

export default function ImportSkillDialog(props: {
  onClose: () => void;
  onImported: () => void;
  /** Currently active team (skill ownership, required for create) */
  teamId: string;
  /** Import target: 'team' = team pool (default), 'fixed' = agent fixed assets. */
  target?: 'team' | 'fixed';
  /** Agent roster (for fixed-target agent selector). */
  agents?: Array<{ id: string; name: string }>;
  /** Pre-selected agent id (when target='fixed'). */
  agentId?: string;
  /** Current user ID (required by the v3 API) */
  userId: string;
}) {
  const [mode, setMode] = useState<Mode>('directory');
  const [archives, setArchives] = useState<File[]>([]);
  const [report, setReport] = useState<string[]>([]);
  const [pickedFiles, setPickedFiles] = useState<File[]>([]);
  // session-import: the user pastes the skill/extract endpoint input (containing a messages array).
  // The server-side LLM summarizes the skill name / description / content from messages by itself.
  const [sessionPayload, setSessionPayload] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [selectedAgentId, setSelectedAgentId] = useState<string>(props.agentId ?? '');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const { t } = useTranslation();

  const partition = useMemo(() => (mode === 'directory' ? partitionFiles(pickedFiles) : null), [
    mode,
    pickedFiles
  ]);

  async function submit(): Promise<void> {
    setError(null);
    setResult(null);
    setSubmitting(true);
    try {
      const agentId = props.target === 'fixed' ? (selectedAgentId || props.agentId || '') : '';
      if (props.target === 'fixed' && !agentId) {
        throw new Error(t('importSkill.error.noAgent'));
      }
      if (!props.teamId) throw new Error(t('importSkill.error.noTeam'));

      // ==== Session import: call skill/extract directly ====
      if (mode === 'session') {
        const raw = sessionPayload.trim();
        if (!raw) throw new Error(t('importSkill.error.noPayload'));
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(raw);
        } catch (e) {
          throw new Error(t('importSkill.error.jsonParse', { msg: e instanceof Error ? e.message : String(e) }));
        }
        if (!Array.isArray((parsed as { messages?: unknown }).messages)) {
          throw new Error(t('importSkill.error.noMessages'));
        }
        const msgs = (parsed as { messages: unknown[] }).messages;
        if (msgs.length === 0) {
          throw new Error(t('importSkill.error.emptyMessages'));
        }
        // The backend extract endpoint limits messages to at most 500 entries (see iWiki section 3.13),
        if (msgs.length > 500) {
          throw new Error(t('importSkill.error.tooManyMessages', { count: msgs.length }));
        }

        // Assemble the extract input. Identity fields (user_id/team_id/agent_id) are forcibly overridden with the current UI
        // context, to prevent users pasting the wrong team / forging another identity - see <security_rules> section 3.
        // space_id need not be passed explicitly: like other skill endpoints, the backend takes it from the X-Wamf-Service-Id
        // header (= panelSession.instanceId). session_id / task_id are also not passed,
        // letting the backend generate them - avoiding frontend-hardcoded "default" / "import-${Date.now()}" polluting the archive path.
        // The extract endpoint itself does not accept name/description fields (skill name and description are summarized by the LLM
        // from messages); even if the JSON carries these two fields they are not passed through to the server.
        const extractParams: ExtractParams = {
          user_id: props.userId,
          team_id: props.teamId,
          agent_id: agentId || props.userId,
          task_id: typeof parsed.task_id === 'string' && parsed.task_id ? parsed.task_id : undefined,
          session_id:
            typeof parsed.session_id === 'string' && parsed.session_id
              ? parsed.session_id
              : undefined,
          messages: parsed.messages as ExtractParams['messages'],
          reason:
            typeof parsed.reason === 'string' && parsed.reason
              ? parsed.reason
              : 'manual import from console',
          options:
            typeof parsed.options === 'object' && parsed.options !== null
              ? (parsed.options as ExtractParams['options'])
              : undefined,
        };

        // The backend extract always goes through archive -> agent queue -> worker async chain,
        // and always returns task_id (there is no sync candidates branch anymore). Once the frontend gets task_id it
        // treats it as "accepted", tells the user the expected time and closes the dialog; the result is written
        // to the skill table asynchronously by SkillCoreSink, and the user can refresh the list to see it.
        //
        // Frontend soft-timeout fallback (5s): the archive chain involves sequential file-store reads/writes (read _tasks.json ->
        // write data-xxx.jsonl -> write _tasks.json); when the file store is slow the total time easily exceeds
        // the Panel backend's 15s hard timeout (KERNEL_TIMEOUT/504), falsely reporting failure in the UI.
        // In fact the request is already queued on the server and the backend will finish the archive. So here,
        // if the backend responds within 5s use the real result; if 5s elapse with no reply, directly show the "accepted" text,
        // no longer blocking the user - the backend call keeps running at the browser fetch layer (no abort); in the worst
        // case the Panel returns 504 after 15s and our catch swallows it silently (the user has already seen success).
        const TIMEOUT_MS = 5000;
        let softTimedOut = false;
        const extractPromise = extractSkills(extractParams).catch((e) => {
          // If the soft timeout already showed the success text, silently swallow later errors here (504 etc.).
          if (softTimedOut) return null;
          throw e;
        });
        const timeoutPromise = new Promise<'timeout'>((resolve) =>
          setTimeout(() => resolve('timeout'), TIMEOUT_MS),
        );
        const raced = await Promise.race([extractPromise, timeoutPromise]);
        if (raced === 'timeout') {
          softTimedOut = true;
          setResult(t('importSkill.result.session.accepted'));
        } else if (raced) {
          setResult(t('importSkill.result.session', { taskId: raced.task_id }));
        } else {
          // Branch where extractPromise was caught as null after the soft timeout (normally unreachable here,
          // since the soft timeout already set result first), fallback to keep the text consistent.
          setResult(t('importSkill.result.session.accepted'));
        }
        setTimeout(() => props.onImported(), 1500);
        return;
      }

      // ==== Directory import: use v3 create + files/write ====
      async function upload(partition: ReturnType<typeof partitionFiles> | null) {
        if (!partition?.mainFile) {
          throw new Error(partition?.warning ?? t('importSkill.error.noMainFile'));
        }
        const rawContent = await readAsUtf8(partition.mainFile);
        const content = mode === 'zip' ? rawContent.replace(/\r\n/g, '\n') : rawContent;
        const fmMatch = content.match(/^---\n([\s\S]*?)\n---/);
        const nameMatch = fmMatch?.[1].match(/^name:\s*(.+)$/m);
        const name = nameMatch?.[1].trim().replace(/^["']|["']$/g, '') || partition.skillName || '';
        if (mode === 'zip' && !/^[a-zA-Z0-9][a-zA-Z0-9_. -]{0,127}$/.test(name)) {
          throw new Error('Invalid skill name.');
        }
        if (!name) {
          throw new Error(t('importSkill.error.noName'));
        }
        const resourceFiles: { path: string; file: File; isBinary: boolean }[] = partition.resources.map(
          ({ path, file }) => ({ path, file, isBinary: mode === 'zip' ? file.type === 'application/octet-stream' : !looksLikeText(file) }),
        );

        // Make sure content starts with `---\n` (required by the v3 frontmatter format).
        const safeContent = content.trimStart().startsWith('---') ? content : `---\nname: ${name}\n---\n\n${content}`;

        // Resource files are persisted together with create in one go (single version v1).
        // Fix: the original implementation was create(resources=[] -> v1) + files/write(-> v2) in two steps,
        // so any imported skill with resources became v2 as soon as it was persisted (version semantics were confused).
        // v3 create itself supports a resources array; merging into one call guarantees a new skill = v1.
        const resources: SkillResourcePayload[] = resourceFiles.length > 0
          ? await Promise.all(
              resourceFiles.map(async ({ path, file, isBinary }) =>
                isBinary
                  ? { path, content: await readAsBase64(file), encoding: 'base64' as const }
                  : { path, content: await readAsUtf8(file), encoding: 'utf-8' as const },
              ),
            )
          : [];

        await createSkill({
          user_id: props.userId,
          team_id: props.teamId,
          agent_id: agentId || props.userId, // v3 requires agent_id: use the selected one in fixed mode, otherwise fall back to userId
          name,
          content: safeContent,
          resources: resources.length ? resources : undefined,
        });

        return { name, resourceFiles };
      }
      if (mode === 'zip') {
        if (archives.length > 20) throw new Error('Select up to 20 archives.');
        const { skillFiles } = await import('@/lib/bounded-archive');
        const lines: string[] = [];
        const seen = new Set<string>();
        setReport([]);
        for (const file of archives) {
          try {
            if (seen.has(file.name)) {
              lines.push(file.name + ' - skipped duplicate filename');
              continue;
            }
            seen.add(file.name);
            const { name } = await upload(partitionFiles(await skillFiles(file)));
            lines.push(file.name + ' - imported ' + name);
          } catch {
            lines.push(file.name + ' - failed. Check the archive, name and access permissions.');
          } finally { setReport([...lines]); }
        }
        setArchives([]);
        return;
      }
      const { name, resourceFiles } = await upload(partition);
      setResult(t('importSkill.result.directory', { name, count: resourceFiles.length }));
      setTimeout(() => props.onImported(), 800);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  // Whether to show the "owning Agent" selector in the dialog:
  //   - only fixed-target has the notion of agent ownership
  //   - the dropdown can be rendered only if agents were passed
  const showAgentPicker = props.target === 'fixed' && !!props.agents;

  return (
    <Modal visible caption={t('importSkill.caption')} size="l" onClose={props.onClose} disableEscape={submitting}>
      <Modal.Body>
        <Alert type="info">{t('importSkill.hint')}</Alert>
      {/* Owning Agent - required. Always shown above the import methods,
              consistent with ChatMemoryPanel.ImportBlockDialog: even if the outer layer already passed agentId,
              it can be re-selected in the dialog. */}
      {showAgentPicker && (
        <Form layout="vertical" style={{ width: '100%' }}>
          <Form.Item
            label={t('importSkill.agent')}
            extra={t('importSkill.agent.extra')}
          >
            {props.agents!.length === 0 ? (
              <Alert type="warning">{t('importSkill.agent.noAgent')}</Alert>
            ) : (
              <Select
                size="full"
                value={selectedAgentId}
                onChange={setSelectedAgentId}
                placeholder={t('importSkill.agent.placeholder')}
                options={props.agents!.map((a) => ({ value: a.id, text: `${a.name} (${a.id})` }))}
              />
            )}
          </Form.Item>
        </Form>
      )}


      <Segment
        className="_memory-isd-mode-segment"
        value={mode}
        onChange={(v) => setMode(v as Mode)}
        options={[
          { value: 'zip', text: 'ZIP archives' },
          { value: 'directory', text: t('importSkill.mode.directory') },
          { value: 'session', text: t('importSkill.mode.session') },
        ]}
      />

      {mode === 'zip' && <div className="_memory-isd-label"
        onDragOver={e => e.preventDefault()}
        onDrop={e => { e.preventDefault(); if (!submitting) setArchives(Array.from(e.dataTransfer.files)); }}>
        <p>Choose or drop up to 20 trusted ZIP files, each containing one SKILL.md. Review scripts before importing.</p>
        <input type="file" multiple accept=".zip" disabled={submitting}
          onChange={e => { setArchives(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
        <p>{archives.map(file => file.name).join(', ')}</p>
        {report.map((line, i) => <div key={i}>{line}</div>)}
        {report.length > 0 && <Button disabled={submitting} onClick={props.onImported}>Done</Button>}
      </div>}
      {mode === 'directory' && (
        <div className="_memory-isd-section">
          <div className="_memory-isd-label">{t('importSkill.directory.label')}</div>
          {/*
            The directory picker has no UI kit component equivalent, so the native input is kept here as the sole exemption, hidden and
                triggered by the UI kit Button below. webkitdirectory/directory are non-standard but widely supported browser
                attributes not included in React's type definitions, so they are passed through via spread + any rather than per-attribute @ts-expect-error.
          */}
          <input
            ref={fileInputRef}
            type="file"
            multiple
            onChange={(e) => {
              const list = e.target.files;
              if (!list) return;
              setPickedFiles(Array.from(list));
            }}
            className="_memory-isd-hidden-file-input"
            {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
          />
          <Button onClick={() => fileInputRef.current?.click()}>
            <FolderOpenIcon size={14} /> {t('importSkill.directory.selectFile')}
          </Button>
          {pickedFiles.length > 0 && (
            <span className="_memory-isd-picked-count">{t('importSkill.directory.picked', { count: pickedFiles.length })}</span>
          )}
          {pickedFiles.length > 0 && partition && (
            <div className="_memory-isd-partition-box">
              <div>
                {t('importSkill.directory.mainFile')}
                {partition.mainFile ? (
                  <span className="_memory-isd-main-file">
                    {partition.mainFile.webkitRelativePath || partition.mainFile.name}
                  </span>
                ) : (
                  <span className="_memory-isd-error-text">{t('importSkill.directory.noSkillMd')}</span>
                )}
              </div>
              <div>{t('importSkill.directory.resources', { count: partition.resources.length })}</div>
              {partition.resources.length > 0 && (
                <ul className="_memory-isd-resource-list">
                  {partition.resources.map((r) => (
                    <li key={r.path}>· {r.path} ({Math.round(r.file.size / 1024)}KB)</li>
                  ))}
                </ul>
              )}
              {partition.warning && (
                <div className="_memory-isd-warning-text">{partition.warning}</div>
              )}
            </div>
          )}
        </div>
      )}

      {mode === 'session' && (
        <div className="_memory-isd-section">
          <Alert type="info">
            {t('importSkill.session.hintPrefix')}
            <span className="_memory-isd-mono-inline">messages</span>
            {t('importSkill.session.hintSuffix')}
          </Alert>
          <Form layout="vertical" style={{ width: '100%' }}>
            <Form.Item label={t('importSkill.session.label')}>
              <Input.TextArea
                size="full"
                value={sessionPayload}
                onChange={setSessionPayload}
                rows={16}
                placeholder={JSON.stringify(
                  {
                    session_id: 'demo-user-extract-demo-1',
                    task_id: 'default',
                    messages: [
                      { role: 'user', content: t('importSkill.sample.user') },
                      { role: 'assistant', content: t('importSkill.sample.assistant') },
                      { role: 'tool_call', content: t('importSkill.sample.toolCall') },
                      { role: 'tool_result', content: t('importSkill.sample.toolResult') },
                      { role: 'assistant', content: t('importSkill.sample.assistant2') },
                    ],
                  },
                  null,
                  2,
                )}
                className="_memory-isd-mono-input"
              />
            </Form.Item>
          </Form>
        </div>
      )}

      {error && <Alert type="error">{error}</Alert>}
      {result && <Alert type="success"><span className="_memory-isd-result-text">{result}</span></Alert>}
      </Modal.Body>
      <Modal.Footer>
        <Button
          type="primary"
          onClick={() => void submit()}
          disabled={
            submitting
            || (mode === 'zip' ? !archives.length : mode === 'directory' ? !partition?.mainFile : !sessionPayload.trim())
            || (props.target === 'fixed' && !selectedAgentId)
          }
          title={props.target === 'fixed' && !selectedAgentId ? t('importSkill.error.noAgentHint') : ''}
          loading={submitting}
        >
          {mode === 'session' ? t('importSkill.session.submit') : t('importSkill.submit')}
        </Button>
        <Button onClick={props.onClose} disabled={submitting}>{t('importSkill.cancel')}</Button>
      </Modal.Footer>
    </Modal>
  );
}
