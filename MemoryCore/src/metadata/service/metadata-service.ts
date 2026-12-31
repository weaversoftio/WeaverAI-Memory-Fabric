/**
 * MetadataService -- metadata business orchestration layer.
 *
 * Corresponds to design doc sections 2 / 7 / 10. Layers business constraints on top of IMetadataStore:
 *   - createAgent/createTask/createAsset validate that the team exists
 *   - createTask linkAgents validates that agents are in the same team
 *   - setAgentFixedAssets validates visibility with canBindAsset
 *   - listAgentFixedAssetsWithDetail aggregates agent + details + (optional) visibility filtering + touchUsage
 *   - checkAssetPermission lazily loads the ACL (no table lookup when role defaults cover it)
 *   - user_key generation/refresh
 *
 * Unaware of the concrete backend (SQLite / MongoDB), keeping storage switchable.
 */

import { DuplicateUserKeyError, type IMetadataStore } from "../store/interface.js";
import {
  checkPermission,
  canBindAsset,
  roleDefaultCovers,
  type PermCheckResult,
  type PermCheckLogger,
} from "./permission-checker.js";
import {
  maskUserKey, maskKeyValue, isUserKeyExpired, DEFAULT_MAX_ACTIVE_USER_KEYS,
} from "../utils/user-key.js";
import {
  lookupMemorySystemUser,
  isMemorySystemUserKey,
  toMemorySystemVerifyUser,
  type MemorySystemUserConfig,
} from "../system-user.js";
import { resolveUserId } from "./resolve-user-id.js";
import type { V3AuthContext } from "../router/auth.js";
import { DEFAULT_INSTANCE_ID, DEFAULT_AUTH_PROVIDER } from "../constants.js";
import {
  canManageUsers,
  canViewUser,
  filterVisibleUsers,
  isInstanceAdminCtx,
  isInstanceAdminUser,
  isSystemAdminUser,
  toPublicUser,
} from "./user-visibility.js";
import type {
  UserEntity,
  UserPublic,
  UserKeyEntity,
  UserKeyPublic,
  UserKeyCreated,
  TeamEntity,
  TeamMemberEntity,
  TeamMemberView,
  AgentEntity,
  TaskEntity,
  TaskAgentEntity,
  ParticipationLogEntity,
  AppendParticipationLogInput,
  ParticipationLogFilter,
  AssetEntity,
  FixedAssetBindingEntity,
  AgentFixedAssetSummary,
  AgentFixedAssetSummaryResult,
  FixedAssetTypeCounts,
  SummarizeAgentFixedAssetsParams,
  AclEntity,
  AgentShareEntity,
  CreateUserInput,
  InitAdminInput,
  InitAdminResult,
  CreateUserApiResult,
  CreateTeamInput,
  AddTeamMemberInput,
  CreateAgentInput,
  CreateTaskInput,
  CreateAssetInput,
  FixedAssetBindingInput,
  GrantAclInput,
  GrantAgentShareInput,
  AgentFilter,
  TaskFilter,
  AssetFilter,
  BatchDeleteResult,
  AssetType,
  AssetVisibility,
  AssetStatus,
  InjectionMode,
  Permission,
  UserType,
  PaginatedResult,
  PaginationParams,
  InstanceUserListFilter,
  UserListFilter,
  InstanceUpstreamConfigEntity,
  UpsertInstanceUpstreamConfigInput,
  InstanceUpstreamConfigFilter,
  UpstreamConfigType,
} from "../types.js";
import { formatListResult, paginateArray, resolvePagination, wrapPaginated, DEFAULT_PAGINATION } from "../pagination.js";
import { generateId, ID_PREFIX } from "../utils/id-generator.js";
import { buildChatMemoryAssetId, resolveChatMemoryAgentId } from "../utils/chat-memory-asset.js";

// -- Default Agent / Team constants --

const DEFAULT_TEAM_NAME = "default-team";
const DEFAULT_TEAM_DESCRIPTION = "Default team created automatically at system initialization to hold the default assistant";

const DEFAULT_AGENT_NAME = "default-agent";
const DEFAULT_AGENT_DESCRIPTION = "Default assistant for general development tasks and day-to-day collaboration.";

// The prompt concatenation format is exactly the same as the frontend's manual Agent creation:
// [card.rolePrompt, card.rulesPrompt].filter(Boolean).join('\n\n')
const DEFAULT_AGENT_ROLE_PROMPT = "";
const DEFAULT_AGENT_RULES_PROMPT = "";
const DEFAULT_AGENT_PROMPT = [DEFAULT_AGENT_ROLE_PROMPT, DEFAULT_AGENT_RULES_PROMPT]
  .filter(Boolean)
  .join("\n\n");

// metadata_json stores the split role_prompt / rules_prompt,
// consistent with the "ui" namespace format of the frontend writeAgentUiMeta / readAgentUiMeta,
// ensuring the Agent detail page shows the "role positioning prompt" and the "fixed rules prompt" separately.
const DEFAULT_AGENT_METADATA_JSON = JSON.stringify({
  ui: {
    role_prompt: DEFAULT_AGENT_ROLE_PROMPT,
    rules_prompt: DEFAULT_AGENT_RULES_PROMPT,
  },
});

/**
 * Initial visibility of an agent's memory and learned skills: team agents share what they learn with the team
 * (so members can see the agent's task output); private agents (incl. default-agent-*) keep it private.
 */
function agentAssetVisibilityFor(agent: Pick<AgentEntity, "visibility">): AssetVisibility {
  return agent.visibility === "private" ? "private" : "team";
}

/** Business validation error, with a code mappable to an HTTP status. */
export class MetadataError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "MetadataError";
  }
}

/**
 * Clear the chat_memory content of a (team, agent) (L0/L1/L2/L3 + vectors + files).
 *
 * Implemented and injected at the gateway assembly (see MetadataService.setChatMemoryContentCleaner),
 * because the content lives in IMemoryStore / StorageAdapter, not in the metadata store.
 */
export type ChatMemoryContentCleaner = (params: {
  teamId: string;
  agentId: string;
}) => Promise<void>;

/** Detect unique constraint violation (SQLite UNIQUE or MongoDB E11000) on a specific column. */
function isUniqueViolation(err: unknown, column?: string): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message;
  if (/UNIQUE constraint failed/.test(msg)) {
    return column ? msg.includes(column) : true;
  }
  if ((err as any).code === 11000) {
    if (!column) return true;
    const kp = (err as any).keyPattern;
    return kp ? column in kp : msg.includes(column);
  }
  return false;
}

export interface AgentBasicData {
  agent_id: string;
  team_id: string;
  owner_user_id: string;
  prompt: string | null;
  visibility: AssetVisibility;
  status: string;
}

export interface AgentAssetView {
  asset_id: string;
  asset_type: AssetType;
  name: string;
  description: string | null;
  status: AssetStatus;
  visibility: AssetVisibility;
  injection_mode: InjectionMode;
  priority: number;
  created_at: string;
}

export interface ListWithDetailParams {
  agent_id: string;
  apply_visibility_filter?: boolean;
  touch_usage?: boolean;
  limit?: number;
  offset?: number;
  /** Optional type filter: only return asset_types matching the list; omitted / empty array = no filtering. */
  asset_types?: Array<"skill" | "llm_wiki" | "code_graph" | "chat_memory">;
}

export interface AgentFixedAssetDetailResult {
  agent: AgentBasicData;
  items: AgentAssetView[];
  total: number;
  limit: number;
  offset: number;
}

export interface CheckPermissionParams {
  user_id?: string;
  user_key?: string;
  asset_id: string;
  action: Permission;
  agent_id?: string;
}

export interface ListAccessibleAssetsParams {
  user_id?: string;
  user_key?: string;
  team_id?: string;
  action?: Permission;
  asset_type?: AssetType;
  agent_id?: string;
  /**
   * Optional visibility allowlist, used for a second round of filtering after the permission decision.
   * E.g. `["team"]` = only return team-visible items (used by the control page's "team assets" tab);
   * not passed = return everything accessible (including one's own private).
   * Purpose: keep unneeded data from reaching the frontend in the HTTP response in the first place (security + smaller payload).
   */
  visibility?: AssetEntity["visibility"] | AssetEntity["visibility"][];
  limit?: number;
  offset?: number;
}

const FILTERED_STATUSES: AssetStatus[] = ["archived", "deprecated", "failed"];

export interface MetadataQuotaLimits {
  maxUsersPerInstance: number;
  maxTeamsPerInstance: number;
}

export const DEFAULT_METADATA_QUOTA_LIMITS: MetadataQuotaLimits = {
  maxUsersPerInstance: 500,
  maxTeamsPerInstance: 100,
};

export class MetadataService {
  private readonly quota: MetadataQuotaLimits;
  private readonly memorySystemUser?: MemorySystemUserConfig;
  private _configParams?: import("./config-param-service.js").IConfigParamService;

  /**
   * In-process LRU cache: the set of confirmed (existing in the store) chat_memory asset ids.
   *
   * A hit skips the three DB round trips of getAssetById + createAsset + addAgentFixedAsset.
   * A miss goes through the full ensure flow and is written to the cache on success. Across processes / multiple pods each maintains its own
   * LRU -- consistency is guaranteed by the store's primary-key constraint.
   *
   * Uses the Map's insertion order + evicts the oldest item when the limit is reached. It is not strict LRU (no touch),
   * but is sufficient for this "write once, hit afterwards" scenario: once confirmed to exist, an entry either keeps
   * hitting or is pushed out by newer team+agent entries and goes through the DB once more -- the cost of a cold eviction is just one
   * database query. maxSize is controlled by CHAT_MEMORY_ENSURE_CACHE_SIZE.
   */
  private readonly ensuredChatMemoryAssets = new Map<string, true>();
  private static readonly CHAT_MEMORY_ENSURE_CACHE_SIZE = 4096;

  /**
   * In-process LRU for skill asset registration: key = skill_id (i.e. asset_id).
   * Same semantics as ensuredChatMemoryAssets, short-circuiting repeated create+bind in ensureSkillAsset.
   */
  private readonly ensuredSkillAssets = new Map<string, true>();
  private static readonly SKILL_ENSURE_CACHE_SIZE = 4096;

  /** chat_memory content cleaner injected by the gateway; when not injected, archiving only deletes the asset and does not clear content. */
  private _chatMemoryContentCleaner?: ChatMemoryContentCleaner;

  constructor(
    private readonly store: IMetadataStore,
    private readonly instanceId: string = DEFAULT_INSTANCE_ID,
    private readonly logger: PermCheckLogger = { debug: () => {} },
    quotaLimits?: Partial<MetadataQuotaLimits>,
    memorySystemUser?: MemorySystemUserConfig,
  ) {
    this.quota = { ...DEFAULT_METADATA_QUOTA_LIMITS, ...quotaLimits };
    this.memorySystemUser = memorySystemUser;
  }

  get scopedInstanceId(): string {
    return this.instanceId;
  }

  get configParams(): import("./config-param-service.js").IConfigParamService {
    if (!this._configParams) {
      throw new Error("ConfigParamService not initialized. Call setConfigParamService() after store.init().");
    }
    return this._configParams;
  }

  setConfigParamService(svc: import("./config-param-service.js").IConfigParamService): void {
    this._configParams = svc;
  }

  /**
   * Inject the "chat_memory content cleaner".
   *
   * Why an optional hook rather than depending on the store directly: the metadata layer only holds IMetadataStore
   * (metadata) and cannot get IMemoryStore / StorageAdapter (L0-L3 content). When archiving
   * an Agent its memory content must be deleted too, so the gateway assembly has to inject the cleanup capability
   * -- the same pattern as setConfigParamService, keeping the dependency direction from reversing.
   *
   * When not injected archiveAgent degrades to the original behavior (only delete the asset, do not clear content), so
   * unit tests / migration scripts and other scenarios that do not assemble this hook are unaffected.
   */
  setChatMemoryContentCleaner(cleaner: ChatMemoryContentCleaner): void {
    this._chatMemoryContentCleaner = cleaner;
  }

  /** The memory static key is only for the auth/verify body and cannot be used as Header auth. */
  isConfiguredMemorySystemUserKey(userKey: string): boolean {
    return isMemorySystemUserKey(userKey, this.memorySystemUser);
  }

  private pag(input: { limit?: number; offset?: number }): PaginationParams {
    return resolvePagination(input);
  }

  private async allAclRecords(assetId: string): Promise<AclEntity[]> {
    const out: AclEntity[] = [];
    let offset = 0;
    const limit = 100;
    while (true) {
      const page = await this.store.listAclByAsset(assetId, { limit, offset });
      out.push(...page.items);
      if (offset + page.items.length >= page.total) break;
      offset += limit;
    }
    return out;
  }

  /** internal: list users by instance with pagination (including system_admin, not redacted). */
  async listUsersByInstance(
    instanceId: string,
    pagination: PaginationParams,
    filter?: InstanceUserListFilter,
  ): Promise<PaginatedResult<UserEntity>> {
    void instanceId;
    const page = await this.store.listUsers(pagination, filter);
    return formatListResult(page, pagination);
  }

