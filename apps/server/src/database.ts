import pg from 'pg'

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 2000,
  max: Number(process.env.VACP_DB_POOL_MAX ?? 20),
  idleTimeoutMillis: 30_000,
  statement_timeout: 15_000,
  query_timeout: 30_000,
})

export async function inTransaction<T>(action:(db:pg.PoolClient)=>Promise<T>) {
  const db = await pool.connect()
  try {
    await db.query('BEGIN')
    const result = await action(db)
    await db.query('COMMIT')
    return result
  } catch (error) {
    // ROLLBACK 失败（如连接已断）时保留原始错误，避免掩盖真实异常。
    try {
      await db.query('ROLLBACK')
    } catch (rollbackError) {
      if (rollbackError instanceof Error && error instanceof Error) {
        error.message = `${error.message} (rollback failed: ${rollbackError.message})`
      }
    }
    throw error
  } finally { db.release() }
}

export async function migrateIdentity() {
  await pool.query(`
    BEGIN;
    SELECT pg_advisory_xact_lock(643211);
    CREATE TABLE IF NOT EXISTS vacp_users (
      id uuid PRIMARY KEY, email text UNIQUE NOT NULL, salt text NOT NULL, secret bytea NOT NULL
    );
    ALTER TABLE vacp_users ADD COLUMN IF NOT EXISTS platform_role text NOT NULL DEFAULT 'user';
    ALTER TABLE vacp_users ADD COLUMN IF NOT EXISTS nickname varchar(40);
    CREATE TABLE IF NOT EXISTS vacp_registration_settings (
      singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
      enabled boolean NOT NULL DEFAULT false,
      domains text[] CHECK(cardinality(domains) > 0),
      CHECK(NOT enabled OR domains IS NOT NULL)
    );
    ALTER TABLE vacp_registration_settings ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 1;
    INSERT INTO vacp_registration_settings(singleton) VALUES(true) ON CONFLICT DO NOTHING;
    CREATE TABLE IF NOT EXISTS vacp_identity_migrations (name text PRIMARY KEY);
    DO $migration$
    BEGIN
      INSERT INTO vacp_identity_migrations VALUES ('platform-roles-v2') ON CONFLICT DO NOTHING;
      IF FOUND THEN
        ALTER TABLE vacp_users DROP CONSTRAINT IF EXISTS vacp_users_platform_role_check;
        ALTER TABLE vacp_users ADD CONSTRAINT vacp_users_platform_role_check
          CHECK (platform_role IN ('super_admin','admin','user'));
      END IF;
    END $migration$;
    WITH initialization AS (
      INSERT INTO vacp_identity_migrations VALUES ('platform-roles-v1')
      ON CONFLICT DO NOTHING RETURNING name
    )
    UPDATE vacp_users SET platform_role='super_admin'
      WHERE EXISTS (SELECT 1 FROM initialization)
        AND (SELECT count(*) FROM vacp_users)=1;
    CREATE TABLE IF NOT EXISTS vacp_sessions (
      token text PRIMARY KEY, user_id uuid NOT NULL REFERENCES vacp_users(id) ON DELETE CASCADE,
      expires_at timestamptz NOT NULL
    );
    CREATE INDEX IF NOT EXISTS vacp_sessions_expiry ON vacp_sessions(expires_at);
    CREATE TABLE IF NOT EXISTS vacp_client_login_codes (
      code_hash text PRIMARY KEY, client text NOT NULL CHECK (client IN ('android','dsh')),
      challenge text NOT NULL, browser_session text NOT NULL REFERENCES vacp_sessions(token) ON DELETE CASCADE,
      expires_at timestamptz NOT NULL, UNIQUE(browser_session,client,challenge)
    );
    CREATE INDEX IF NOT EXISTS vacp_client_login_codes_expiry ON vacp_client_login_codes(expires_at);
    CREATE TABLE IF NOT EXISTS vacp_mobile_sessions (
      id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES vacp_users(id) ON DELETE CASCADE,
      device text NOT NULL, access_hash text UNIQUE NOT NULL, refresh_hash text UNIQUE NOT NULL,
      access_until timestamptz NOT NULL, expires_at timestamptz NOT NULL, last_seen timestamptz NOT NULL DEFAULT now()
    );
    ALTER TABLE vacp_mobile_sessions ADD COLUMN IF NOT EXISTS connected_at timestamptz;
    CREATE INDEX IF NOT EXISTS vacp_mobile_online ON vacp_mobile_sessions(connected_at) WHERE connected_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS vacp_mobile_user ON vacp_mobile_sessions(user_id);
    CREATE INDEX IF NOT EXISTS vacp_mobile_sessions_expiry ON vacp_mobile_sessions(expires_at);
    CREATE OR REPLACE FUNCTION vacp_clear_mobile_on_password_change() RETURNS trigger LANGUAGE plpgsql AS $fn$
    BEGIN
      DELETE FROM vacp_mobile_sessions WHERE user_id=NEW.id;
      DELETE FROM vacp_client_login_codes WHERE browser_session IN (SELECT token FROM vacp_sessions WHERE user_id=NEW.id);
      RETURN NEW;
    END $fn$;
    CREATE OR REPLACE TRIGGER vacp_mobile_password_change AFTER UPDATE OF secret ON vacp_users
      FOR EACH ROW WHEN (OLD.secret IS DISTINCT FROM NEW.secret) EXECUTE FUNCTION vacp_clear_mobile_on_password_change();
    CREATE TABLE IF NOT EXISTS vacp_workspaces (id uuid PRIMARY KEY, name text NOT NULL);
    CREATE TABLE IF NOT EXISTS vacp_members (
      workspace_id uuid REFERENCES vacp_workspaces(id) ON DELETE CASCADE,
      user_id uuid REFERENCES vacp_users(id) ON DELETE CASCADE,
      role text NOT NULL CHECK (role IN ('owner','admin','maintainer','member','viewer')),
      PRIMARY KEY(workspace_id,user_id)
    );
    DO $upgrade$ BEGIN
      IF EXISTS (SELECT FROM pg_constraint WHERE conrelid='vacp_members'::regclass
          AND conname='vacp_members_role_check' AND pg_get_constraintdef(oid) NOT LIKE '%maintainer%') THEN
        ALTER TABLE vacp_members DROP CONSTRAINT vacp_members_role_check;
        ALTER TABLE vacp_members ADD CHECK (role IN ('owner','admin','maintainer','member','viewer'));
      END IF;
    END $upgrade$;
    CREATE UNIQUE INDEX IF NOT EXISTS vacp_workspace_owner ON vacp_members(workspace_id) WHERE role='owner';
    CREATE INDEX IF NOT EXISTS vacp_members_user ON vacp_members(user_id);
    CREATE OR REPLACE VIEW vacp_effective_members AS
      SELECT m.workspace_id,m.user_id,m.role FROM vacp_members m JOIN vacp_users u ON u.id=m.user_id
      WHERE u.platform_role<>'super_admin'
      UNION ALL
      SELECT w.id,u.id,CASE WHEN m.role='owner' THEN 'owner' ELSE 'admin' END
      FROM vacp_users u CROSS JOIN vacp_workspaces w
      LEFT JOIN vacp_members m ON m.user_id=u.id AND m.workspace_id=w.id WHERE u.platform_role='super_admin';
    CREATE OR REPLACE FUNCTION vacp_can_manage_workspace(target_workspace uuid, acting_user uuid)
    RETURNS boolean LANGUAGE sql STABLE AS $fn$
      SELECT EXISTS (
        SELECT 1 FROM vacp_users u WHERE u.id=acting_user AND u.platform_role='super_admin'
      ) OR EXISTS (
        SELECT 1 FROM vacp_members m
        WHERE m.workspace_id=target_workspace AND m.user_id=acting_user AND m.role IN ('owner','admin')
      )
    $fn$;
    CREATE OR REPLACE FUNCTION vacp_can_maintain_workspace(target_workspace uuid, acting_user uuid)
    RETURNS boolean LANGUAGE sql STABLE AS $fn$
      SELECT vacp_can_manage_workspace(target_workspace,acting_user) OR EXISTS (
        SELECT FROM vacp_members WHERE workspace_id=target_workspace AND user_id=acting_user AND role='maintainer'
      )
    $fn$;
    CREATE TABLE IF NOT EXISTS vacp_plugin_install_links (
      token_hash text PRIMARY KEY,
      workspace_id uuid NOT NULL,
      user_id uuid NOT NULL,
      plugin_id text NOT NULL,
      version text NOT NULL,
      expires_at timestamptz NOT NULL,
      FOREIGN KEY (workspace_id, user_id) REFERENCES vacp_members(workspace_id, user_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS vacp_plugin_install_links_expires ON vacp_plugin_install_links(expires_at);
    CREATE TABLE IF NOT EXISTS vacp_ownership_transfers (
      id uuid PRIMARY KEY,
      workspace_id uuid NOT NULL REFERENCES vacp_workspaces(id) ON DELETE CASCADE,
      from_user_id uuid NOT NULL,
      to_user_id uuid NOT NULL,
      transferred_at timestamptz NOT NULL DEFAULT now(),
      CHECK (from_user_id <> to_user_id)
    );
    CREATE INDEX IF NOT EXISTS vacp_ownership_transfers_recent
      ON vacp_ownership_transfers(workspace_id, transferred_at DESC, id DESC);
    ALTER TABLE vacp_workspaces ADD COLUMN IF NOT EXISTS created_by uuid REFERENCES vacp_users(id) ON DELETE SET NULL;
    WITH upgrade AS (
      INSERT INTO vacp_identity_migrations VALUES ('workspace-creators-v1')
      ON CONFLICT DO NOTHING RETURNING name
    )
    UPDATE vacp_workspaces w SET created_by=COALESCE((
      SELECT t.from_user_id FROM vacp_ownership_transfers t JOIN vacp_users u ON u.id=t.from_user_id
      WHERE t.workspace_id=w.id ORDER BY t.transferred_at,t.id LIMIT 1
    ),m.user_id)
    FROM vacp_members m,upgrade WHERE m.workspace_id=w.id AND m.role='owner' AND w.created_by IS NULL;
    CREATE INDEX IF NOT EXISTS vacp_workspaces_creator ON vacp_workspaces(created_by);
    CREATE TABLE IF NOT EXISTS vacp_projects (
      id uuid PRIMARY KEY,
      workspace_id uuid NOT NULL REFERENCES vacp_workspaces(id) ON DELETE CASCADE,
      name text NOT NULL
    );
    ALTER TABLE vacp_projects ADD COLUMN IF NOT EXISTS personal_owner uuid REFERENCES vacp_users(id) ON DELETE CASCADE;
    CREATE UNIQUE INDEX IF NOT EXISTS vacp_public_project_name ON vacp_projects(workspace_id,name) WHERE personal_owner IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS vacp_personal_project_name ON vacp_projects(workspace_id,personal_owner,name) WHERE personal_owner IS NOT NULL;
    ALTER TABLE vacp_projects DROP CONSTRAINT IF EXISTS vacp_projects_workspace_id_name_key;
    CREATE TABLE IF NOT EXISTS vacp_mock_nodes (
      id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES vacp_workspaces(id) ON DELETE CASCADE,
      name text NOT NULL, credential text NOT NULL UNIQUE, last_seen timestamptz
    );
    CREATE TABLE IF NOT EXISTS vacp_mock_tasks (
      id uuid PRIMARY KEY, node_id uuid NOT NULL REFERENCES vacp_mock_nodes(id) ON DELETE CASCADE,
      input text NOT NULL, status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded')),
      result text, lease uuid, lease_until timestamptz, created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS vacp_skills (
      id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES vacp_workspaces(id) ON DELETE CASCADE,
      name text NOT NULL, description text NOT NULL, content text NOT NULL, UNIQUE(workspace_id,name)
    );
    CREATE TABLE IF NOT EXISTS vacp_conversation_notes (
      id uuid PRIMARY KEY, workspace_id uuid REFERENCES vacp_workspaces(id) ON DELETE CASCADE,
      user_id uuid NOT NULL REFERENCES vacp_users(id) ON DELETE CASCADE,
      kind text NOT NULL CHECK(kind IN ('skill','experience','summary')),
      name text NOT NULL, description text NOT NULL, content text NOT NULL,
      reason text NOT NULL, sources jsonb NOT NULL, match_id uuid REFERENCES vacp_skills(id) ON DELETE SET NULL,
      fingerprint text NOT NULL, updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp()
    );
    CREATE INDEX IF NOT EXISTS vacp_notes_owner ON vacp_conversation_notes(user_id,workspace_id,updated_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS vacp_notes_unique ON vacp_conversation_notes
      (user_id,COALESCE(workspace_id,'00000000-0000-0000-0000-000000000000'::uuid),fingerprint);
    CREATE TABLE IF NOT EXISTS vacp_skill_releases (
      id uuid PRIMARY KEY, skill_id uuid NOT NULL REFERENCES vacp_skills(id) ON DELETE CASCADE,
      version text NOT NULL, name text NOT NULL, description text NOT NULL, content text NOT NULL,
      published_at timestamptz NOT NULL DEFAULT now(), UNIQUE(skill_id,version)
    );
    CREATE TABLE IF NOT EXISTS vacp_skill_installs (
      workspace_id uuid NOT NULL REFERENCES vacp_workspaces(id) ON DELETE CASCADE,
      release_id uuid NOT NULL REFERENCES vacp_skill_releases(id) ON DELETE CASCADE,
      PRIMARY KEY(workspace_id,release_id)
    );
    ALTER TABLE vacp_skills ADD COLUMN IF NOT EXISTS origin jsonb;
    CREATE UNIQUE INDEX IF NOT EXISTS vacp_skill_origin_unique ON vacp_skills (
      workspace_id, (origin->>'kind'), (origin->>'label'), (COALESCE(origin->>'version',origin->>'digest'))
    ) WHERE origin IS NOT NULL;
    ALTER TABLE vacp_skill_releases ADD COLUMN IF NOT EXISTS origin jsonb;
    ALTER TABLE vacp_skill_releases
      ADD COLUMN IF NOT EXISTS review_status text NOT NULL DEFAULT 'pending'
        CHECK (review_status IN ('pending','approved','rejected','revoked')),
      ADD COLUMN IF NOT EXISTS submitted_by uuid,
      ADD COLUMN IF NOT EXISTS digest text,
      ADD COLUMN IF NOT EXISTS checked_at timestamptz,
      ADD COLUMN IF NOT EXISTS review_mode text NOT NULL DEFAULT 'manual' CHECK (review_mode IN ('auto','manual')),
      ADD COLUMN IF NOT EXISTS install_requested boolean NOT NULL DEFAULT false;
    CREATE UNIQUE INDEX IF NOT EXISTS vacp_skill_pending_install ON vacp_skill_releases(skill_id)
      WHERE install_requested AND review_status='pending';
    CREATE TABLE IF NOT EXISTS vacp_skill_review_events (
      id uuid PRIMARY KEY, release_id uuid NOT NULL REFERENCES vacp_skill_releases(id) ON DELETE CASCADE,
      actor_id uuid NOT NULL, action text NOT NULL CHECK (action IN ('approved','rejected','revoked')),
      reason text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
    );
    ALTER TABLE vacp_skill_review_events ALTER COLUMN actor_id DROP NOT NULL;
    CREATE TABLE IF NOT EXISTS vacp_skill_scan_jobs (
      release_id uuid PRIMARY KEY REFERENCES vacp_skill_releases(id) ON DELETE CASCADE,
      digest text NOT NULL, generation uuid, lease_until timestamptz,
      status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','passed','blocked','failed')),
      report jsonb, error text, created_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz
    );
    ALTER TABLE vacp_skill_scan_jobs ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;
    -- 一次性数据回填：以迁移标记保证只在首次启动执行，避免每次启动全表扫描。
    WITH skill_review_reset_v1 AS (
      INSERT INTO vacp_identity_migrations VALUES ('skill-review-reset-v1') ON CONFLICT DO NOTHING RETURNING name
    )
    UPDATE vacp_skill_releases r SET review_status='pending'
      WHERE EXISTS (SELECT 1 FROM skill_review_reset_v1)
        AND r.review_status='approved' AND NOT EXISTS (
        SELECT 1 FROM vacp_skill_scan_jobs j WHERE j.release_id=r.id
      );
    WITH skill_scan_backfill_v1 AS (
      INSERT INTO vacp_identity_migrations VALUES ('skill-scan-backfill-v1') ON CONFLICT DO NOTHING RETURNING name
    )
    INSERT INTO vacp_skill_scan_jobs(release_id,digest)
      SELECT id,encode(sha256(convert_to(content,'UTF8')),'hex') FROM vacp_skill_releases
      WHERE EXISTS (SELECT 1 FROM skill_scan_backfill_v1) AND review_status='pending' ON CONFLICT(release_id) DO NOTHING;
    CREATE TABLE IF NOT EXISTS vacp_mcp_servers (
      id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES vacp_workspaces(id) ON DELETE CASCADE,
      name text NOT NULL, endpoint text NOT NULL, auth text NOT NULL CHECK(auth IN ('none','bearer','header')),
      header text, enabled boolean NOT NULL, secret_cipher text, UNIQUE(workspace_id,name),
      CHECK ((auth='header') = (header IS NOT NULL)),
      CHECK ((auth='none') = (secret_cipher IS NULL))
    );
    CREATE TABLE IF NOT EXISTS vacp_mcp_access (
      id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES vacp_workspaces(id) ON DELETE CASCADE,
      name text NOT NULL, applicant text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
      deleted_at timestamptz, deleted_by uuid
    );
    CREATE INDEX IF NOT EXISTS vacp_mcp_access_workspace ON vacp_mcp_access(workspace_id,created_at DESC);
    CREATE TABLE IF NOT EXISTS vacp_mcp_access_keys (
      id uuid PRIMARY KEY, access_id uuid NOT NULL REFERENCES vacp_mcp_access(id) ON DELETE CASCADE,
      token_hash text NOT NULL UNIQUE, suffix text NOT NULL, issued_by uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(), last_used_at timestamptz,
      revoked_at timestamptz, revoked_by uuid
    );
    CREATE INDEX IF NOT EXISTS vacp_mcp_access_key_parent ON vacp_mcp_access_keys(access_id);
    ALTER TABLE vacp_mock_tasks ADD COLUMN IF NOT EXISTS is_chat boolean NOT NULL DEFAULT false;
    CREATE TABLE IF NOT EXISTS vacp_chat_rooms (
      id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES vacp_workspaces(id) ON DELETE CASCADE,
      kind text NOT NULL CHECK (kind IN ('group','direct')), name text, direct_key text,
      updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(workspace_id,direct_key)
    );
    ALTER TABLE vacp_chat_rooms ADD COLUMN IF NOT EXISTS dsh_teamwork boolean NOT NULL DEFAULT false;
    ALTER TABLE vacp_chat_rooms ADD COLUMN IF NOT EXISTS created_by uuid REFERENCES vacp_users(id) ON DELETE SET NULL;
    CREATE INDEX IF NOT EXISTS vacp_chat_group_creator ON vacp_chat_rooms(workspace_id,created_by) WHERE kind='group';
    CREATE TABLE IF NOT EXISTS vacp_team_room_settings (
      singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
      max_groups_per_member integer NOT NULL DEFAULT 10 CHECK (max_groups_per_member BETWEEN 0 AND 1000)
    );
    ALTER TABLE vacp_team_room_settings
      ADD COLUMN IF NOT EXISTS max_dsh_per_user integer NOT NULL DEFAULT 5 CHECK(max_dsh_per_user BETWEEN 0 AND 1000),
      ADD COLUMN IF NOT EXISTS max_apps_per_user integer NOT NULL DEFAULT 2 CHECK(max_apps_per_user BETWEEN 0 AND 1000);
    INSERT INTO vacp_team_room_settings(singleton) VALUES(true) ON CONFLICT DO NOTHING;
    CREATE TABLE IF NOT EXISTS vacp_chat_people (
      room_id uuid REFERENCES vacp_chat_rooms(id) ON DELETE CASCADE,
      user_id uuid REFERENCES vacp_users(id) ON DELETE CASCADE, PRIMARY KEY(room_id,user_id)
    );
    CREATE INDEX IF NOT EXISTS vacp_chat_people_user ON vacp_chat_people(user_id,room_id);
    CREATE TABLE IF NOT EXISTS vacp_team_completion_counts (
      workspace_id uuid REFERENCES vacp_workspaces(id) ON DELETE CASCADE,
      user_id uuid REFERENCES vacp_users(id) ON DELETE CASCADE,
      member_count bigint NOT NULL DEFAULT 0, leader_count bigint NOT NULL DEFAULT 0,
      PRIMARY KEY (workspace_id,user_id)
    );
    CREATE TABLE IF NOT EXISTS vacp_chat_room_preferences (
      room_id uuid NOT NULL, user_id uuid NOT NULL,
      archived boolean NOT NULL DEFAULT false, label text,
      PRIMARY KEY(room_id,user_id),
      FOREIGN KEY (room_id,user_id) REFERENCES vacp_chat_people(room_id,user_id) ON DELETE CASCADE
    );
    WITH chat_room_creators_v1 AS (
      INSERT INTO vacp_identity_migrations VALUES ('chat-room-creators-v1') ON CONFLICT DO NOTHING RETURNING name
    )
    UPDATE vacp_chat_rooms r SET created_by=p.user_id
      FROM vacp_chat_people p WHERE EXISTS (SELECT 1 FROM chat_room_creators_v1)
        AND p.room_id=r.id AND r.kind='direct' AND r.created_by IS NULL
        AND r.direct_key LIKE 'agent:%' AND split_part(r.direct_key,':',2)=p.user_id::text;
    CREATE TABLE IF NOT EXISTS vacp_chat_agents (
      room_id uuid REFERENCES vacp_chat_rooms(id) ON DELETE CASCADE,
      node_id uuid REFERENCES vacp_mock_nodes(id) ON DELETE CASCADE, PRIMARY KEY(room_id,node_id)
    );
    CREATE TABLE IF NOT EXISTS vacp_team_session_members (
      id uuid PRIMARY KEY, room_id uuid NOT NULL REFERENCES vacp_chat_rooms(id) ON DELETE CASCADE,
      node_id uuid NOT NULL REFERENCES vacp_mock_nodes(id) ON DELETE CASCADE,
      display_name text NOT NULL, duty text NOT NULL CHECK(duty IN ('worker','reviewer')),
      binding text NOT NULL CHECK(binding IN ('fixed','task')), instructions text NOT NULL DEFAULT '',
      version integer NOT NULL DEFAULT 1, UNIQUE(room_id,display_name)
    );
    ALTER TABLE vacp_chat_rooms ADD COLUMN IF NOT EXISTS leader_member_id uuid REFERENCES vacp_team_session_members(id) ON DELETE SET NULL;
    CREATE TABLE IF NOT EXISTS vacp_team_roles (
      id uuid PRIMARY KEY, room_id uuid NOT NULL REFERENCES vacp_chat_rooms(id) ON DELETE CASCADE,
      name text NOT NULL, UNIQUE(room_id,name)
    );
    CREATE TABLE IF NOT EXISTS vacp_team_member_roles (
      member_id uuid NOT NULL REFERENCES vacp_team_session_members(id) ON DELETE CASCADE,
      role_id uuid NOT NULL REFERENCES vacp_team_roles(id) ON DELETE CASCADE, PRIMARY KEY(member_id,role_id)
    );
    ALTER TABLE vacp_mock_nodes ADD COLUMN IF NOT EXISTS dsh_team_members boolean NOT NULL DEFAULT false;
    CREATE OR REPLACE VIEW vacp_team_roster AS
      SELECT a.room_id,a.node_id,a.node_id AS member_id,n.name AS display_name,
        'worker'::text AS duty,'fixed'::text AS binding,''::text AS instructions,0 AS version
      FROM vacp_chat_agents a JOIN vacp_mock_nodes n ON n.id=a.node_id
      UNION ALL SELECT room_id,node_id,id,display_name,duty,binding,instructions,version FROM vacp_team_session_members;
    ALTER TABLE vacp_chat_agents
      ADD COLUMN IF NOT EXISTS display_name text,
      ADD COLUMN IF NOT EXISTS duty text NOT NULL DEFAULT 'worker' CHECK(duty IN ('worker','reviewer')),
      ADD COLUMN IF NOT EXISTS instructions text NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS role_ids uuid[] NOT NULL DEFAULT '{}',
      ADD COLUMN IF NOT EXISTS config_version integer NOT NULL DEFAULT 0;
    ALTER TABLE vacp_chat_agents ADD COLUMN IF NOT EXISTS joined_at timestamptz NOT NULL DEFAULT now();
    ALTER TABLE vacp_team_session_members ADD COLUMN IF NOT EXISTS joined_at timestamptz NOT NULL DEFAULT now();
    CREATE OR REPLACE VIEW vacp_team_roster_v2 AS
      SELECT a.room_id,a.node_id,a.node_id AS member_id,COALESCE(a.display_name,n.name) AS display_name,
        a.duty,'fixed'::text AS binding,a.instructions,0 AS version,a.config_version,a.role_ids,a.joined_at
      FROM vacp_chat_agents a JOIN vacp_mock_nodes n ON n.id=a.node_id
      UNION ALL SELECT room_id,node_id,id,display_name,duty,binding,instructions,version,version,
        ARRAY(SELECT role_id FROM vacp_team_member_roles WHERE member_id=s.id),s.joined_at FROM vacp_team_session_members s;
    CREATE TABLE IF NOT EXISTS vacp_chat_messages (
      id uuid PRIMARY KEY, room_id uuid NOT NULL REFERENCES vacp_chat_rooms(id) ON DELETE CASCADE,
      sender_id uuid NOT NULL REFERENCES vacp_users(id) ON DELETE CASCADE, body text NOT NULL,
      task_id uuid UNIQUE REFERENCES vacp_mock_tasks(id) ON DELETE SET NULL, created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS vacp_chat_messages_recent ON vacp_chat_messages(room_id,created_at DESC,id DESC);
    ALTER TABLE vacp_team_completion_counts ADD COLUMN IF NOT EXISTS member_message_id uuid REFERENCES vacp_chat_messages(id) ON DELETE SET NULL;
    ALTER TABLE vacp_team_completion_counts ADD COLUMN IF NOT EXISTS leader_message_id uuid REFERENCES vacp_chat_messages(id) ON DELETE SET NULL;
    CREATE INDEX IF NOT EXISTS vacp_completion_member_message ON vacp_team_completion_counts(member_message_id) WHERE member_message_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS vacp_completion_leader_message ON vacp_team_completion_counts(leader_message_id) WHERE leader_message_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS vacp_team_files (
      id uuid PRIMARY KEY,
      message_id uuid NOT NULL REFERENCES vacp_chat_messages(id) ON DELETE CASCADE,
      position smallint NOT NULL,
      name text NOT NULL,
      content bytea NOT NULL,
      UNIQUE(message_id,position)
    );
    ALTER TABLE vacp_team_files ADD COLUMN IF NOT EXISTS cached_bytes integer;
    ALTER TABLE vacp_team_files ADD COLUMN IF NOT EXISTS task_id uuid REFERENCES vacp_mock_tasks(id) ON DELETE CASCADE;
    CREATE TABLE IF NOT EXISTS vacp_team_file_cache (
      file_id uuid PRIMARY KEY REFERENCES vacp_team_files(id) ON DELETE CASCADE,
      expires_at timestamptz NOT NULL, payload bytea NOT NULL
    );
    ALTER TABLE vacp_team_file_cache ADD COLUMN IF NOT EXISTS workspace_id uuid REFERENCES vacp_workspaces(id) ON DELETE CASCADE;
    WITH team_file_cache_workspace_v1 AS (
      INSERT INTO vacp_identity_migrations VALUES ('team-file-cache-workspace-v1') ON CONFLICT DO NOTHING RETURNING name
    )
    UPDATE vacp_team_file_cache c SET workspace_id=r.workspace_id
      FROM vacp_team_files f JOIN vacp_chat_messages m ON m.id=f.message_id JOIN vacp_chat_rooms r ON r.id=m.room_id
      WHERE EXISTS (SELECT 1 FROM team_file_cache_workspace_v1)
        AND c.file_id=f.id AND c.workspace_id IS NULL;
    ALTER TABLE vacp_team_file_cache ALTER COLUMN workspace_id SET NOT NULL;
    CREATE INDEX IF NOT EXISTS vacp_team_file_cache_workspace ON vacp_team_file_cache(workspace_id,expires_at);
    CREATE TABLE IF NOT EXISTS vacp_workspace_cache_policy(
      workspace_id uuid PRIMARY KEY REFERENCES vacp_workspaces(id) ON DELETE CASCADE,
      quota_mib integer NOT NULL CHECK (quota_mib BETWEEN 1 AND 65536),
      ttl_hours integer NOT NULL CHECK (ttl_hours BETWEEN 1 AND 8760)
    );
    CREATE INDEX IF NOT EXISTS vacp_team_file_cache_expiry ON vacp_team_file_cache(expires_at);
    ALTER TABLE vacp_chat_rooms
      ADD COLUMN IF NOT EXISTS reply_mode text NOT NULL DEFAULT 'mention' CHECK(reply_mode IN ('mention','leader')),
      ADD COLUMN IF NOT EXISTS leader_node_id uuid REFERENCES vacp_mock_nodes(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS next_sequence bigint NOT NULL DEFAULT 0;
    ALTER TABLE vacp_chat_messages
      ADD COLUMN IF NOT EXISTS sequence bigint,
      ADD COLUMN IF NOT EXISTS sender_name text,
      ADD COLUMN IF NOT EXISTS client_message_id uuid,
      ADD COLUMN IF NOT EXISTS request_digest text,
      ADD COLUMN IF NOT EXISTS reply_to_message_id uuid REFERENCES vacp_chat_messages(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS target_node_id uuid REFERENCES vacp_mock_nodes(id) ON DELETE SET NULL;
    CREATE TABLE IF NOT EXISTS vacp_project_tasks (
      id uuid PRIMARY KEY, room_id uuid NOT NULL, owner_id uuid NOT NULL,
      project_id uuid REFERENCES vacp_projects(id) ON DELETE SET NULL,
      agent_id uuid NOT NULL, title text NOT NULL, goal text NOT NULL,
      criteria text NOT NULL DEFAULT '', context text NOT NULL DEFAULT '',
      last_message_id uuid REFERENCES vacp_chat_messages(id) ON DELETE SET NULL,
      revision integer NOT NULL DEFAULT 1, accepted_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now(),
      FOREIGN KEY (room_id,owner_id) REFERENCES vacp_chat_people(room_id,user_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS vacp_project_task_owner ON vacp_project_tasks(owner_id,room_id,updated_at DESC);
    ALTER TABLE vacp_chat_messages ADD COLUMN IF NOT EXISTS project_task_id uuid REFERENCES vacp_project_tasks(id) ON DELETE SET NULL;
    ALTER TABLE vacp_chat_messages ADD COLUMN IF NOT EXISTS project_requirements jsonb;
    -- Only certify old deliveries when the stored prompt still matches the current brief.
    -- An unverifiable delivery stays visible, but must be dispatched again before review.
    WITH introduced AS (
      INSERT INTO vacp_identity_migrations VALUES ('project-delivery-brief-v1') ON CONFLICT DO NOTHING RETURNING name
    ), briefs AS (
      SELECT id,last_message_id,goal,criteria,context,
        concat_ws(chr(10)||chr(10),'任务目标'||chr(10)||goal,
          '验收标准'||chr(10)||nullif(criteria,''),'长期上下文'||chr(10)||nullif(context,'')) AS prompt
      FROM vacp_project_tasks WHERE last_message_id IS NOT NULL AND EXISTS (SELECT 1 FROM introduced)
    )
    UPDATE vacp_chat_messages m SET project_requirements=jsonb_build_array(b.goal,b.criteria,b.context)
    FROM briefs b WHERE m.id=b.last_message_id AND m.project_task_id=b.id AND m.project_requirements IS NULL AND
      CASE WHEN m.id=b.id THEN b.criteria='' AND b.context='' AND b.goal=coalesce(nullif(m.body,''),'处理原消息中的附件')
      WHEN m.reply_to_message_id IS NULL THEN m.body=b.prompt
      ELSE starts_with(m.body,b.prompt||chr(10)||chr(10)||'本次要求'||chr(10))
        AND cardinality(string_to_array(m.body,chr(10)||chr(10)||'本次要求'||chr(10)))=2 END;
    CREATE INDEX IF NOT EXISTS vacp_project_task_history ON vacp_chat_messages(project_task_id,sequence DESC) WHERE project_task_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS vacp_chat_message_cursor
      ON vacp_chat_messages(room_id,(COALESCE(sequence,-1)),created_at,id);
    CREATE UNIQUE INDEX IF NOT EXISTS vacp_chat_message_replay
      ON vacp_chat_messages(room_id,sender_id,client_message_id) WHERE client_message_id IS NOT NULL;
    ALTER TABLE vacp_mock_tasks ADD COLUMN IF NOT EXISTS team_context jsonb,
      ADD COLUMN IF NOT EXISTS dispatch_until timestamptz,
      ADD COLUMN IF NOT EXISTS parent_task_id uuid REFERENCES vacp_mock_tasks(id) ON DELETE CASCADE,
      ADD COLUMN IF NOT EXISTS delegation_key uuid;
    ALTER TABLE vacp_mock_tasks ADD COLUMN IF NOT EXISTS live_text text,
      ADD COLUMN IF NOT EXISTS live_revision integer NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS team_process jsonb,
      ADD COLUMN IF NOT EXISTS team_git jsonb;
    ALTER TABLE vacp_mock_nodes ADD COLUMN IF NOT EXISTS dsh_team_files boolean NOT NULL DEFAULT false;
    CREATE INDEX IF NOT EXISTS vacp_team_tasks_room ON vacp_mock_tasks ((team_context->>'roomId')) WHERE team_context IS NOT NULL;
    CREATE INDEX IF NOT EXISTS vacp_chat_latest_task
      ON vacp_chat_messages(room_id,(COALESCE(sequence,-1)),created_at,id) WHERE task_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS vacp_team_running_room
      ON vacp_mock_tasks ((team_context->>'roomId'),lease_until) WHERE status='running';
    CREATE INDEX IF NOT EXISTS vacp_team_dispatch_queue ON vacp_mock_tasks(node_id,dispatch_until) WHERE status='queued';
    CREATE UNIQUE INDEX IF NOT EXISTS vacp_team_delegation_key ON vacp_mock_tasks(parent_task_id,delegation_key)
      WHERE parent_task_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS vacp_gateway_upstreams (
      id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES vacp_workspaces(id) ON DELETE CASCADE,
      label text NOT NULL, base_url text NOT NULL, secret_cipher text NOT NULL,
      UNIQUE(workspace_id,id), UNIQUE(workspace_id,label)
    );
    CREATE TABLE IF NOT EXISTS vacp_gateway_routes (
      id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES vacp_workspaces(id) ON DELETE CASCADE,
      alias text NOT NULL, upstream_id uuid NOT NULL, upstream_model text NOT NULL,
      enabled boolean NOT NULL DEFAULT true, UNIQUE(workspace_id,alias), UNIQUE(workspace_id,id),
      FOREIGN KEY(workspace_id,upstream_id) REFERENCES vacp_gateway_upstreams(workspace_id,id)
    );
    DO $upgrade$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='vacp_gateway_routes'::regclass
          AND attname='secret_cipher' AND NOT attisdropped) THEN
        -- The original route UUID is part of the authenticated encryption binding.
        -- Preserve it, even when distinct credentials have the same public URL.
        ALTER TABLE vacp_gateway_routes ADD COLUMN upstream_id uuid;
        INSERT INTO vacp_gateway_upstreams(id,workspace_id,label,base_url,secret_cipher)
          SELECT id,workspace_id,alias,base_url,secret_cipher FROM vacp_gateway_routes;
        UPDATE vacp_gateway_routes SET upstream_id=id;
        ALTER TABLE vacp_gateway_routes ALTER COLUMN upstream_id SET NOT NULL,
          ADD FOREIGN KEY(workspace_id,upstream_id) REFERENCES vacp_gateway_upstreams(workspace_id,id),
          DROP COLUMN base_url, DROP COLUMN secret_cipher;
      END IF;
    END $upgrade$;
    CREATE INDEX IF NOT EXISTS vacp_gateway_routes_upstream ON vacp_gateway_routes(workspace_id,upstream_id);
    ALTER TABLE vacp_gateway_routes
      ADD COLUMN IF NOT EXISTS context_window integer NOT NULL DEFAULT 32768,
      ADD COLUMN IF NOT EXISTS max_output_tokens integer NOT NULL DEFAULT 4096,
      ADD COLUMN IF NOT EXISTS compaction_headroom_tokens integer NOT NULL DEFAULT 4096,
      ADD COLUMN IF NOT EXISTS reasoning_efforts text[] NOT NULL DEFAULT '{}',
      ADD COLUMN IF NOT EXISTS is_default boolean NOT NULL DEFAULT false CHECK (enabled OR NOT is_default),
      ADD COLUMN IF NOT EXISTS supports_image boolean NOT NULL DEFAULT false;
    CREATE UNIQUE INDEX IF NOT EXISTS vacp_gateway_default_route ON vacp_gateway_routes(workspace_id) WHERE is_default;
    CREATE TABLE IF NOT EXISTS vacp_gateway_keys (
      id uuid PRIMARY KEY, workspace_id uuid NOT NULL, route_id uuid NOT NULL,
      label text NOT NULL, prefix text NOT NULL, token_hash text NOT NULL UNIQUE,
      rpm integer NOT NULL CHECK (rpm BETWEEN 1 AND 600), minute_bucket timestamptz,
      minute_count integer NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(), revoked_at timestamptz,
      FOREIGN KEY(workspace_id,route_id) REFERENCES vacp_gateway_routes(workspace_id,id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS vacp_gateway_keys_workspace ON vacp_gateway_keys(workspace_id);
    ALTER TABLE vacp_gateway_keys ADD COLUMN IF NOT EXISTS use_case text;
    CREATE TABLE IF NOT EXISTS vacp_gateway_usage_hourly (
      workspace_id uuid NOT NULL REFERENCES vacp_workspaces(id) ON DELETE CASCADE,
      bucket timestamptz NOT NULL, model text NOT NULL, user_id uuid, use_case text NOT NULL,
      requests bigint NOT NULL, failed bigint NOT NULL, cancelled bigint NOT NULL,
      reported bigint NOT NULL, input_tokens bigint NOT NULL, output_tokens bigint NOT NULL, total_tokens bigint NOT NULL,
      UNIQUE NULLS NOT DISTINCT(workspace_id,bucket,model,user_id,use_case)
    );
    CREATE TABLE IF NOT EXISTS vacp_gateway_plugin_rate (
      workspace_id uuid NOT NULL REFERENCES vacp_workspaces(id) ON DELETE CASCADE,
      user_id uuid NOT NULL REFERENCES vacp_users(id) ON DELETE CASCADE,
      minute_bucket timestamptz NOT NULL,
      minute_count integer NOT NULL,
      PRIMARY KEY (workspace_id,user_id)
    );
    CREATE TABLE IF NOT EXISTS vacp_plugin_pairings (
      code_hash text PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES vacp_workspaces(id) ON DELETE CASCADE,
      user_id uuid NOT NULL REFERENCES vacp_users(id) ON DELETE CASCADE,
      plugin text NOT NULL CHECK (plugin IN ('dsh','opencode')), expires_at timestamptz NOT NULL
    );
    CREATE TABLE IF NOT EXISTS vacp_plugin_sessions (
      id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES vacp_workspaces(id) ON DELETE CASCADE,
      user_id uuid NOT NULL REFERENCES vacp_users(id) ON DELETE CASCADE,
      plugin text NOT NULL CHECK (plugin IN ('dsh','opencode')), device text NOT NULL,
      plugin_version text NOT NULL, token_hash text NOT NULL UNIQUE,
      created_at timestamptz NOT NULL DEFAULT now(), last_seen timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL DEFAULT now()+interval '30 days', revoked_at timestamptz
    );
    CREATE INDEX IF NOT EXISTS vacp_plugin_sessions_workspace ON vacp_plugin_sessions(workspace_id,last_seen DESC);
    CREATE TABLE IF NOT EXISTS vacp_plugin_accounts (
      id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES vacp_users(id) ON DELETE CASCADE,
      plugin text NOT NULL CHECK (plugin IN ('dsh','opencode')), device text NOT NULL,
      plugin_version text NOT NULL, token_hash text NOT NULL UNIQUE,
      expires_at timestamptz NOT NULL DEFAULT now()+interval '30 days'
    );
    DO $migration$
    BEGIN
      INSERT INTO vacp_identity_migrations VALUES ('va-harness-model-client-v1') ON CONFLICT DO NOTHING;
      IF FOUND THEN
        ALTER TABLE vacp_plugin_accounts DROP CONSTRAINT IF EXISTS vacp_plugin_accounts_plugin_check;
        ALTER TABLE vacp_plugin_accounts ADD CONSTRAINT vacp_plugin_accounts_plugin_check
          CHECK (plugin IN ('dsh','opencode','va-harness'));
        ALTER TABLE vacp_plugin_sessions DROP CONSTRAINT IF EXISTS vacp_plugin_sessions_plugin_check;
        ALTER TABLE vacp_plugin_sessions ADD CONSTRAINT vacp_plugin_sessions_plugin_check
          CHECK (plugin IN ('dsh','opencode','va-harness'));
        ALTER TABLE vacp_client_login_codes DROP CONSTRAINT IF EXISTS vacp_client_login_codes_client_check;
        ALTER TABLE vacp_client_login_codes ADD CONSTRAINT vacp_client_login_codes_client_check
          CHECK (client IN ('android','dsh','va-harness'));
      END IF;
    END $migration$;
    ALTER TABLE vacp_plugin_accounts ADD COLUMN IF NOT EXISTS created_at timestamptz;
    ALTER TABLE vacp_plugin_accounts ADD COLUMN IF NOT EXISTS last_seen timestamptz;
    WITH plugin_account_timestamps_v1 AS (
      INSERT INTO vacp_identity_migrations VALUES ('plugin-account-timestamps-v1') ON CONFLICT DO NOTHING RETURNING name
    )
    UPDATE vacp_plugin_accounts
      SET created_at=COALESCE(created_at,expires_at-interval '30 days'),
          last_seen=COALESCE(last_seen,created_at,expires_at-interval '30 days')
      WHERE EXISTS (SELECT 1 FROM plugin_account_timestamps_v1)
        AND (created_at IS NULL OR last_seen IS NULL);
    ALTER TABLE vacp_plugin_accounts ALTER COLUMN created_at SET DEFAULT now(), ALTER COLUMN created_at SET NOT NULL,
      ALTER COLUMN last_seen SET DEFAULT now(), ALTER COLUMN last_seen SET NOT NULL;
    CREATE INDEX IF NOT EXISTS vacp_plugin_accounts_user ON vacp_plugin_accounts(user_id);
    ALTER TABLE vacp_client_login_codes ADD COLUMN IF NOT EXISTS console_allowed boolean NOT NULL DEFAULT false;
    ALTER TABLE vacp_plugin_accounts ADD COLUMN IF NOT EXISTS console_hash text;
    ALTER TABLE vacp_sessions ADD COLUMN IF NOT EXISTS console_account uuid UNIQUE REFERENCES vacp_plugin_accounts(id) ON DELETE CASCADE;
    CREATE OR REPLACE FUNCTION vacp_expire_console() RETURNS trigger LANGUAGE plpgsql AS $fn$
    BEGIN
      DELETE FROM vacp_sessions WHERE console_account=NEW.id;
      RETURN NEW;
    END $fn$;
    CREATE OR REPLACE TRIGGER vacp_console_revocation AFTER UPDATE OF expires_at,console_hash ON vacp_plugin_accounts
      FOR EACH ROW WHEN (NEW.expires_at < OLD.expires_at OR NEW.console_hash IS DISTINCT FROM OLD.console_hash)
      EXECUTE FUNCTION vacp_expire_console();
    CREATE TABLE IF NOT EXISTS vacp_plugin_account_instances (
      account_id uuid NOT NULL REFERENCES vacp_plugin_accounts(id) ON DELETE CASCADE,
      id uuid NOT NULL,
      host_name text NOT NULL,
      plugin_version text NOT NULL,
      last_seen timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(account_id,id)
    );
    ALTER TABLE vacp_plugin_account_instances ADD COLUMN IF NOT EXISTS service_alias text;
    ALTER TABLE vacp_plugin_account_instances ADD COLUMN IF NOT EXISTS closed_at timestamptz;
    -- Keep historical instance dates unknown rather than recording the migration date.
    ALTER TABLE vacp_plugin_account_instances ADD COLUMN IF NOT EXISTS created_at timestamptz;
    ALTER TABLE vacp_plugin_account_instances ALTER COLUMN created_at SET DEFAULT now();
    ALTER TABLE vacp_plugin_accounts ADD COLUMN IF NOT EXISTS closed_at timestamptz;
    ALTER TABLE vacp_plugin_sessions ADD COLUMN IF NOT EXISTS hidden_at timestamptz;
    CREATE TABLE IF NOT EXISTS vacp_agent_workspace_devices (
      workspace_id uuid NOT NULL REFERENCES vacp_workspaces(id) ON DELETE CASCADE,
      account_id uuid NOT NULL REFERENCES vacp_plugin_accounts(id) ON DELETE CASCADE,
      instance_id uuid NOT NULL, closed_at timestamptz,
      PRIMARY KEY(workspace_id,account_id,instance_id)
    );
    CREATE INDEX IF NOT EXISTS vacp_plugin_instances_account_seen
      ON vacp_plugin_account_instances(account_id,last_seen DESC);
    CREATE TABLE IF NOT EXISTS vacp_agent_tags (
      workspace_id uuid NOT NULL REFERENCES vacp_workspaces(id) ON DELETE CASCADE,
      id uuid NOT NULL,
      name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 32),
      color text NOT NULL CHECK (color ~ '^#[0-9a-f]{6}$'),
      PRIMARY KEY(workspace_id,id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS vacp_agent_tag_name ON vacp_agent_tags(workspace_id,lower(name));
    CREATE TABLE IF NOT EXISTS vacp_agent_instance_tags (
      workspace_id uuid NOT NULL,
      user_id uuid NOT NULL REFERENCES vacp_users(id) ON DELETE CASCADE,
      instance_id uuid NOT NULL,
      tag_id uuid NOT NULL,
      PRIMARY KEY(workspace_id,user_id,instance_id,tag_id),
      FOREIGN KEY (workspace_id,tag_id) REFERENCES vacp_agent_tags(workspace_id,id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS vacp_agent_instance_tag_lookup ON vacp_agent_instance_tags(workspace_id,tag_id);
    ALTER TABLE vacp_mock_nodes ADD COLUMN IF NOT EXISTS dsh_account_id uuid REFERENCES vacp_plugin_accounts(id) ON DELETE CASCADE,
      ADD COLUMN IF NOT EXISTS dsh_instance_id uuid;
    CREATE UNIQUE INDEX IF NOT EXISTS vacp_team_dsh_node ON vacp_mock_nodes(workspace_id,dsh_account_id,dsh_instance_id)
      WHERE dsh_account_id IS NOT NULL;
    ALTER TABLE vacp_mock_tasks ADD COLUMN IF NOT EXISTS runtime_error text;
    ALTER TABLE vacp_plugin_sessions ADD COLUMN IF NOT EXISTS account_id uuid
      REFERENCES vacp_plugin_accounts(id) ON DELETE CASCADE;
    CREATE INDEX IF NOT EXISTS vacp_plugin_sessions_account ON vacp_plugin_sessions(account_id);
    CREATE TABLE IF NOT EXISTS vacp_plugin_workspace_revocations (
      account_id uuid NOT NULL REFERENCES vacp_plugin_accounts(id) ON DELETE CASCADE,
      workspace_id uuid NOT NULL REFERENCES vacp_workspaces(id) ON DELETE CASCADE,
      PRIMARY KEY(account_id,workspace_id)
    );
    ALTER TABLE vacp_mock_nodes ADD COLUMN IF NOT EXISTS dsh_team_shared boolean NOT NULL DEFAULT false;
    WITH agent_workspace_devices_v1 AS (
      INSERT INTO vacp_identity_migrations VALUES ('agent-workspace-devices-v1') ON CONFLICT DO NOTHING RETURNING name
    )
    INSERT INTO vacp_agent_workspace_devices(workspace_id,account_id,instance_id)
      SELECT workspace_id,dsh_account_id,dsh_instance_id FROM vacp_mock_nodes
      WHERE EXISTS (SELECT 1 FROM agent_workspace_devices_v1)
        AND dsh_account_id IS NOT NULL AND dsh_instance_id IS NOT NULL ON CONFLICT DO NOTHING;
    CREATE OR REPLACE VIEW vacp_available_team_nodes AS
      SELECT n.id,n.workspace_id,n.name,n.last_seen,n.dsh_account_id,n.dsh_instance_id,n.dsh_team_files,
        n.dsh_team_members,n.dsh_team_shared,a.user_id AS owner_id,u.email AS owner_email,i.host_name,i.service_alias
      FROM vacp_mock_nodes n LEFT JOIN vacp_plugin_accounts a ON a.id=n.dsh_account_id
      LEFT JOIN vacp_users u ON u.id=a.user_id
      LEFT JOIN vacp_plugin_account_instances i ON i.account_id=a.id AND i.id=n.dsh_instance_id
      WHERE n.dsh_account_id IS NULL OR (n.last_seen IS NOT NULL AND a.expires_at>now() AND i.closed_at IS NULL
        AND NOT EXISTS(SELECT 1 FROM vacp_agent_workspace_devices d WHERE d.workspace_id=n.workspace_id AND d.account_id=a.id AND d.instance_id=n.dsh_instance_id AND d.closed_at IS NOT NULL)
        AND EXISTS(SELECT 1 FROM vacp_members m WHERE m.user_id=a.user_id AND m.workspace_id=n.workspace_id AND m.role<>'viewer')
        AND NOT EXISTS(SELECT 1 FROM vacp_plugin_workspace_revocations v WHERE v.account_id=a.id AND v.workspace_id=n.workspace_id));
    WITH plugin_revocations_v1 AS (
      INSERT INTO vacp_identity_migrations VALUES ('plugin-revocations-v1') ON CONFLICT DO NOTHING RETURNING name
    )
    INSERT INTO vacp_plugin_workspace_revocations(account_id,workspace_id)
      SELECT account_id,workspace_id FROM (
        SELECT DISTINCT ON (account_id,workspace_id) account_id,workspace_id,revoked_at
        FROM vacp_plugin_sessions WHERE account_id IS NOT NULL
        ORDER BY account_id,workspace_id,created_at DESC,id DESC
      ) latest WHERE EXISTS (SELECT 1 FROM plugin_revocations_v1) AND revoked_at IS NOT NULL ON CONFLICT DO NOTHING;
    CREATE OR REPLACE FUNCTION vacp_revoke_plugin_password_sessions() RETURNS trigger LANGUAGE plpgsql AS $fn$
    BEGIN
      DELETE FROM vacp_plugin_accounts WHERE user_id=NEW.id;
      RETURN NULL;
    END;
    $fn$;
    DROP TRIGGER IF EXISTS vacp_plugin_password_changed ON vacp_users;
    CREATE TRIGGER vacp_plugin_password_changed AFTER UPDATE OF salt,secret ON vacp_users
      FOR EACH ROW WHEN (OLD.salt IS DISTINCT FROM NEW.salt OR OLD.secret IS DISTINCT FROM NEW.secret)
      EXECUTE FUNCTION vacp_revoke_plugin_password_sessions();
    CREATE OR REPLACE FUNCTION vacp_revoke_member_plugin_access() RETURNS trigger LANGUAGE plpgsql AS $fn$
    BEGIN
      IF TG_OP = 'DELETE' OR (NEW.role = 'viewer' AND OLD.role <> 'viewer') THEN
        DELETE FROM vacp_plugin_pairings WHERE workspace_id=OLD.workspace_id AND user_id=OLD.user_id;
        UPDATE vacp_plugin_sessions SET revoked_at=now()
          WHERE workspace_id=OLD.workspace_id AND user_id=OLD.user_id AND revoked_at IS NULL;
      END IF;
      RETURN NULL;
    END;
    $fn$;
    DROP TRIGGER IF EXISTS vacp_member_plugin_access ON vacp_members;
    CREATE TRIGGER vacp_member_plugin_access AFTER DELETE OR UPDATE OF role ON vacp_members
      FOR EACH ROW EXECUTE FUNCTION vacp_revoke_member_plugin_access();
    CREATE TABLE IF NOT EXISTS vacp_plugin_profiles (
      workspace_id uuid NOT NULL REFERENCES vacp_workspaces(id) ON DELETE CASCADE,
      plugin text NOT NULL CHECK(plugin IN ('dsh','opencode')),
      route_id uuid, skill_ids uuid[] NOT NULL DEFAULT '{}', mcp_ids uuid[] NOT NULL DEFAULT '{}',
      rpm integer NOT NULL DEFAULT 30 CHECK(rpm BETWEEN 1 AND 600),
      PRIMARY KEY(workspace_id,plugin),
      FOREIGN KEY(workspace_id,route_id) REFERENCES vacp_gateway_routes(workspace_id,id) ON DELETE CASCADE
    );
    ALTER TABLE vacp_gateway_keys ADD COLUMN IF NOT EXISTS plugin_session_id uuid
      REFERENCES vacp_plugin_sessions(id) ON DELETE CASCADE;
    CREATE INDEX IF NOT EXISTS vacp_gateway_keys_plugin_session ON vacp_gateway_keys(plugin_session_id)
      WHERE plugin_session_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS vacp_plugin_github_sources (
      workspace_id uuid NOT NULL REFERENCES vacp_workspaces(id) ON DELETE CASCADE,
      repo_id bigint NOT NULL,
      host text NOT NULL CHECK(host IN ('dsh','opencode')),
      source jsonb NOT NULL,
      added_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(workspace_id,repo_id,host)
    );
    CREATE TABLE IF NOT EXISTS vacp_plugin_github_releases (
      workspace_id uuid NOT NULL,
      repo_id bigint NOT NULL,
      host text NOT NULL,
      release jsonb NOT NULL,
      content bytea NOT NULL CHECK(octet_length(content) BETWEEN 1 AND 12582912),
      PRIMARY KEY(workspace_id,repo_id,host),
      FOREIGN KEY(workspace_id,repo_id,host)
        REFERENCES vacp_plugin_github_sources(workspace_id,repo_id,host) ON DELETE CASCADE
    );
    -- 安装包正文已外置到文件系统（plugin-release-assets/），content 仅保留给存量 bytea 懒迁移。
    ALTER TABLE vacp_plugin_github_releases ALTER COLUMN content DROP NOT NULL;
    CREATE TABLE IF NOT EXISTS vacp_remote_prompts (
      workspace_id uuid NOT NULL REFERENCES vacp_workspaces(id) ON DELETE CASCADE,
      user_id uuid NOT NULL REFERENCES vacp_users(id) ON DELETE CASCADE,
      id uuid NOT NULL,
      fingerprint text NOT NULL,
      status text NOT NULL CHECK(status IN ('pending','accepted','rejected','unknown')),
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(workspace_id,user_id,id)
    );
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='vacp_remote_prompts'::regclass
        AND conname='vacp_remote_prompts_pkey') THEN
        ALTER TABLE vacp_remote_prompts DROP CONSTRAINT vacp_remote_prompts_pkey;
        ALTER TABLE vacp_remote_prompts ALTER COLUMN workspace_id DROP NOT NULL;
        ALTER TABLE vacp_remote_prompts ADD CONSTRAINT vacp_remote_prompts_scope_key
          UNIQUE NULLS NOT DISTINCT (workspace_id,user_id,id);
      END IF;
    END $$;
    ALTER TABLE vacp_remote_prompts ADD COLUMN IF NOT EXISTS wire_id uuid,
      ADD COLUMN IF NOT EXISTS device_route text, ADD COLUMN IF NOT EXISTS native_session text;
    CREATE UNIQUE INDEX IF NOT EXISTS vacp_remote_prompt_wire ON vacp_remote_prompts(wire_id) WHERE wire_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS vacp_remote_prompt_sent ON vacp_remote_prompts(user_id,device_route,workspace_id,native_session,created_at DESC) WHERE status='accepted';
    CREATE TABLE IF NOT EXISTS vacp_file_relay_settings (
      singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
      enabled boolean NOT NULL DEFAULT true,
      max_files integer NOT NULL DEFAULT 3 CHECK(max_files BETWEEN 1 AND 3),
      max_total_kib integer NOT NULL DEFAULT 20480,
      max_concurrent integer NOT NULL DEFAULT 4 CHECK(max_concurrent BETWEEN 1 AND 16)
    );
    INSERT INTO vacp_file_relay_settings(singleton) VALUES(true) ON CONFLICT DO NOTHING;
    ALTER TABLE vacp_file_relay_settings ADD COLUMN IF NOT EXISTS download_kib integer NOT NULL DEFAULT 20480 CHECK(download_kib BETWEEN 1 AND 262144);
    ALTER TABLE vacp_file_relay_settings ALTER COLUMN download_kib SET DEFAULT 20480,
      ALTER COLUMN max_total_kib SET DEFAULT 20480,
      DROP CONSTRAINT IF EXISTS vacp_file_relay_settings_max_total_kib_check;
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='vacp_file_relay_settings'::regclass AND conname='relay_upload_limit') THEN
        ALTER TABLE vacp_file_relay_settings ADD CONSTRAINT relay_upload_limit CHECK(max_total_kib BETWEEN 1 AND 20480);
      END IF;
    END $$;
    CREATE TABLE IF NOT EXISTS vacp_upload_parts (
      workspace_id uuid REFERENCES vacp_workspaces(id) ON DELETE CASCADE,
      user_id uuid NOT NULL REFERENCES vacp_users(id) ON DELETE CASCADE,
      target text NOT NULL, upload_id uuid NOT NULL, part integer NOT NULL, payload bytea NOT NULL,
      expires_at timestamptz NOT NULL DEFAULT now()+interval '30 minutes',
      PRIMARY KEY(user_id,upload_id,part)
    );
    CREATE INDEX IF NOT EXISTS vacp_upload_parts_expiry ON vacp_upload_parts(expires_at);
    CREATE INDEX IF NOT EXISTS vacp_upload_parts_workspace ON vacp_upload_parts(workspace_id);
    CREATE TABLE IF NOT EXISTS vacp_android_update_settings (
      singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
      enabled boolean NOT NULL DEFAULT false
    );
    INSERT INTO vacp_android_update_settings(singleton) VALUES(true) ON CONFLICT DO NOTHING;
    ALTER TABLE vacp_plugin_sessions ADD COLUMN IF NOT EXISTS purpose text NOT NULL DEFAULT 'default'
      CHECK (purpose IN ('default','resources'));
    COMMIT;
  `)
}