  /** Validate that the user exists, otherwise throw not_found. */
  private async requireUser(userId: string): Promise<UserEntity> {
    const user = await this.getUserById(userId);
    if (!user) throw new MetadataError("user_not_found", `user not found: ${userId}`);
    return user;
  }

  get rawStore(): IMetadataStore {
    return this.store;
  }

  private async assertUserQuota(): Promise<void> {
    const count = await this.store.countUsers();
    const limit = this._configParams
      ? await this._configParams.getEffectiveInt("quota", "max_users_per_instance")
      : this.quota.maxUsersPerInstance;
    if (count >= limit) {
      throw new MetadataError(
        "user_limit_exceeded",
        `user limit ${limit} reached for instance ${this.instanceId} (current: ${count})`,
      );
    }
  }

  private async assertTeamQuota(): Promise<void> {
    const count = await this.store.countTeams();
    const limit = this._configParams
      ? await this._configParams.getEffectiveInt("quota", "max_teams_per_instance")
      : this.quota.maxTeamsPerInstance;
    if (count >= limit) {
      throw new MetadataError(
        "team_limit_exceeded",
        `team limit ${limit} reached for instance ${this.instanceId} (current: ${count})`,
      );
    }
  }

  // ============================================================
  // User (including user_key generation/refresh)
  // ============================================================
  async initAdminUser(input: InitAdminInput): Promise<InitAdminResult> {
    if ((await this.store.countUsers()) > 0) {
      throw new MetadataError("already_initialized", "system already has users; init-admin requires empty database");
    }
    if ((await this.store.countSystemAdmins()) > 0) {
      throw new MetadataError("already_initialized", "system_admin already exists");
    }

    // Core operation: create the admin user
    const created = await this.createUserWithType(
      { username: input.username, default_key_value: input.user_key },
      "system_admin",
    );

    // Auxiliary operation: automatically create the default Team and Agent (failure does not block the core flow)
    try {
      const team = await this.createTeam({
        name: DEFAULT_TEAM_NAME,
        description: DEFAULT_TEAM_DESCRIPTION,
        owner_user_id: created.user_id,
      });

      try {
        const agentName = `${DEFAULT_AGENT_NAME}-${input.username}`;
        await this.createAgent({
          team_id: team.team_id,
          owner_user_id: created.user_id,
          name: agentName,
          description: DEFAULT_AGENT_DESCRIPTION,
          prompt: DEFAULT_AGENT_PROMPT,
          metadata_json: DEFAULT_AGENT_METADATA_JSON,
          visibility: "private",
          status: "active",
        });
      } catch (err) {
        console.warn(
          `[init-admin] failed to create the default Agent, skipped (user=${created.user_id})`,
          err instanceof Error ? err.message : err,
        );
      }
    } catch (err) {
      console.warn(
        `[init-admin] failed to create the default Team, skipped (user=${created.user_id})`,
        err instanceof Error ? err.message : err,
      );
    }

    return { user_id: created.user_id, user_key: created.default_user_key };
  }

  async createNormalUser(input: CreateUserInput): Promise<CreateUserApiResult> {
    return this.createUserWithType(input, "normal");
  }

  /**
   * Only for /v3/meta/user/create-with-key: allows system_admin to explicitly specify user_key when creating an account.
   *
   * Two layers of dedup:
   *   1. Upfront getUserByKey: fail fast on the normal path, without entering a transaction
   *   2. store-level UNIQUE constraint (DuplicateUserKeyError): TOCTOU / concurrency fallback
   *
   * The router layer must first call assertCanManageUsers to authorize.
   */
  async createNormalUserWithKey(input: {
    username: string;
    user_key: string;
    /** Passed when creating an account via external auth (e.g. Enterprise SSO employee ID), used to determine whether the next login is the first time. */
    external_id?: string;
    /** External-auth system identifier (e.g. sso); same domain as external_id, falls back to local when absent. */
    auth_provider?: string;
    display_name?: string;
    email?: string;
  }): Promise<CreateUserApiResult> {
    const existing = await this.store.getUserByKey(input.user_key);
    if (existing) {
      throw new MetadataError("duplicate_user_key", "user_key already exists");
    }
    try {
      return await this.createUserWithType(
        {
          username: input.username,
          default_key_value: input.user_key,
          external_id: input.external_id,
          auth_provider: input.auth_provider,
          display_name: input.display_name,
          email: input.email,
        },
        "normal",
      );
    } catch (err) {
      if (err instanceof DuplicateUserKeyError) {
        throw new MetadataError("duplicate_user_key", "user_key already exists");
      }
      throw err;
    }
  }

  /** Fill in defaults when auth_provider / external_id are not passed (local / user_id). */
  private resolveCreateUserInput(
    input: CreateUserInput,
  ): CreateUserInput & { auth_provider: string; external_id: string } {
    // An explicit external_id = account creation via external auth: even if the caller omits auth_provider, it must land
    // in the external domain, the same domain as the read in find-by-external.
    // Otherwise it would "write into the local domain but query by the external domain", and the next login would be misjudged as the first time.
    const externalId = input.external_id?.trim();
    const authProvider = input.auth_provider?.trim() || DEFAULT_AUTH_PROVIDER;
    if (externalId) {
      return { ...input, auth_provider: authProvider, external_id: externalId };
    }
    const userId = input.user_id ?? generateId(ID_PREFIX.user);
    return { ...input, auth_provider: authProvider, user_id: userId, external_id: userId };
  }

  private async createUserWithType(input: CreateUserInput, userType: UserType): Promise<CreateUserApiResult> {
    const resolved = this.resolveCreateUserInput(input);
    await this.assertUserQuota();
    const user = await this.store.createUser({
      ...resolved,
      password: null,
      user_type: userType,
    });
    const defaultKey = await this.store.getDefaultUserKey(user.user_id);
    if (!defaultKey) {
      throw new MetadataError("internal_error", "default user key not created");
    }
    return {
      user_id: user.user_id,
      user_type: user.user_type,
      created_at: user.created_at,
      default_user_key: defaultKey.key_value,
    };
  }

  async getUserForCaller(userId: string, ctx: V3AuthContext): Promise<UserPublic> {
    const user = await this.getUserById(userId);
    if (!user || !canViewUser(user, ctx)) {
      throw new MetadataError("user_not_found", `user not found: ${userId}`);
    }
    return toPublicUser(user, ctx);
  }

  async getUserById(userId: string): Promise<UserEntity | null> {
    return this.store.getUserById(userId);
  }

  /**
   * Promote a user to instance admin or demote back to normal.
   * Instance admins only; system_admin (the bootstrap account) is never changed, and callers cannot change themselves
   * (prevents an admin from accidentally locking themselves out).
   */
  async setUserTypeForCaller(
    userId: string,
    userType: Exclude<UserType, "system_admin">,
    ctx: V3AuthContext,
  ): Promise<UserPublic> {
    if (!isInstanceAdminCtx(ctx)) {
      throw new MetadataError("permission_denied", "only admins can change user roles");
    }
    if (userId === ctx.userId) {
      throw new MetadataError("permission_denied", "cannot change your own admin role");
    }
    const target = await this.requireUser(userId);
    if (isSystemAdminUser(target)) {
      throw new MetadataError("permission_denied", "the bootstrap system admin cannot be changed");
    }
    const updated = await this.store.setUserType(userId, userType);
    if (!updated) throw new MetadataError("user_not_found", `user not found: ${userId}`);
    return toPublicUser(updated, ctx);
  }

  private async isInstanceAdminUserId(userId: string): Promise<boolean> {
    const user = await this.store.getUserById(userId);
    return !!user && isInstanceAdminUser(user);
  }

  async getUserByKey(userKey: string): Promise<UserEntity | null> {
    return this.store.getUserByKey(userKey);
  }

  async getUserByExternalId(authProvider: string, externalId: string): Promise<UserEntity | null> {
    return this.store.getUserByExternalId(authProvider, externalId);
  }

  /**
   * After external-auth (e.g. Enterprise SSO) login, determine whether it is the first time: reverse-lookup the user by (auth_provider, external_id).
   *
   * Reuses the existing meta_users.external_id field in core (introduced by origin, originally for Taihu OAuth2's
   * sub / employee ID, with semantics consistent with this requirement), without creating a new association table.
   *
   * Note: for accounts without a bound external identity, external_id is filled with user_id as a fallback by resolveCreateUserInput
   * (`usr-xxx`), which differs from the employee-ID format and therefore will not be hit by mistake.
   */
  async findUserByExternalId(
    externalId: string,
    authProvider?: string,
  ): Promise<UserEntity | null> {
    const provider = authProvider?.trim() || DEFAULT_AUTH_PROVIDER;
    return this.store.getUserByExternalId(provider, externalId);
  }

  /**
   * Bind the external-auth unique identifier to an **existing** account (existing accounts onboarding to external auth).
   *
   * Only writes external_id and **does not change auth_provider** -- existing accounts originally log in with user_key,
   * and after binding can still log in with the original user_key; external auth just adds one more entry.
   *
   * Conflict: throws when that external_id is already bound to **another** user, avoiding one external identity mapping to multiple accounts.
   * Idempotent: binding the same external_id to the same user repeatedly returns directly.
   */
  async bindExternalIdToUser(
    userId: string,
    externalId: string,
    authProvider?: string,
    displayName?: string,
  ): Promise<UserEntity> {
    const provider = authProvider?.trim() || DEFAULT_AUTH_PROVIDER;
    // First confirm the target account exists, to avoid binding an external identity to a non-existent user.
    const user = await this.requireUser(userId);

    const existing = await this.store.getUserByExternalId(provider, externalId);
    if (existing && existing.user_id !== userId) {
      throw new MetadataError(
        "external_id_already_bound",
        `external_id is already bound to another user: ${existing.user_id}`,
      );
    }

    // Before binding, remove the possible accidental collision of the "unbound placeholder external_id" (= user_id):
    // if the target account is holding the placeholder value and the external_id to bind happens to equal it (extreme case),
    // the existing check above would hit itself and return early, so a write is always performed.
    const patch: Partial<UserEntity> = {
      external_id: externalId,
      auth_provider: provider,
    };
    // The display name is only written when "it has a value and the target account's current one is empty":
    // it does not overwrite manually changed names, nor write the IdP's empty value over an existing name.
    const incomingName = displayName?.trim();
    if (incomingName && !user.display_name) patch.display_name = incomingName;

    if (existing && existing.user_id === userId && !patch.display_name) return user;

    const updated = await this.store.updateUser(userId, patch);
    if (!updated) throw new MetadataError("user_not_found", `user not found: ${userId}`);
    return updated;
  }

  async deleteUsersForCaller(userIds: string[], ctx: V3AuthContext): Promise<BatchDeleteResult> {
    if (!canManageUsers(ctx)) {
      throw new MetadataError("permission_denied", "user management requires system admin");
    }
    let deletingSystemAdmins = 0;
    for (const id of userIds) {
      const u = await this.getUserById(id);
      if (u && isSystemAdminUser(u)) deletingSystemAdmins++;
    }
    const totalAdmins = await this.store.countSystemAdmins();
    if (totalAdmins > 0 && totalAdmins - deletingSystemAdmins < 1) {
      throw new MetadataError("last_system_admin", "cannot delete the last system_admin user");
    }
    return this.deleteUsers(userIds);
  }

  async deleteUsers(userIds: string[]): Promise<BatchDeleteResult> {
    return this.store.deleteUsers(userIds);
  }

  async listUsersForCaller(
    input: { team_id?: string; include_bootstrap?: boolean } & UserListFilter,
    ctx: V3AuthContext,
    pagination: PaginationParams,
  ): Promise<PaginatedResult<UserPublic>> {
    const filtersPresent = !!(input.user_ids?.length || input.username);
    const storeFilter = this.buildUserListStoreFilter(input);

    if (!input.team_id) {
      if (!isInstanceAdminCtx(ctx)) {
        throw new MetadataError("missing_team_id", "team_id is required for non-system-admin callers");
      }
      const page = await this.store.listUsers(pagination, storeFilter);
      // Only the instance-wide admin directory may opt into the protected account.
      const items = input.include_bootstrap
        ? page.items.map(user => ({ ...toPublicUser(user, ctx), user_type: user.user_type }))
        : filterVisibleUsers(page.items, ctx);
      return formatListResult({ items, total: page.total }, pagination);
    }

    const teamId = input.team_id;

    if (isInstanceAdminCtx(ctx)) {
      const page = await this.store.listUsersByTeam(teamId, pagination, storeFilter);
      const items = filterVisibleUsers(page.items, ctx);
      return formatListResult({ items, total: page.total }, pagination);
    }

    if (!ctx.userId) {
      throw new MetadataError("permission_denied", "authentication required");
    }

    const member = await this.store.getTeamMember(teamId, ctx.userId);
    if (!member || member.status !== "active") {
      throw new MetadataError("permission_denied", "not a team member");
    }

    const isTeamAdmin = member.role === "admin";
    if (isTeamAdmin) {
      const page = await this.store.listUsersByTeam(teamId, pagination, storeFilter);
      const items = filterVisibleUsers(page.items, ctx, { allowTeamPeers: true });
      return formatListResult({ items, total: page.total }, pagination);
    }

    if (filtersPresent) {
      throw new MetadataError("filter_not_allowed", "filters are not allowed for normal team members");
    }

    const self = await this.store.getUserById(ctx.userId);
    if (!self) {
      throw new MetadataError("user_not_found", `user not found: ${ctx.userId}`);
    }
    const visible = filterVisibleUsers([self], ctx);
    if (pagination.offset > 0) {
      return wrapPaginated([], 1, pagination);
    }
    return wrapPaginated(visible, 1, pagination);
  }

  private buildUserListStoreFilter(input: UserListFilter): InstanceUserListFilter | undefined {
    const filter: InstanceUserListFilter = {};
    if (input.user_ids?.length) filter.user_ids = input.user_ids;
    if (input.username) filter.username = input.username;
    return Object.keys(filter).length ? filter : undefined;
  }

  /** @deprecated Use listUsersForCaller */
  async listUsersByTeamForCaller(
    teamId: string,
    ctx: V3AuthContext,
    pagination: PaginationParams,
  ): Promise<PaginatedResult<UserPublic>> {
    return this.listUsersForCaller({ team_id: teamId }, ctx, pagination);
  }

  async listUsersByTeam(teamId: string, pagination: PaginationParams = DEFAULT_PAGINATION): Promise<PaginatedResult<UserEntity>> {
    const page = await this.store.listUsersByTeam(teamId, pagination);
    return formatListResult(page, pagination);
  }

  assertCanManageUsers(ctx: V3AuthContext): void {
    if (!canManageUsers(ctx)) {
      throw new MetadataError("permission_denied", "user management requires system admin");
    }
  }

  canManageUserScope(userId: string, ctx: V3AuthContext): boolean {
    return ctx.isAdmin || ctx.isSystemAdmin || ctx.userId === userId;
  }

  assertUserScope(userId: string, callerUserId?: string, isAdmin = false, isSystemAdmin = false): void {
    if (isAdmin || isSystemAdmin || userId === callerUserId) return;
    throw new MetadataError("permission_denied", "cannot access another user's keys");
  }

  assertCallerIsOwner(targetUserId: string, callerId: string): void {
    if (targetUserId !== callerId) {
      throw new MetadataError("permission_denied", "user_id does not match caller");
    }
  }

  async verifyAuthForCaller(userKey: string, ctx: V3AuthContext): Promise<{ valid: boolean; user: UserPublic | null }> {
    const user = await this.verifyAuth(userKey);
    if (!user) return { valid: false, user: null };
    const visibilityCtx: V3AuthContext = ctx.userId
      ? ctx
      : {
          token: userKey,
          userId: user.user_id,
          isAdmin: false,
          isSystemAdmin: user.user_type === "system_admin",
          isInstanceAdmin: isInstanceAdminUser(user),
        };
    if (!canViewUser(user, visibilityCtx)) {
      return { valid: true, user: null };
    }
    if (this.memorySystemUser && user.user_id === this.memorySystemUser.userId) {
      return {
        valid: true,
        user: {
          user_id: user.user_id,
          user_type: user.user_type,
          username: user.username,
          created_at: user.created_at,
        },
      };
    }
    return { valid: true, user: toPublicUser(user, visibilityCtx) };
  }

  /** Validate user_key and return the corresponding user (returns null if invalid). */
  async verifyAuth(userKey: string): Promise<UserEntity | null> {
    if (!userKey) return null;
    const configured = lookupMemorySystemUser(userKey, this.instanceId, this.memorySystemUser);
    if (configured) return configured;
    return this.store.getUserByKey(userKey);
  }

  toPublicUserKey(entity: UserKeyEntity): UserKeyPublic {
    return {
      key_id: entity.key_id,
      user_id: entity.user_id,
      key_prefix: maskUserKey(entity.key_value),
      name: entity.name ?? null,
      status: entity.status,
      is_default: entity.is_default,
      last_used_at: entity.last_used_at ?? null,
      expires_at: entity.expires_at ?? null,
      created_at: entity.created_at,
      revoked_at: entity.revoked_at ?? null,
    };
  }

  async createUserKey(
    userId: string,
    input: { name?: string | null; expires_at?: string | null },
  ): Promise<UserKeyCreated> {
    await this.requireUser(userId);

    const active = await this.store.countActiveUserKeys(userId);
    if (active >= this.maxActiveUserKeys) {
      throw new MetadataError("key_limit_exceeded", `active user key limit ${this.maxActiveUserKeys} reached`);
    }

    const entity = await this.store.createUserKey({
      user_id: userId,
      name: input.name,
      expires_at: input.expires_at,
      is_default: false,
    });
    return { ...this.toPublicUserKey(entity), key_value: entity.key_value };
  }

  async listUserKeys(userId: string, pagination: PaginationParams = DEFAULT_PAGINATION): Promise<PaginatedResult<UserKeyPublic>> {
    await this.requireUser(userId);
    const page = await this.store.listUserKeys(userId, pagination);
    const items = page.items.map((k) => this.toPublicUserKey(k));
    return formatListResult({ items, total: page.total }, pagination);
  }

  async getUserKey(keyId: string): Promise<UserKeyPublic> {
    const entity = await this.store.getUserKeyById(keyId);
    if (!entity) throw new MetadataError("user_key_not_found", `user key not found: ${keyId}`);
    return this.toPublicUserKey(entity);
  }

  /** Validate that the caller may access the key (self, system_admin or bootstrap), returning redacted details. */
  async getUserKeyForCaller(
    keyId: string,
    callerUserId?: string,
    isAdmin = false,
    isSystemAdmin = false,
  ): Promise<UserKeyPublic> {
    const entity = await this.store.getUserKeyById(keyId);
    if (!entity) throw new MetadataError("user_key_not_found", `user key not found: ${keyId}`);
    const owner = await this.getUserById(entity.user_id);
    if (!owner) {
      throw new MetadataError("user_key_not_found", `user key not found: ${keyId}`);
    }
    if (!isAdmin && !isSystemAdmin && entity.user_id !== callerUserId) {
      throw new MetadataError("permission_denied", "cannot access another user's key");
    }
    if (isSystemAdminUser(owner) && !isAdmin && callerUserId !== owner.user_id) {
      throw new MetadataError("user_key_not_found", `user key not found: ${keyId}`);
    }
    return this.toPublicUserKey(entity);
  }

  async revokeUserKey(keyId: string): Promise<void> {
    const entity = await this.store.getUserKeyById(keyId);
    if (!entity) throw new MetadataError("user_key_not_found", `user key not found: ${keyId}`);
    if (!(await this.getUserById(entity.user_id))) {
      throw new MetadataError("user_key_not_found", `user key not found: ${keyId}`);
    }

    const active = await this.store.countActiveUserKeys(entity.user_id);
    if (active <= 1) {
      throw new MetadataError("last_key_cannot_revoke", "cannot revoke the last active user key");
    }

    console.info(
      `[META] revokeUserKey: user_id=${entity.user_id} key_id=${entity.key_id} key_prefix=${maskUserKey(entity.key_value)}`,
    );
    await this.store.revokeUserKey(keyId, { promoteNextDefault: true });
  }

  async updateUserKey(
    keyId: string,
    patch: { name?: string | null; expires_at?: string | null },
  ): Promise<UserKeyPublic> {
    const existing = await this.store.getUserKeyById(keyId);
    if (!existing) throw new MetadataError("user_key_not_found", `user key not found: ${keyId}`);
    if (!(await this.getUserById(existing.user_id))) {
      throw new MetadataError("user_key_not_found", `user key not found: ${keyId}`);
    }

    const updated = await this.store.updateUserKey(keyId, patch);
    if (!updated) throw new MetadataError("user_key_not_found", `user key not found: ${keyId}`);
    return this.toPublicUserKey(updated);
  }

  private get maxActiveUserKeys(): number {
    const fromEnv = Number(process.env.WAMF_USER_KEY_MAX_ACTIVE);
    return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : DEFAULT_MAX_ACTIVE_USER_KEYS;
  }

  // ============================================================
  // Team
  // ============================================================
  async createTeam(input: CreateTeamInput): Promise<TeamEntity> {
    await this.assertTeamQuota();
    return this.store.createTeam(input);
  }

  async getTeamById(teamId: string): Promise<TeamEntity | null> {
    return this.store.getTeamById(teamId);
  }

  async updateTeam(teamId: string, patch: Partial<TeamEntity>): Promise<TeamEntity> {
    if (!(await this.getTeamById(teamId))) throw new MetadataError("team_not_found", `team not found: ${teamId}`);
    const updated = await this.store.updateTeam(teamId, patch);
    if (!updated) throw new MetadataError("team_not_found", `team not found: ${teamId}`);
    return updated;
  }

  async deleteTeams(teamIds: string[]): Promise<BatchDeleteResult> {
    return this.store.deleteTeams(teamIds);
  }

  async listTeamsByUser(userId: string, pagination: PaginationParams = DEFAULT_PAGINATION, filter?: { name?: string }): Promise<PaginatedResult<TeamEntity>> {
    const page = await this.store.listTeamsByUser(userId, pagination, filter);
    const items = page.items;
    return formatListResult({ items, total: page.total }, pagination);
  }

  /**
   * team/list from the caller's perspective:
   *   - non-admins only ever get their own teams (a user_id/user_key for someone else is rejected);
   *   - instance admins may list any user's teams, or every team with all=true.
   */
  async listTeamsForCaller(
    input: { user_id?: string; user_key?: string; name?: string; all?: boolean },
    ctx: V3AuthContext,
    pagination: PaginationParams = DEFAULT_PAGINATION,
  ): Promise<PaginatedResult<TeamEntity>> {
    const filter = input.name ? { name: input.name } : undefined;
    const admin = isInstanceAdminCtx(ctx);
    if (input.all) {
      if (!admin) throw new MetadataError("permission_denied", "listing all teams requires admin");
      const page = await this.store.listTeams(pagination, filter);
      return formatListResult(page, pagination);
    }
    const userId = input.user_id || input.user_key
      ? await resolveUserId(this, input)
      : this.requireCallerId(ctx);
    if (!admin && userId !== ctx.userId) {
      throw new MetadataError("permission_denied", "cannot list another user's teams");
    }
    return this.listTeamsByUser(userId, pagination, filter);
  }

  // ============================================================
  // TeamMember
  // ============================================================
  async addTeamMember(input: AddTeamMemberInput): Promise<TeamMemberEntity> {
    const team = await this.getTeamById(input.team_id);
    if (!team) throw new MetadataError("team_not_found", `team not found: ${input.team_id}`);
    const reqRole = input.role ?? "member";
    // owner is fixed to admin by createTeam; downgrading via add upsert is forbidden, otherwise there would be
    // "still the owner but role != admin" -- the panel treats them as admin while team-member/add returns 403.
    if (input.user_id === team.owner_user_id && reqRole !== "admin") {
      throw new MetadataError("permission_denied", "cannot demote team owner");
    }
    const existing = await this.store.getTeamMember(input.team_id, input.user_id);
    if (existing?.status === "active" && existing.role === reqRole) {
      throw new MetadataError(
        "member_already_exists",
        `member already exists: ${input.team_id}/${input.user_id}`,
      );
    }

    // Core operation: add the user to the Team
    const result = await this.store.addTeamMember({ ...input, role: reqRole });

    return result;
  }

  async removeTeamMember(teamId: string, userId: string): Promise<void> {
    await this.store.removeTeamMember(teamId, userId);
  }

  async listTeamMembers(teamId: string, pagination: PaginationParams = DEFAULT_PAGINATION): Promise<PaginatedResult<TeamMemberEntity>> {
    const page = await this.store.listTeamMembers(teamId, pagination);
    return formatListResult(page, pagination);
  }

  async getTeamMember(teamId: string, userId: string): Promise<TeamMemberEntity | null> {
    return this.store.getTeamMember(teamId, userId);
  }

  // ============================================================
  // Agent (validate that the team exists)
  // ============================================================
  async createAgent(input: CreateAgentInput): Promise<AgentEntity> {
    await this.assertTeamExists(input.team_id);
    const agent = await this.store.createAgent(input);
    // Outside the same transaction boundary as agent creation, immediately mint the agent's chat_memory asset +
    // bind it to fixed_assets. Avoids Bug 2: when the first conversation triggers, the asset does not exist yet ->
    // the first session prewarm of profile-memory-injector falls back to tools-only,
    // and under the session_init cache policy L3 can never be read within that session.
    //
    // Idempotent: ensureChatMemoryAsset internally no-ops for an existing asset / existing binding.
    // Non-fatal on failure: the agent was created successfully and chat_memory is just "prepared earlier";
    // even if this fails, the /conversation/add path will retry ensure, so only a warn is logged here.
    try {
      await this.ensureChatMemoryAsset({
        team_id: agent.team_id,
        agent_id: agent.agent_id,
      });
    } catch (err) {
      // There is no dedicated warn logger here (the service layer only has PermCheckLogger.debug),
      // so console.warn is used, consistent with the similar catch in v2-router.handleConversationAdd.
      console.warn(
        `[META] createAgent: ensureChatMemoryAsset failed (agent=${agent.agent_id} team=${agent.team_id}): ` +
        (err instanceof Error ? err.message : String(err)),
      );
    }
    return agent;
  }

  async getAgentById(agentId: string): Promise<AgentEntity | null> {
    return this.store.getAgentById(agentId);
  }

  async updateAgent(agentId: string, patch: Partial<AgentEntity>): Promise<AgentEntity> {
    const existing = await this.getAgentById(agentId);
    if (!existing) throw new MetadataError("agent_not_found", `agent not found: ${agentId}`);
    // Protect legacy skills before sharing a formerly private agent, too.
    if (patch.visibility && (existing.visibility === "private" || patch.visibility === "private")) {
      for (let offset = 0; ; offset += 100) {
        const page = await this.store.listAssetsByTeam(existing.team_id, { limit: 100, offset },
          { asset_type: "skill", owner_user_id: existing.owner_user_id });
        for (const asset of page.items) await this.enforceSkillPrivacy(asset, agentId);
        if (!page.items.length || offset + page.items.length >= page.total) break;
      }
    }
    const updated = await this.store.updateAgent(agentId, patch);
    if (!updated) throw new MetadataError("agent_not_found", `agent not found: ${agentId}`);
    // The agent's own memory follows the agent: a team agent's learnings are readable by the team,
    // a private agent's stay with its owner.
    if (patch.visibility && patch.visibility !== existing.visibility) {
      const memoryAssetId = buildChatMemoryAssetId(updated.team_id, updated.agent_id);
      if (await this.getAssetById(memoryAssetId)) {
        await this.store.updateAsset(memoryAssetId, { visibility: agentAssetVisibilityFor(updated) });
      }
    }
    return updated;
  }

  async deleteAgents(agentIds: string[]): Promise<BatchDeleteResult> {
    return this.store.deleteAgents(agentIds);
  }

  async listAgentsByTeam(
    teamId: string,
    pagination: PaginationParams = DEFAULT_PAGINATION,
    filter?: AgentFilter,
    options?: { includeShared?: boolean; viewerUserId?: string },
  ): Promise<PaginatedResult<AgentEntity>> {
    const page = await this.store.listAgentsByTeam(teamId, pagination, filter, options);
    const items = page.items;
    return formatListResult({ items, total: page.total }, pagination);
  }

  async listAgentsByOwner(
    userId: string,
    pagination: PaginationParams = DEFAULT_PAGINATION,
    filter?: AgentFilter,
  ): Promise<PaginatedResult<AgentEntity>> {
    const page = await this.store.listAgentsByOwner(userId, pagination, filter);
    const items = page.items;
    return formatListResult({ items, total: page.total }, pagination);
  }

  /**
   * Archive (soft-close) an agent.
   *
   * The order is critical -- **clear content first, then delete the asset**:
   *   1. status → inactive
   *   2. Clear this agent's chat_memory content (L0/L1/L2/L3 + vectors + files)
   *   3. Delete its own chat_memory asset record (and cascade-clear the borrowed bindings of other agents)
   *
   * If the order were reversed (delete the asset first, then clear content), once the asset record is gone,
   * (team, agent) can no longer be located from asset_id, and the content would become **permanently unreachable orphan data**
   * left in the database -- which is exactly the problem this fix addresses.
   *
   * When content cleanup fails, **abort archiving** and throw upward: better to have the caller retry than to leave the
   * inconsistent state of "asset deleted, content still there". When no cleaner is injected (unit tests / migration
   * scripts), step 2 is skipped, degrading to the original behavior.
   */
  async archiveAgent(agentId: string): Promise<AgentEntity> {
    const existing = await this.getAgentById(agentId);
    if (!existing) throw new MetadataError("agent_not_found", `agent not found: ${agentId}`);
    const archived = await this.updateAgent(agentId, { status: "inactive" });

    if (this._chatMemoryContentCleaner) {
      await this._chatMemoryContentCleaner({
        teamId: existing.team_id,
        agentId: existing.agent_id,
      });
    }

    const selfMemoryAssetId = buildChatMemoryAssetId(existing.team_id, existing.agent_id);
    await this.store.deleteAssets([selfMemoryAssetId]);
    return archived;
  }

  // ============================================================
  // Task (validate that the team exists + linked agents are in the same team)
  // ============================================================
  async createTask(input: CreateTaskInput): Promise<TaskEntity> {
    await this.assertTeamExists(input.team_id);
    for (const link of input.linked_agents ?? []) {
      const agent = await this.getAgentById(link.agent_id);
      if (!agent) {
        throw new MetadataError("agent_not_found", `agent not found: ${link.agent_id}`);
      }
      if (agent.team_id !== input.team_id) {
        throw new MetadataError(
          "agent_team_mismatch",
          `agent ${link.agent_id} not in team ${input.team_id}`,
        );
      }
    }
    return this.store.createTask(input);
  }

  async getTaskById(taskId: string): Promise<TaskEntity | null> {
    return this.store.getTaskById(taskId);
  }

  async updateTask(taskId: string, patch: Partial<TaskEntity>): Promise<TaskEntity> {
    if (!(await this.getTaskById(taskId))) throw new MetadataError("task_not_found", `task not found: ${taskId}`);
    const updated = await this.store.updateTask(taskId, patch);
    if (!updated) throw new MetadataError("task_not_found", `task not found: ${taskId}`);
    return updated;
  }

  async deleteTasks(taskIds: string[]): Promise<BatchDeleteResult> {
    return this.store.deleteTasks(taskIds);
  }

  async listTasksByTeam(
    teamId: string,
    pagination: PaginationParams = DEFAULT_PAGINATION,
    filter?: TaskFilter,
  ): Promise<PaginatedResult<TaskEntity>> {
    const page = await this.store.listTasksByTeam(teamId, pagination, filter);
    const items = page.items;
    return formatListResult({ items, total: page.total }, pagination);
  }

  async listTasks(filter: TaskFilter, pagination: PaginationParams = DEFAULT_PAGINATION): Promise<PaginatedResult<TaskEntity>> {
    const page = await this.store.listTasks(filter, pagination);
    const items = page.items;
    return formatListResult({ items, total: page.total }, pagination);
  }

  /** Archive (soft-close) a task: status -> completed. */
  async archiveTask(taskId: string): Promise<TaskEntity> {
    return this.updateTask(taskId, { status: "completed" });
  }

  // ============================================================
  // TaskAgent
  // ============================================================
  async linkTaskAgent(taskId: string, agentId: string, roleInTask?: string): Promise<TaskAgentEntity> {
    const task = await this.getTaskById(taskId);
    if (!task) throw new MetadataError("task_not_found", `task not found: ${taskId}`);
    const agent = await this.getAgentById(agentId);
    if (!agent) throw new MetadataError("agent_not_found", `agent not found: ${agentId}`);
    if (agent.team_id !== task.team_id) {
      throw new MetadataError("agent_team_mismatch", `agent ${agentId} not in team ${task.team_id}`);
    }
    return this.store.linkTaskAgent(taskId, agentId, roleInTask);
  }

  async unlinkTaskAgent(taskId: string, agentId: string): Promise<void> {
    if (!(await this.getTaskById(taskId))) throw new MetadataError("task_not_found", `task not found: ${taskId}`);
    await this.store.unlinkTaskAgent(taskId, agentId);
  }

  async listTaskAgents(taskId: string, pagination: PaginationParams = DEFAULT_PAGINATION): Promise<PaginatedResult<TaskAgentEntity>> {
    const page = await this.store.listTaskAgents(taskId, pagination);
    return formatListResult(page, pagination);
  }

  // ============================================================
  // ParticipationLog
  // ============================================================
  async appendParticipationLog(input: AppendParticipationLogInput): Promise<ParticipationLogEntity> {
    await this.assertParticipationContext(input.team_id, input.task_id, input.agent_id, input.user_id);
    return this.store.appendParticipationLog(input);
  }

  async listParticipationLogs(
    filter: ParticipationLogFilter,
    pagination: PaginationParams = DEFAULT_PAGINATION,
  ): Promise<PaginatedResult<ParticipationLogEntity>> {
    const page = await this.store.listParticipationLogs(filter, pagination);
    return formatListResult(page, pagination);
  }

  private async assertParticipationContext(
    teamId: string,
    taskId: string,
    agentId: string,
    userId: string,
  ): Promise<void> {
    await this.assertTeamExists(teamId);
    const task = await this.getTaskById(taskId);
    if (!task) throw new MetadataError("task_not_found", `task not found: ${taskId}`);
    if (task.team_id !== teamId) {
      throw new MetadataError("permission_denied", `task ${taskId} not in team ${teamId}`);
    }
    const agent = await this.getAgentById(agentId);
    if (!agent) throw new MetadataError("agent_not_found", `agent not found: ${agentId}`);
    // if (agent.team_id !== teamId) {
    //   throw new MetadataError("agent_team_mismatch", `agent ${agentId} not in team ${teamId}`);
    // }
    const member = await this.getTeamMember(teamId, userId);
    if (!member || member.status !== "active") {
      throw new MetadataError("member_not_found", `member not found: ${teamId}/${userId}`);
    }
    // const links = await this.store.listTaskAgents(taskId, { limit: 1000, offset: 0 });
    // if (!links.items.some((l) => l.agent_id === agentId)) {
    //   throw new MetadataError("task_agent_not_linked", `task ${taskId} not linked to agent ${agentId}`);
    // }
  }

  // ============================================================
  // Asset (main table only)
  // ============================================================
  async createAsset(input: CreateAssetInput): Promise<AssetEntity> {
    await this.assertTeamExists(input.team_id);
    return this.store.createAsset(input);
  }

  async getAssetById(assetId: string): Promise<AssetEntity | null> {
    const asset = await this.store.getAssetById(assetId);
    return asset && this.enforceSkillPrivacy(asset);
  }

  resolveSkillOwner?: (id: string, team: string) => Promise<string | null | undefined>;

  // Legacy skills lack source_ref. Bindings alone do not establish ownership.
  private async enforceSkillPrivacy(asset: AssetEntity, privatizing?: string): Promise<AssetEntity> {
    if (asset.asset_type !== "skill" || asset.source_type !== "extracted" || asset.visibility === "private") return asset;
    const origin = asset.source_ref || await this.resolveSkillOwner?.(asset.asset_id, asset.team_id);
    if (!origin) return asset;
    if (privatizing) {
      if (origin !== privatizing) return asset;
    } else {
      const agent = await this.getAgentById(origin);
      if (agent?.team_id !== asset.team_id || agent.visibility !== "private") return asset;
    }
    return await this.store.updateAsset(asset.asset_id, { visibility: "private", source_ref: origin })
      ?? { ...asset, visibility: "private" };
  }

  async updateAsset(assetId: string, patch: Partial<AssetEntity>): Promise<AssetEntity> {
    const asset = await this.getAssetById(assetId);
    if (!asset) throw new MetadataError("asset_not_found", "asset not found: " + assetId);
    if (asset.asset_type === "skill" && asset.source_type === "extracted") {
      if (patch.source_ref !== undefined && patch.source_ref !== asset.source_ref) {
        throw new MetadataError("permission_denied", "Cannot change a learned skill's original agent");
      }
      if (patch.visibility && patch.visibility !== "private") {
        const origin = asset.source_ref || await this.resolveSkillOwner?.(assetId, asset.team_id);
        if (origin && (await this.getAgentById(origin))?.visibility === "private") {
          throw new MetadataError("permission_denied", "Skills learned by a private agent must remain private");
        }
      }
    }
    const updated = await this.store.updateAsset(assetId, patch);
    if (!updated) throw new MetadataError("asset_not_found", `asset not found: ${assetId}`);
    return updated;
  }

  async deleteAssets(assetIds: string[]): Promise<BatchDeleteResult> {
    const result = await this.store.deleteAssets(assetIds);
    // Clear the ensure cache, to avoid a short-path misjudgment of "still exists" after deletion
    for (const id of result.deleted_ids) {
      this.ensuredSkillAssets.delete(id);
      this.ensuredChatMemoryAssets.delete(id);
    }
    return result;
  }

  async listAssetsByTeam(
    teamId: string,
    pagination: PaginationParams = DEFAULT_PAGINATION,
    filter?: AssetFilter,
  ): Promise<PaginatedResult<AssetEntity>> {
    const page = await this.store.listAssetsByTeam(teamId, pagination, filter);
    const items = await Promise.all(page.items.map(asset => this.enforceSkillPrivacy(asset)));
    return formatListResult({ items, total: page.total }, pagination);
  }

  /**
   * Caller-perspective read of asset/get (horizontal privilege escalation fix):
   *   - system_admin is exempt (admin-plane troubleshooting channel, same style as the isSystemAdmin special case in user/list);
   *   - the owner can always read (including archived, keeping the original admin-view behavior);
   *   - other callers go through checkAssetPermission (visibility -> ACL);
   *   - no permission returns null (the route layer maps it to 404, without leaking asset existence).
   */
  async getAssetForCaller(assetId: string, ctx: V3AuthContext): Promise<AssetEntity | null> {
    const asset = await this.getAssetById(assetId);
    if (!asset) return null;
    if (isInstanceAdminCtx(ctx)) return asset;
    if (!ctx.userId) return null;
    if (asset.owner_user_id === ctx.userId) return asset;
    const perm = await this.checkAssetPermission({ user_id: ctx.userId, asset_id: assetId, action: "read" });
    return perm.allowed ? asset : null;
  }

  /**
   * Caller-perspective read of asset/list (horizontal privilege escalation fix):
   *   - system_admin: the full admin-plane list (original listAssetsByTeam semantics kept);
   *   - team members: the owner's assets are always visible, the rest go through checkAssetPermission one by one (same-source decision as list-accessible);
   *   - non-team members / unresolved callers: an empty page (no error, to avoid leaking team information).
   * Permission filtering is done before pagination, guaranteeing an accurate total.
   */
  async listAssetsForCaller(
    params: { team_id: string } & AssetFilter & PaginationParams,
    ctx: V3AuthContext,
  ): Promise<PaginatedResult<AssetEntity>> {
    const pagination = this.pag(params);
    const { team_id, limit: _limit, offset: _offset, ...filter } = params;
    if (isInstanceAdminCtx(ctx)) {
      return this.listAssetsByTeam(team_id, pagination, filter);
    }
    if (!ctx.userId) return paginateArray([], pagination);
    const member = await this.store.getTeamMember(team_id, ctx.userId);
    if (!member || member.status !== "active") return paginateArray([], pagination);

    const result: AssetEntity[] = [];
    let offset = 0;
    const limit = 100;
    while (true) {
      const page = await this.store.listAssetsByTeam(team_id, { limit, offset }, filter);
      for (const row of page.items) {
        const asset = await this.enforceSkillPrivacy(row);
        if (filter.visibility && filter.visibility !== asset.visibility) continue;
        if (asset.owner_user_id === ctx.userId) {
          result.push(asset);
          continue;
        }
        const perm = await this.checkAssetPermission({
          user_id: ctx.userId,
          asset_id: asset.asset_id,
          action: "read",
        });
        if (perm.allowed) result.push(asset);
      }
      if (offset + page.items.length >= page.total) break;
      offset += limit;
    }
    return paginateArray(result, pagination);
  }

  async touchAssetUsage(assetId: string): Promise<void> {
    if (!(await this.getAssetById(assetId))) throw new MetadataError("asset_not_found", `asset not found: ${assetId}`);
    await this.store.touchAssetUsage(assetId);
  }

  async listAgentFixedAssets(
    agentId: string,
    pagination: PaginationParams = DEFAULT_PAGINATION,
    caller?: V3AuthContext,
    assetTypes?: AssetType[],
  ): Promise<PaginatedResult<FixedAssetBindingEntity>> {
    if (caller && !isInstanceAdminCtx(caller)) {
      const visible: FixedAssetBindingEntity[] = [];
      for (let offset = 0; ; offset += 100) {
        const page = await this.store.listAgentFixedAssets(agentId, { offset, limit: 100 }, { assetTypes });
        for (const binding of page.items) {
          if (binding.asset_type === "skill") {
            const asset = await this.getAssetById(binding.asset_id);
            if (!asset || (asset.visibility === "private" && asset.owner_user_id !== caller.userId)) continue;
          }
          visible.push(binding);
        }
        if (!page.items.length || offset + page.items.length >= page.total) break;
      }
      return paginateArray(visible, pagination);
    }
    const page = await this.store.listAgentFixedAssets(agentId, pagination, { assetTypes });
    return formatListResult(page, pagination);
  }

  /**
   * Summary of fixed-asset allocation across multiple agents. Missing agent / type is filled with 0; items order matches the request agent_ids.
   * Optional asset_id: only count rows bound to that asset (used for bound_agent_count).
   */
  async summarizeAgentFixedAssetsByAgents(
    params: SummarizeAgentFixedAssetsParams,
  ): Promise<AgentFixedAssetSummaryResult> {
    const agentIds = [...new Set(params.agent_ids.filter((id) => id.length > 0))];
    if (agentIds.length === 0) {
      return { items: [], total: 0 };
    }

    const emptyCounts = (): FixedAssetTypeCounts => ({
      skill: 0,
      code_graph: 0,
      llm_wiki: 0,
      chat_memory: 0,
    });

    const rows = await this.store.summarizeAgentFixedAssetsByAgents(agentIds, {
      assetId: params.asset_id,
    });

    const byAgent = new Map<string, FixedAssetTypeCounts>();
    const totals = new Map<string, number>();
    for (const id of agentIds) {
      byAgent.set(id, emptyCounts());
      totals.set(id, 0);
    }
    for (const row of rows) {
      const counts = byAgent.get(row.agent_id);
      if (!counts) continue;
      if (row.asset_type in counts) {
        counts[row.asset_type] = row.cnt;
      }
      totals.set(row.agent_id, (totals.get(row.agent_id) ?? 0) + row.cnt);
    }

    const items: AgentFixedAssetSummary[] = agentIds.map((agent_id) => ({
      agent_id,
      counts: byAgent.get(agent_id) ?? emptyCounts(),
      total: totals.get(agent_id) ?? 0,
    }));

    return { items, total: items.length };
  }

  // ============================================================
  // AgentFixedAsset (canBindAsset validation + detail aggregation)
  // ============================================================
  async setAgentFixedAssets(agentId: string, bindings: FixedAssetBindingInput[]): Promise<void> {
    const agent = await this.getAgentById(agentId);
    if (!agent) throw new MetadataError("agent_not_found", `agent not found: ${agentId}`);

    for (const b of bindings) {
      const asset = await this.getAssetById(b.asset_id);
      if (!asset) {
        throw new MetadataError("asset_not_found", `asset not found: ${b.asset_id}`);
      }
      if (!canBindAsset(agent, asset)) {
        throw new MetadataError(
          "asset_not_bindable",
          `asset ${b.asset_id} (visibility=${asset.visibility}) cannot bind to agent ${agentId}`,
        );
      }
    }
    await this.store.setAgentFixedAssets(agentId, bindings);
  }

  /**
   * Append one agent binding (keeping existing bindings). Used for incremental scenarios such as automatically
   * registering chat_memory assets; differs from the full replacement of setAgentFixedAssets.
   *
   * Validation: agent / asset must both be in the current instance; canBindAsset must pass.
   * Idempotent: the store layer relies on the (agent_id, asset_id) unique constraint, so repeated calls have no side effects.
   */
  async addAgentFixedAsset(agentId: string, b: FixedAssetBindingInput): Promise<void> {
    const agent = await this.getAgentById(agentId);
    if (!agent) throw new MetadataError("agent_not_found", `agent not found: ${agentId}`);
    const asset = await this.getAssetById(b.asset_id);
    if (!asset) throw new MetadataError("asset_not_found", `asset not found: ${b.asset_id}`);
    if (!canBindAsset(agent, asset)) {
      throw new MetadataError(
        "asset_not_bindable",
        `asset ${b.asset_id} (visibility=${asset.visibility}) cannot bind to agent ${agentId}`,
      );
    }
    await this.store.addAgentFixedAsset(agentId, b);
  }

  /**
   * Idempotently ensure the chat_memory asset for (team, agent) exists and is bound to the agent.
   *
   * The first call synchronously completes three things (strict order):
   *   1. createAsset({asset_type:'chat_memory', visibility:'private',
   *      owner_user_id: agent.owner_user_id})
   *   2. store.addAgentFixedAsset(agent, {asset_id, injection_mode:'summary'})
   *   3. Write into the in-process LRU cache, so later requests for the same (team, agent) short-circuit directly
   *
   * Idempotency guarantees:
   *   - asset_id = chat_memory-{team}-{agent} is stable and deterministic
   *   - meta_assets.asset_id is the primary key -> read back after a concurrent create conflict
   *   - meta_agent_fixed_assets (agent_id, asset_id) is unique -> repeated
   *     addAgentFixedAsset is absorbed as a no-op by the store layer
   *
   * Failure policy: this method **throws** (agent_not_found / team_mismatch / DB failure).
   * The caller (handleConversationAdd in v2-router) is responsible for catching + only logging a warn,
   * without blocking the main conversation write flow.
   */
  async ensureChatMemoryAsset(params: {
    team_id: string;
    agent_id: string;
  }): Promise<AssetEntity> {
    const assetId = buildChatMemoryAssetId(params.team_id, params.agent_id);

    // 1. Cache short-circuit: if already confirmed to exist, return a lightweight placeholder directly (only go back to the store if the caller needs the entity)
    //    In practice callers do not consume the return value (fire-and-forget), so on a cache hit the store is not queried again.
    if (this.ensuredChatMemoryAssets.has(assetId)) {
      const cached = await this.getAssetById(assetId);
      if (cached) return cached;
      // The cache is dirty (deleted externally) -- clear it and start over
      this.ensuredChatMemoryAssets.delete(assetId);
    }

    // 2. Get the agent, take owner + team for create + canBindAsset
    //    Fetch the agent first so that team_mismatch can be validated on any path, and the later bind
    //    needs owner_user_id as created_by.
    const agent = await this.getAgentById(params.agent_id);
    if (!agent) {
      throw new MetadataError(
        "agent_not_found",
        `cannot ensure chat_memory asset: agent ${params.agent_id} not found`,
      );
    }
    if (agent.team_id !== params.team_id) {
      throw new MetadataError(
        "team_mismatch",
        `cannot ensure chat_memory asset: agent ${params.agent_id} belongs to team ` +
        `${agent.team_id}, not ${params.team_id}`,
      );
    }

    // 3. Get or create the asset: first check whether it is already in the store (cold start / already built by another pod), otherwise create it.
    //    A primary-key conflict in createAsset = a concurrent race, fall back to reading back.
    let asset = await this.getAssetById(assetId);
    if (!asset) {
      try {
        asset = await this.createAsset({
          asset_id: assetId,
          team_id: params.team_id,
          asset_type: "chat_memory",
          name: `Memory of ${agent.name}`,
          owner_user_id: agent.owner_user_id,
          source_type: "auto",
          visibility: agentAssetVisibilityFor(agent),
          status: "active",
        });
      } catch (err) {
        const raced = await this.getAssetById(assetId);
        if (raced) {
          asset = raced;
        } else {
          throw err;
        }
      }
    }

    // 4. Whether the asset is newly created or already existed, the binding must be added **idempotently** once more.
    //    The previous attempt may have completed only create and failed at bind; bind has a UNIQUE constraint, so repeated
    //    calls have no side effects. Here the store is called directly, skipping addAgentFixedAsset's repeated validation
    //    -- we have already checked the agent / asset above.
    await this.store.addAgentFixedAsset(params.agent_id, {
      asset_id: assetId,
      asset_type: "chat_memory",
      injection_mode: "summary",
      priority: 50,
      created_by: agent.owner_user_id,
    });

    this.rememberEnsuredChatMemoryAsset(assetId);
    return asset;
  }

  /** LRU-ish record: evict the earliest written entry when the limit is reached. */
  private rememberEnsuredChatMemoryAsset(assetId: string): void {
    if (this.ensuredChatMemoryAssets.has(assetId)) return;
    if (this.ensuredChatMemoryAssets.size >= MetadataService.CHAT_MEMORY_ENSURE_CACHE_SIZE) {
      const oldest = this.ensuredChatMemoryAssets.keys().next().value;
      if (oldest !== undefined) this.ensuredChatMemoryAssets.delete(oldest);
    }
    this.ensuredChatMemoryAssets.set(assetId, true);
  }

  //  ============================================================
  //  Skill Asset -- same ensure pattern
  //  ============================================================

  /**
   * Register a skill asset and bind it to the agent. Same 5-step structure as ensureChatMemoryAsset:
   *
   *   1. LRU short-circuit (key = skill_id, i.e. asset_id)
   *   2. Look up the agent to get the owner + validate the team
   *   3. Idempotent createAsset (asset_id = skill_id)
   *   4. Idempotent addAgentFixedAsset (injection_mode = reference)
   *   5. Record into the LRU
   *
   * Idempotency guarantees:
   *   - asset_id is the external skill_id (generated by the core layer as skl-xxxx), stable and unique
   *   - meta_assets.asset_id primary key -> read back on a concurrent create conflict
   *   - meta_agent_fixed_assets (agent_id, asset_id) UNIQUE -> bind is idempotent
   *
   * Failure policy:
   *   - v1 create path (onSkillCreated context): throw to abort create,
   *     avoiding the non-self-healing state where "the skill is persisted but the frontend cannot see it"
   *   - read-time self-heal path (onSkillAccessed context): wrapped in try/catch by the caller,
   *     not affecting the skill return
   */
  async ensureSkillAsset(params: {
    skill_id: string;
    team_id: string;
    agent_id: string;
    name: string;
  }): Promise<AssetEntity> {
    const assetId = params.skill_id; // skill_id === asset_id (convention)

    // 1. LRU short-circuit
    if (this.ensuredSkillAssets.has(assetId)) {
      const cached = await this.getAssetById(assetId);
      if (cached) return cached;
      this.ensuredSkillAssets.delete(assetId);
    }

    // 2. Get the agent to take owner + validate team
    const agent = await this.getAgentById(params.agent_id);
    if (!agent) {
      throw new MetadataError(
        "agent_not_found",
        `cannot ensure skill asset: agent ${params.agent_id} not found`,
      );
    }
    if (agent.team_id !== params.team_id) {
      throw new MetadataError(
        "team_mismatch",
        `cannot ensure skill asset: agent ${params.agent_id} belongs to team ` +
        `${agent.team_id}, not ${params.team_id}`,
      );
    }

    // 3. Idempotent createAsset
    //
    let asset = await this.getAssetById(assetId);
    if (!asset) {
      try {
        asset = await this.createAsset({
          asset_id: assetId,
          team_id: params.team_id,
          asset_type: "skill",
          name: params.name,
          owner_user_id: agent.owner_user_id,
          source_type: "extracted",
          source_ref: agent.agent_id,
          visibility: agentAssetVisibilityFor(agent),
          status: "active",
        });
      } catch (err) {
        const raced = await this.getAssetById(assetId);
        if (raced) {
          asset = raced;
        } else {
          throw err;
        }
      }
    }

    // 4. Idempotent addAgentFixedAsset
    await this.store.addAgentFixedAsset(params.agent_id, {
      asset_id: assetId,
      asset_type: "skill",
      injection_mode: "reference",
      priority: 50,
      created_by: agent.owner_user_id,
    });

    this.rememberEnsuredSkillAsset(assetId);
    return asset;
  }

  /** LRU-ish record: evict the earliest written entry when the limit is reached. */
  private rememberEnsuredSkillAsset(assetId: string): void {
    if (this.ensuredSkillAssets.has(assetId)) return;
    if (this.ensuredSkillAssets.size >= MetadataService.SKILL_ENSURE_CACHE_SIZE) {
      const oldest = this.ensuredSkillAssets.keys().next().value;
      if (oldest !== undefined) this.ensuredSkillAssets.delete(oldest);
    }
    this.ensuredSkillAssets.set(assetId, true);
  }

  async listAgentFixedAssetsWithDetail(
    params: ListWithDetailParams,
    caller?: V3AuthContext,
  ): Promise<AgentFixedAssetDetailResult> {
    const agent = await this.getAgentById(params.agent_id);
    if (!agent) throw new MetadataError("agent_not_found", `agent not found: ${params.agent_id}`);

    const pagination = this.pag(params);
    const assetTypes = params.asset_types && params.asset_types.length > 0
      ? params.asset_types
      : undefined;
    const bindingPage = await this.listAgentFixedAssets(params.agent_id, pagination, caller, assetTypes);
    const items: AgentAssetView[] = [];

    for (const b of bindingPage.items) {
      const asset = await this.getAssetById(b.asset_id);
      if (!asset) continue;

      if (FILTERED_STATUSES.includes(asset.status)) continue;

      if (params.apply_visibility_filter && !canBindAsset(agent, asset)) continue;

      if (params.touch_usage) {
        await this.store.touchAssetUsage(asset.asset_id);
      }

      items.push({
        asset_id: asset.asset_id,
        asset_type: asset.asset_type,
        name: asset.name,
        description: asset.description ?? null,
        status: asset.status,
        visibility: asset.visibility,
        injection_mode: b.injection_mode,
        priority: b.priority,
        created_at: asset.created_at,
      });
    }

    return {
      agent: {
        agent_id: agent.agent_id,
        team_id: agent.team_id,
        owner_user_id: agent.owner_user_id,
        prompt: agent.prompt ?? null,
        visibility: agent.visibility,
        status: agent.status,
      },
      items,
      total: bindingPage.total,
      limit: pagination.limit,
      offset: pagination.offset,
    };
  }

  // ============================================================
  // AgentShare (cross-team)
  // ============================================================
  async grantAgentShare(input: GrantAgentShareInput): Promise<AgentShareEntity> {
    const agent = await this.getAgentById(input.agent_id);
    if (!agent) throw new MetadataError("agent_not_found", `agent not found: ${input.agent_id}`);
    if (agent.team_id === input.target_team_id) {
      throw new MetadataError("invalid_argument", "cannot share an agent to its home team");
    }
    await this.assertTeamExists(input.target_team_id);
    return this.store.grantAgentShare({
      ...input,
      home_team_id: agent.team_id,
    });
  }

  async revokeAgentShare(id: string): Promise<void> {
    const share = await this.store.getAgentShareById(id);
    if (!share) throw new MetadataError("agent_share_not_found", `agent share not found: ${id}`);
    await this.store.revokeAgentShare(id);
  }

  async listAgentSharesByAgent(
    agentId: string,
    pagination: PaginationParams = DEFAULT_PAGINATION,
  ): Promise<PaginatedResult<AgentShareEntity>> {
    if (!(await this.getAgentById(agentId))) {
      throw new MetadataError("agent_not_found", `agent not found: ${agentId}`);
    }
    const page = await this.store.listAgentSharesByAgent(agentId, pagination);
    return formatListResult(page, pagination);
  }

  async listAgentSharesByTargetTeam(
    teamId: string,
    pagination: PaginationParams = DEFAULT_PAGINATION,
  ): Promise<PaginatedResult<AgentShareEntity>> {
    await this.assertTeamExists(teamId);
    const page = await this.store.listAgentSharesByTargetTeam(teamId, pagination);
    return formatListResult(page, pagination);
  }

  async grantAgentShareForCaller(input: GrantAgentShareInput, ctx: V3AuthContext): Promise<AgentShareEntity> {
    const agent = await this.assertCallerIsAgentOwnerOrTeamAdmin(ctx, input.agent_id);
    const callerId = this.requireCallerId(ctx);
    if (input.granted_by !== callerId) {
      throw new MetadataError("permission_denied", "granted_by must match caller");
    }
    // Caller must also be an active member of the target team (avoids sharing into teams they don't belong to).
    await this.requireActiveTeamMember(ctx, input.target_team_id);
    return this.grantAgentShare({ ...input, agent_id: agent.agent_id });
  }

  async revokeAgentShareForCaller(id: string, ctx: V3AuthContext): Promise<void> {
    const share = await this.store.getAgentShareById(id);
    if (!share) throw new MetadataError("agent_share_not_found", `agent share not found: ${id}`);
    await this.assertCallerIsAgentOwnerOrTeamAdmin(ctx, share.agent_id);
    await this.store.revokeAgentShare(id);
  }

  async listAgentSharesForCaller(
    params: { agent_id?: string; team_id?: string },
    ctx: V3AuthContext,
    pagination: PaginationParams = DEFAULT_PAGINATION,
  ): Promise<PaginatedResult<AgentShareEntity>> {
    if (params.agent_id) {
      await this.assertCallerIsAgentOwnerOrTeamAdmin(ctx, params.agent_id);
      return this.listAgentSharesByAgent(params.agent_id, pagination);
    }
    if (params.team_id) {
      await this.requireActiveTeamMember(ctx, params.team_id);
      return this.listAgentSharesByTargetTeam(params.team_id, pagination);
    }
    throw new MetadataError("invalid_argument", "agent_id or team_id required");
  }

  /**
   * True when the user is an active member of a team that has been granted
   * access to an agent that has this asset as a fixed binding (or as its self chat_memory).
   */
  private async callerHasAgentShareAccessToAsset(
    userId: string,
    assetId: string,
    agentId?: string,
  ): Promise<boolean> {
    let candidateAgentIds: string[];
    if (agentId) {
      const binding = await this.store.getAgentFixedAsset(agentId, assetId);
      if (!binding) {
        const agent = await this.getAgentById(agentId);
        if (!agent || buildChatMemoryAssetId(agent.team_id, agentId) !== assetId) {
          return false;
        }
      }
      candidateAgentIds = [agentId];
    } else {
      candidateAgentIds = await this.store.listAgentIdsByFixedAsset(assetId);
    }

    for (const aid of candidateAgentIds) {
      let offset = 0;
      const limit = 100;
      while (true) {
        const page = await this.store.listAgentSharesByAgent(aid, { limit, offset });
        for (const share of page.items) {
          const member = await this.store.getTeamMember(share.target_team_id, userId);
          if (member && member.status === "active") return true;
        }
        if (offset + page.items.length >= page.total) break;
        offset += limit;
      }
    }
    return false;
  }

  // ============================================================
  // ACL
  // ============================================================
  async grantAcl(input: GrantAclInput): Promise<AclEntity> {
    const asset = await this.getAssetById(input.asset_id);
    if (!asset) throw new MetadataError("asset_not_found", `asset not found: ${input.asset_id}`);
    return this.store.grantAcl(input);
  }

  async revokeAcl(id: string): Promise<void> {
    await this.store.revokeAcl(id);
  }

  async listAclByAsset(assetId: string, pagination: PaginationParams = DEFAULT_PAGINATION): Promise<PaginatedResult<AclEntity>> {
    const page = await this.store.listAclByAsset(assetId, pagination);
    return formatListResult(page, pagination);
  }

  // ============================================================
  // Permission decision (lazy-loaded ACL)
  // ============================================================
  async checkAssetPermission(params: CheckPermissionParams): Promise<PermCheckResult> {
    const userId = await resolveUserId(this, params);
    const asset = await this.getAssetById(params.asset_id);
    if (!asset || asset.status === "archived") {
      return { allowed: false, reason: "asset_not_available" };
    }

    // Owner short-circuit, no need to query members/ACL
    if (asset.owner_user_id === userId) {
      return { allowed: true, reason: "owner" };
    }

    const action = params.action;

    // Instance admins (admin / system_admin) can read and use every asset on the instance, including private ones.
    if ((action === "read" || action === "use") && (await this.isInstanceAdminUserId(userId))) {
      return { allowed: true, reason: "instance_admin" };
    }

    const membership = await this.store.getTeamMember(asset.team_id, userId);

    // First run with an empty ACL: a role-default hit allows directly, no table lookup needed
    const fast = checkPermission({
      user: { user_id: userId },
      asset,
      membership,
      action,
      aclRecords: [],
      agentId: params.agent_id,
      logger: this.logger,
    });
    if (fast.allowed) return fast;

    // Cross-team agent share: members of a granted team may read/use the agent's fixed assets.
    if (
      (action === "read" || action === "use") &&
      (fast.reason === "not_team_member" ||
        fast.reason === "visibility_restricted" ||
        fast.reason === "no_permission")
    ) {
      if (await this.callerHasAgentShareAccessToAsset(userId, params.asset_id, params.agent_id)) {
        return { allowed: true, reason: "agent_share" };
      }
    }

    // Only when "passed the preconditions but role defaults do not cover it" (no_permission) is the ACL lazily loaded for a re-decision
    if (fast.reason !== "no_permission") return fast;
    if (membership && roleDefaultCovers(membership.role, action)) return fast;

    const aclRecords = await this.allAclRecords(params.asset_id);
    const aclResult = checkPermission({
      user: { user_id: userId },
      asset,
      membership,
      action,
      aclRecords,
      agentId: params.agent_id,
      logger: this.logger,
    });
    if (aclResult.allowed) return aclResult;

    if (
      (action === "read" || action === "use") &&
      (await this.callerHasAgentShareAccessToAsset(userId, params.asset_id, params.agent_id))
    ) {
      return { allowed: true, reason: "agent_share" };
    }
    return aclResult;
  }

  /** Filter by user the list of assets they have permission to access (offset pagination after permission aggregation). */
  async listAccessibleAssets(params: ListAccessibleAssetsParams): Promise<PaginatedResult<AssetEntity>> {
    const userId = await resolveUserId(this, params);
    const action = params.action ?? "read";
    const pagination = this.pag(params);

    // visibility allowlist (server-side filtering, so the frontend does not get data it should not see)
    const visFilter: Set<AssetEntity["visibility"]> | null = params.visibility
      ? new Set(Array.isArray(params.visibility) ? params.visibility : [params.visibility])
      : null;

    const instanceAdmin = await this.isInstanceAdminUserId(userId);
    let teamIds: string[];
    if (params.team_id) {
      if (!instanceAdmin) {
        const member = await this.store.getTeamMember(params.team_id, userId);
        if (!member || member.status !== "active") {
          return paginateArray([], pagination);
        }
      }
      teamIds = [params.team_id];
    } else {
      const allTeams: TeamEntity[] = [];
      let offset = 0;
      const limit = 100;
      while (true) {
        const page = instanceAdmin
          ? await this.store.listTeams({ limit, offset })
          : await this.store.listTeamsByUser(userId, { limit, offset });
        allTeams.push(...page.items);
        if (offset + page.items.length >= page.total) break;
        offset += limit;
      }
      teamIds = allTeams.map((t) => t.team_id);
    }

    const result: AssetEntity[] = [];
    const seen = new Set<string>();

    for (const teamId of teamIds) {
      let offset = 0;
      const limit = 100;
      while (true) {
        const page = await this.store.listAssetsByTeam(
          teamId,
          { limit, offset },
          { asset_type: params.asset_type },
        );
        for (const row of page.items) {
          const asset = await this.enforceSkillPrivacy(row);
          if (seen.has(asset.asset_id)) continue;
          if (FILTERED_STATUSES.includes(asset.status)) continue;
          // visibility allowlist filtering (excluded before the permission decision, saving checkAssetPermission overhead)
          if (visFilter && !visFilter.has(asset.visibility)) continue;
          const perm = await this.checkAssetPermission({
            user_id: userId,
            asset_id: asset.asset_id,
            action,
            agent_id: params.agent_id,
          });
          if (perm.allowed) {
            seen.add(asset.asset_id);
            result.push(asset);
          }
        }
        if (offset + page.items.length >= page.total) break;
        offset += limit;
      }
    }

    result.sort((a, b) => b.created_at.localeCompare(a.created_at));
    return paginateArray(result, pagination);
  }

  // ============================================================
  // Helpers
  // ============================================================
  private async assertTeamExists(teamId: string): Promise<void> {
    const team = await this.store.getTeamById(teamId);
    if (!team) throw new MetadataError("team_not_found", `team not found: ${teamId}`);
  }

  private requireCallerId(ctx: V3AuthContext): string {
    if (!ctx.userId) {
      throw new MetadataError("permission_denied", "authentication required");
    }
    return ctx.userId;
  }

  private assertCallerIsResourceOwner(ctx: V3AuthContext, ownerUserId: string): void {
    const callerId = this.requireCallerId(ctx);
    if (callerId !== ownerUserId) {
      throw new MetadataError("permission_denied", "caller is not resource owner");
    }
  }

  private async requireActiveTeamMember(ctx: V3AuthContext, teamId: string): Promise<TeamMemberEntity> {
    const callerId = this.requireCallerId(ctx);
    const member = await this.store.getTeamMember(teamId, callerId);
    // Instance admins act as team admin of every team, member or not.
    if (isInstanceAdminCtx(ctx) && (!member || member.status !== "active" || member.role !== "admin")) {
      return {
        id: `instance-admin:${teamId}:${callerId}`,
        team_id: teamId,
        user_id: callerId,
        role: "admin",
        joined_at: member?.joined_at ?? new Date(0).toISOString(),
        status: "active",
      };
    }
    if (!member || member.status !== "active") {
      throw new MetadataError("permission_denied", "not a team member");
    }
    return member;
  }

  private async assertCallerIsTeamAdmin(ctx: V3AuthContext, teamId: string): Promise<void> {
    const member = await this.requireActiveTeamMember(ctx, teamId);
    if (member.role !== "admin") {
      throw new MetadataError("permission_denied", "caller is not team admin");
    }
  }

  private async assertCallerIsTeamOwnerOrAdmin(ctx: V3AuthContext, teamId: string): Promise<TeamEntity> {
    const callerId = this.requireCallerId(ctx);
    const team = await this.getTeamById(teamId);
    if (!team) throw new MetadataError("team_not_found", `team not found: ${teamId}`);
    if (team.owner_user_id === callerId) return team;
    await this.assertCallerIsTeamAdmin(ctx, teamId);
    return team;
  }

  /** Read access to a team's metadata: active member or instance admin. */
  async assertCallerCanReadTeam(ctx: V3AuthContext, teamId: string): Promise<void> {
    await this.requireActiveTeamMember(ctx, teamId);
  }

  /** Read access to an agent: member of its home team, member of a team it was shared to, or instance admin. */
  async assertCallerCanReadAgent(ctx: V3AuthContext, agent: AgentEntity): Promise<void> {
    const callerId = this.requireCallerId(ctx);
    if (isInstanceAdminCtx(ctx) || agent.owner_user_id === callerId) return;
    if (agent.visibility === "private") throw new MetadataError("permission_denied", "Private agent");
    const home = await this.store.getTeamMember(agent.team_id, callerId);
    if (home?.status === "active") return;
    let offset = 0;
    const limit = 100;
    while (true) {
      const page = await this.store.listAgentSharesByAgent(agent.agent_id, { limit, offset });
      for (const share of page.items) {
        const m = await this.store.getTeamMember(share.target_team_id, callerId);
        if (m?.status === "active") return;
      }
      if (offset + page.items.length >= page.total) break;
      offset += limit;
    }
    throw new MetadataError("permission_denied", "not a member of the agent's team");
  }

  async getTeamForCaller(teamId: string, ctx: V3AuthContext): Promise<TeamEntity | null> {
    const team = await this.getTeamById(teamId);
    if (!team) return null;
    await this.assertCallerCanReadTeam(ctx, teamId);
    return team;
  }

  async getAgentForCaller(agentId: string, ctx: V3AuthContext): Promise<AgentEntity | null> {
    const agent = await this.getAgentById(agentId);
    if (!agent) return null;
    await this.assertCallerCanReadAgent(ctx, agent);
    return agent;
  }

  async checkpoint(input: {team_id:string; task_id:string; kind:string; write?:{revision:number; payload:string}}, ctx: V3AuthContext) {
    const task = await this.getTaskForCaller(input.task_id,ctx);
    if (!ctx.userId || !task || task.team_id !== input.team_id) throw new MetadataError("permission_denied","Invalid checkpoint scope");
    const scope = [task.team_id,ctx.userId,task.task_id,input.kind] as const;
    if (input.write) {
      const {revision,payload} = input.write;
      if (!await this.store.writeCheckpoint(...scope,revision,payload)) throw new MetadataError("conflict","Checkpoint changed. Reload before saving.");
      return {revision:revision+1};
    }
    return await this.store.readCheckpoint(...scope) ?? {revision:0};
  }

  async getTaskForCaller(taskId: string, ctx: V3AuthContext): Promise<TaskEntity | null> {
    const task = await this.getTaskById(taskId);
    if (!task) return null;
    await this.assertCallerCanReadTeam(ctx, task.team_id);
    return task;
  }

  /**
   * task/list from the caller's perspective: a team's tasks need team membership; without team_id
   * non-admins can only list tasks they created.
   */
  async listTasksForCaller(
    teamId: string | undefined,
    filter: TaskFilter,
    ctx: V3AuthContext,
    pagination: PaginationParams = DEFAULT_PAGINATION,
  ): Promise<PaginatedResult<TaskEntity>> {
    if (teamId) {
      await this.assertCallerCanReadTeam(ctx, teamId);
      return this.listTasksByTeam(teamId, pagination, filter);
    }
    if (!isInstanceAdminCtx(ctx) && filter.creator_user_id !== this.requireCallerId(ctx)) {
      throw new MetadataError("permission_denied", "team_id is required to list other users' tasks");
    }
    return this.listTasks(filter, pagination);
  }

  async listTaskAgentsForCaller(
    taskId: string,
    ctx: V3AuthContext,
    pagination: PaginationParams = DEFAULT_PAGINATION,
  ): Promise<PaginatedResult<TaskAgentEntity>> {
    const task = await this.getTaskById(taskId);
    if (!task) throw new MetadataError("task_not_found", `task not found: ${taskId}`);
    await this.assertCallerCanReadTeam(ctx, task.team_id);
    return this.listTaskAgents(taskId, pagination);
  }

  /** list-accessible always answers for the caller; only instance admins may ask on behalf of another user. */
  async listAccessibleAssetsForCaller(
    params: ListAccessibleAssetsParams,
    ctx: V3AuthContext,
  ): Promise<PaginatedResult<AssetEntity>> {
    const callerId = this.requireCallerId(ctx);
    if (params.user_id || params.user_key) {
      const requested = await resolveUserId(this, params);
      if (requested !== callerId && !isInstanceAdminCtx(ctx)) {
        throw new MetadataError("permission_denied", "cannot list another user's assets");
      }
      return this.listAccessibleAssets({ ...params, user_id: requested, user_key: undefined });
    }
    return this.listAccessibleAssets({ ...params, user_id: callerId });
  }

  /** Read access to an agent's fixed-asset bindings follows read access to the agent. */
  async assertCallerCanReadAgentById(ctx: V3AuthContext, agentId: string): Promise<void> {
    const agent = await this.getAgentById(agentId);
    if (!agent) throw new MetadataError("agent_not_found", `agent not found: ${agentId}`);
    await this.assertCallerCanReadAgent(ctx, agent);
  }

  private async assertCallerIsTaskCreatorOrTeamAdmin(ctx: V3AuthContext, taskId: string): Promise<TaskEntity> {
    const task = await this.getTaskById(taskId);
    if (!task) throw new MetadataError("task_not_found", `task not found: ${taskId}`);
    const callerId = this.requireCallerId(ctx);
    if (task.creator_user_id === callerId) return task;
    await this.assertCallerIsTeamAdmin(ctx, task.team_id);
    return task;
  }

  /**
   * Permission for agent fixed-asset write operations: the owner themself, or a team admin of the agent's team.
   * Used for scenarios such as cold start "admin mounts the default Agent assets on behalf of a new user" (following the precedent of asset's
   * assertCallerIsAssetOwnerOrTeamAdmin, letting team admins through).
   */
  private async assertCallerIsAgentOwnerOrTeamAdmin(ctx: V3AuthContext, agentId: string): Promise<AgentEntity> {
    const agent = await this.getAgentById(agentId);
    if (!agent) throw new MetadataError("agent_not_found", `agent not found: ${agentId}`);
    const callerId = this.requireCallerId(ctx);
    if (agent.owner_user_id === callerId) return agent;
    await this.assertCallerIsTeamAdmin(ctx, agent.team_id);
    return agent;
  }

  private async assertCallerIsAssetOwner(ctx: V3AuthContext, assetId: string): Promise<AssetEntity> {
    const asset = await this.getAssetById(assetId);
    if (!asset) throw new MetadataError("asset_not_found", `asset not found: ${assetId}`);
    this.assertCallerIsResourceOwner(ctx, asset.owner_user_id);
    return asset;
  }

  private async assertCallerIsAssetOwnerOrTeamAdmin(ctx: V3AuthContext, assetId: string): Promise<AssetEntity> {
    const asset = await this.getAssetById(assetId);
    if (!asset) throw new MetadataError("asset_not_found", `asset not found: ${assetId}`);
    const callerId = this.requireCallerId(ctx);
    if (asset.owner_user_id === callerId) return asset;
    await this.assertCallerIsTeamAdmin(ctx, asset.team_id);
    return asset;
  }

  // ============================================================
  // Caller-scoped mutations (L-12 / L-14)
  // ============================================================
  async createTeamForCaller(input: CreateTeamInput, ctx: V3AuthContext): Promise<TeamEntity> {
    // Team creation is an admin action (the panel only offers it to admins); previously only hidden in the UI.
    if (!isInstanceAdminCtx(ctx)) {
      throw new MetadataError("permission_denied", "only admins can create teams");
    }
    this.assertCallerIsResourceOwner(ctx, input.owner_user_id);
    return this.createTeam(input);
  }

  async updateTeamForCaller(
    teamId: string,
    patch: Partial<TeamEntity>,
    ctx: V3AuthContext,
  ): Promise<TeamEntity> {
    await this.assertCallerIsTeamOwnerOrAdmin(ctx, teamId);
    return this.updateTeam(teamId, patch);
  }

  async deleteTeamsForCaller(teamIds: string[], ctx: V3AuthContext): Promise<BatchDeleteResult> {
    for (const teamId of teamIds) {
      await this.assertCallerIsTeamOwnerOrAdmin(ctx, teamId);
    }
    return this.deleteTeams(teamIds);
  }

  async addTeamMemberForCaller(input: AddTeamMemberInput, ctx: V3AuthContext): Promise<TeamMemberEntity> {
    await this.assertCallerIsTeamAdmin(ctx, input.team_id);
    const callerId = this.requireCallerId(ctx);
    // "Add member" should not be used to change one's own role; selecting oneself + role=member would downgrade an admin.
    if (input.user_id === callerId) {
      throw new MetadataError("permission_denied", "cannot add yourself as a team member");
    }
    return this.addTeamMember(input);
  }

  async removeTeamMemberForCaller(teamId: string, userId: string, ctx: V3AuthContext): Promise<void> {
    await this.assertCallerIsTeamAdmin(ctx, teamId);
    const team = await this.getTeamById(teamId);
    if (!team) throw new MetadataError("team_not_found", `team not found: ${teamId}`);
    if (userId === team.owner_user_id) {
      throw new MetadataError("permission_denied", "cannot remove team owner");
    }
    return this.removeTeamMember(teamId, userId);
  }

  async listTeamMembersForCaller(
    teamId: string,
    ctx: V3AuthContext,
    pagination: PaginationParams = DEFAULT_PAGINATION,
  ): Promise<PaginatedResult<TeamMemberView>> {
    await this.requireActiveTeamMember(ctx, teamId);
    const page = await this.store.listTeamMembersWithProfile(teamId, pagination);
    return formatListResult(page, pagination);
  }

  async getTeamMemberForCaller(
    teamId: string,
    userId: string,
    ctx: V3AuthContext,
  ): Promise<TeamMemberView> {
    await this.requireActiveTeamMember(ctx, teamId);
    const member = await this.store.getTeamMemberWithProfile(teamId, userId);
    if (!member) {
      throw new MetadataError("member_not_found", `member not found: ${teamId}/${userId}`);
    }
    return member;
  }

  async createAgentForCaller(input: CreateAgentInput, ctx: V3AuthContext): Promise<AgentEntity> {
    await this.assertTeamExists(input.team_id);
    await this.requireActiveTeamMember(ctx, input.team_id);
    // The owner themself, or a team admin of that team (the admin creates the default Agent on behalf of a new user)
    const callerId = this.requireCallerId(ctx);
    if (input.owner_user_id !== callerId) {
      await this.assertCallerIsTeamAdmin(ctx, input.team_id);
    }
    return this.createAgent(input);
  }

  async updateAgentForCaller(
    agentId: string,
    patch: Partial<AgentEntity>,
    ctx: V3AuthContext,
  ): Promise<AgentEntity> {
    await this.assertCallerIsAgentOwnerOrTeamAdmin(ctx, agentId);
    return this.updateAgent(agentId, patch);
  }

  async deleteAgentsForCaller(agentIds: string[], ctx: V3AuthContext): Promise<BatchDeleteResult> {
    for (const agentId of agentIds) {
      await this.assertCallerIsAgentOwnerOrTeamAdmin(ctx, agentId);
    }
    return this.deleteAgents(agentIds);
  }

  async archiveAgentForCaller(agentId: string, ctx: V3AuthContext): Promise<AgentEntity> {
    await this.assertCallerIsAgentOwnerOrTeamAdmin(ctx, agentId);
    return this.archiveAgent(agentId);
  }

  async createTaskForCaller(input: CreateTaskInput, ctx: V3AuthContext): Promise<TaskEntity> {
    await this.assertTeamExists(input.team_id);
    await this.requireActiveTeamMember(ctx, input.team_id);
    this.assertCallerIsResourceOwner(ctx, input.creator_user_id);
    return this.createTask(input);
  }

  async updateTaskForCaller(
    taskId: string,
    patch: Partial<TaskEntity>,
    ctx: V3AuthContext,
  ): Promise<TaskEntity> {
    await this.assertCallerIsTaskCreatorOrTeamAdmin(ctx, taskId);
    return this.updateTask(taskId, patch);
  }

  async deleteTasksForCaller(taskIds: string[], ctx: V3AuthContext): Promise<BatchDeleteResult> {
    for (const taskId of taskIds) {
      await this.assertCallerIsTaskCreatorOrTeamAdmin(ctx, taskId);
    }
    return this.deleteTasks(taskIds);
  }

  async archiveTaskForCaller(taskId: string, ctx: V3AuthContext): Promise<TaskEntity> {
    await this.assertCallerIsTaskCreatorOrTeamAdmin(ctx, taskId);
    return this.archiveTask(taskId);
  }

  async linkTaskAgentForCaller(
    taskId: string,
    agentId: string,
    roleInTask: string | undefined,
    ctx: V3AuthContext,
  ): Promise<TaskAgentEntity> {
    await this.assertCallerIsTaskCreatorOrTeamAdmin(ctx, taskId);
    return this.linkTaskAgent(taskId, agentId, roleInTask);
  }

  async unlinkTaskAgentForCaller(taskId: string, agentId: string, ctx: V3AuthContext): Promise<void> {
    await this.assertCallerIsTaskCreatorOrTeamAdmin(ctx, taskId);
    return this.unlinkTaskAgent(taskId, agentId);
  }

  async appendParticipationLogForCaller(
    input: AppendParticipationLogInput,
    ctx: V3AuthContext,
  ): Promise<ParticipationLogEntity> {
    await this.requireActiveTeamMember(ctx, input.team_id);
    const callerId = this.requireCallerId(ctx);
    if (input.user_id !== callerId) {
      await this.assertCallerIsTeamAdmin(ctx, input.team_id);
    }
    return this.appendParticipationLog(input);
  }

  async listParticipationLogsForCaller(
    filter: ParticipationLogFilter,
    ctx: V3AuthContext,
    pagination: PaginationParams = DEFAULT_PAGINATION,
  ): Promise<PaginatedResult<ParticipationLogEntity>> {
    await this.requireActiveTeamMember(ctx, filter.team_id);
    return this.listParticipationLogs(filter, pagination);
  }

  async createAssetForCaller(input: CreateAssetInput, ctx: V3AuthContext): Promise<AssetEntity> {
    await this.assertTeamExists(input.team_id);
    await this.requireActiveTeamMember(ctx, input.team_id);
    this.assertCallerIsResourceOwner(ctx, input.owner_user_id);
    return this.createAsset(input);
  }

  async updateAssetForCaller(
    assetId: string,
    patch: Partial<AssetEntity>,
    ctx: V3AuthContext,
  ): Promise<AssetEntity> {
    // Owner or team admin (incl. instance admins): admins can manage sharing of their team's assets.
    await this.assertCallerIsAssetOwnerOrTeamAdmin(ctx, assetId);
    return this.updateAsset(assetId, patch);
  }

  async deleteAssetsForCaller(assetIds: string[], ctx: V3AuthContext): Promise<BatchDeleteResult> {
    // Ids that no longer exist skip the owner check (aligned with the store layer's idempotent success); those that still exist must be owned.
    for (const assetId of assetIds) {
      const existing = await this.getAssetById(assetId);
      if (!existing) continue;
      await this.assertCallerIsAssetOwner(ctx, assetId);
    }
    return this.deleteAssets(assetIds);
  }

  async touchAssetUsageForCaller(assetId: string, ctx: V3AuthContext): Promise<void> {
    await this.assertCallerIsAssetOwner(ctx, assetId);
    return this.touchAssetUsage(assetId);
  }

  /**
   * Whole-batch upfront resolution for `/v3/chat-memory/clear`: maps asset_id to (team, agent).
   *
   * Semantics (aligned with the requirement "if any memory_id is invalid, reject the whole batch"):
   *   - each id must exist and asset_type === "chat_memory";
   *   - the corresponding agent must be locatable under the asset's team;
   *   - if any one fails, a MetadataError is thrown directly and the whole batch is not executed.
   *
   * **No user-level Owner check**: the kernel data plane's trust model is that Bearer +
   * x-wamf-service-id is an admin-level credential (consistent with the L0-L3 delete APIs).
   * "Only the asset Owner may operate" is done by the panel backend before forwarding.
   *
   * Only validates and reads, **does not modify any asset fields** -- clearing only deletes content and does not touch the asset.
   */
  async resolveChatMemoryTargets(
    assetIds: string[],
  ): Promise<Array<{ asset_id: string; team_id: string; agent_id: string }>> {
    const targets: Array<{ asset_id: string; team_id: string; agent_id: string }> = [];
    // The agent list of the same team is reused repeatedly in batch scenarios, so it is cached once per team.
    const agentIdsByTeam = new Map<string, string[]>();

    for (const assetId of assetIds) {
      const asset = await this.getAssetById(assetId);
      if (!asset) {
        throw new MetadataError("asset_not_found", `asset not found: ${assetId}`);
      }
      if (asset.asset_type !== "chat_memory") {
        throw new MetadataError(
          "asset_type_mismatch",
          `asset ${assetId} is not a chat_memory asset (got ${asset.asset_type})`,
        );
      }

      let agentIds = agentIdsByTeam.get(asset.team_id);
      if (!agentIds) {
        agentIds = await this.listAllAgentIdsByTeam(asset.team_id);
        agentIdsByTeam.set(asset.team_id, agentIds);
      }

      const agentId = resolveChatMemoryAgentId(assetId, asset.team_id, agentIds);
      if (!agentId) {
        throw new MetadataError(
          "agent_not_found",
          `cannot resolve owning agent for chat_memory asset ${assetId} in team ${asset.team_id}`,
        );
      }
      targets.push({ asset_id: assetId, team_id: asset.team_id, agent_id: agentId });
    }
    return targets;
  }

  /**
   * Fetch all agent_ids under a team (paged iteration, single page limit 100).
   * A hard upper limit is added to guard against an abnormally large team filling up memory.
   */
  private async listAllAgentIdsByTeam(teamId: string): Promise<string[]> {
    const PAGE = 100;
    const MAX_AGENTS = 10_000;
    const ids: string[] = [];
    for (let offset = 0; offset < MAX_AGENTS; offset += PAGE) {
      const page = await this.store.listAgentsByTeam(teamId, { limit: PAGE, offset });
      for (const agent of page.items) ids.push(agent.agent_id);
      if (page.items.length < PAGE) break;
    }
    return ids;
  }

  async setAgentFixedAssetsForCaller(
    agentId: string,
    bindings: FixedAssetBindingInput[],
    ctx: V3AuthContext,
  ): Promise<void> {
    await this.assertCallerIsAgentOwnerOrTeamAdmin(ctx, agentId);
    return this.setAgentFixedAssets(agentId, bindings);
  }

  async grantAclForCaller(input: GrantAclInput, ctx: V3AuthContext): Promise<AclEntity> {
    await this.assertCallerIsAssetOwner(ctx, input.asset_id);
    const callerId = this.requireCallerId(ctx);
    if (input.granted_by !== callerId) {
      throw new MetadataError("permission_denied", "granted_by must match caller");
    }
    return this.grantAcl(input);
  }

  async revokeAclForCaller(id: string, ctx: V3AuthContext): Promise<void> {
    const acl = await this.store.getAclById(id);
    if (!acl) throw new MetadataError("acl_not_found", `acl not found: ${id}`);
    await this.assertCallerIsAssetOwner(ctx, acl.asset_id);
    return this.revokeAcl(id);
  }

  async listAclByAssetForCaller(
    assetId: string,
    ctx: V3AuthContext,
    pagination: PaginationParams = DEFAULT_PAGINATION,
  ): Promise<PaginatedResult<AclEntity>> {
    await this.assertCallerIsAssetOwnerOrTeamAdmin(ctx, assetId);
    return this.listAclByAsset(assetId, pagination);
  }

  // ── InstanceUpstreamConfig ──────────────────────────────────────────────

  /**
   * Query the upstream config of a single instance.
   * When type=conversation and it does not exist, a default row with mode=official is automatically inserted.
   */
  async getInstanceUpstreamConfig(
    agentSource: string,
    type: UpstreamConfigType,
  ): Promise<Record<string, unknown>> {
    let entity = await this.store.getInstanceUpstreamConfig(agentSource, type);
    if (!entity && type === "conversation") {
      entity = await this.store.upsertInstanceUpstreamConfig({
        agent_source: agentSource,
        type: "conversation",
        mode: "official",
      });
    }
    if (!entity) {
      return {
        agent_source: agentSource,
        type,
        mode: "official",
        base_url: "",
        api_key_masked: "",
        model_id: "",
        description: "",
        updated_at: null,
      };
    }
    return this.toPublicInstanceUpstreamConfig(entity);
  }

  /**
   * Write/overwrite the instance upstream config.
   * Validation:
   *   - mode != official -> base_url required
   *   - mode == custom_unified -> api_key required
   *   - type == extraction -> mode may not be custom_passthrough
   */
  async setInstanceUpstreamConfig(
    input: UpsertInstanceUpstreamConfigInput,
  ): Promise<Record<string, unknown>> {
    const mode = input.mode;
    const type = input.type ?? "conversation";
    if (type === "extraction" && mode === "custom_passthrough") {
      throw new MetadataError(
        "invalid_input",
        "extraction type does not support custom_passthrough mode",
      );
    }
    if (mode !== "official" && !input.base_url?.trim()) {
      throw new MetadataError(
        "invalid_input",
        "base_url is required when mode is custom_unified or custom_passthrough",
      );
    }
    if (mode === "custom_unified" && !input.api_key?.trim()) {
      throw new MetadataError(
        "invalid_input",
        "api_key is required when mode is custom_unified",
      );
    }
    const entity = await this.store.upsertInstanceUpstreamConfig(input);
    return this.toPublicInstanceUpstreamConfig(entity);
  }

  /** List all instance upstream configs (redacted). */
  async listInstanceUpstreamConfigs(
    filter?: InstanceUpstreamConfigFilter,
  ): Promise<{ items: Record<string, unknown>[] }> {
    const entities = await this.store.listInstanceUpstreamConfigs(filter);
    return { items: entities.map((e) => this.toPublicInstanceUpstreamConfig(e)) };
  }

  /** List all instance upstream configs (internal, not redacted). */
  async listInstanceUpstreamConfigsInternal(
    filter?: InstanceUpstreamConfigFilter,
  ): Promise<{ items: InstanceUpstreamConfigEntity[] }> {
    const entities = await this.store.listInstanceUpstreamConfigs(filter);
    return { items: entities };
  }

  /**
   * Reset the instance upstream config.
   * conversation: reset to official (row kept); extraction: row deleted.
   */
  async resetInstanceUpstreamConfig(
    agentSource: string,
    type: UpstreamConfigType,
  ): Promise<{ reset: boolean }> {
    if (type === "conversation") {
      await this.store.upsertInstanceUpstreamConfig({
        agent_source: agentSource,
        type: "conversation",
        mode: "official",
        base_url: "",
        api_key: "",
        model_id: "",
        description: "",
      });
      return { reset: true };
    }
    const deleted = await this.store.deleteInstanceUpstreamConfig(agentSource, type);
    return { reset: deleted };
  }

  /** api_key redacted output. */
  private toPublicInstanceUpstreamConfig(
    entity: InstanceUpstreamConfigEntity,
  ): Record<string, unknown> {
    return {
      agent_source: entity.agent_source,
      type: entity.type,
      mode: entity.mode,
      base_url: entity.base_url,
      api_key_masked: entity.api_key ? maskKeyValue(entity.api_key) : "",
      model_id: entity.model_id,
      description: entity.description,
      created_at: entity.created_at,
      updated_at: entity.updated_at,
    };
  }
}
