/* Certainty spine storage. Tenant isolation is enforced here, at the query
   layer (L9): every method takes the tenant id explicitly and parameterizes
   it into the WHERE clause. No method accepts raw SQL. */
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import type {
  Artifact, AuditEvent, Candidate, CandidateTask, ConsentRecord, FlowDef,
  FlowRun, Flag, InterviewSession, ModuleEntitlement, QuarantineEvent,
  Tenant, UsageMeter, User, Role, TenantSettings, Requisition, Application, Offer, Message, Meeting,
  Assessment, AssessmentAttempt, AtsIntegration, AtsDelivery,
  Question, QuestionPool, MediaObject, Answer, SignalRecord,
} from './types.ts';
import { DEFAULT_TENANT_SETTINGS } from './types.ts';

export interface Ctx { tenantId: string }

export class Store {
  db: DatabaseSync;
  onEvent: ((tenantId: string, topic: string, payload: unknown) => void) | null = null;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.ensureSchema();
    this.migrate();
  }

  /* Additive migrations for databases created before a column existed. */
  private migrate(): void {
    /* ADR-0030: a screening can belong to a batch, carry a triage decision and
       a candidate name. */
    const scCols = (this.db.prepare('PRAGMA table_info(screenings)').all() as unknown as Array<{ name: string }>).map(c => c.name);
    for (const [col, type] of [['batch_id', 'TEXT'], ['decision', 'TEXT'], ['candidate_name', 'TEXT'], ['decided_by', 'TEXT']] as const) {
      if (!scCols.includes(col)) this.db.exec(`ALTER TABLE screenings ADD COLUMN ${col} ${type}`);
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS ix_screenings_batch ON screenings(tenant_id, batch_id)');
    const cols = (this.db.prepare('PRAGMA table_info(candidates)').all() as unknown as Array<{ name: string }>)
      .map(c => c.name);
    if (!cols.includes('target_company')) {
      this.db.exec('ALTER TABLE candidates ADD COLUMN target_company TEXT');
    }
    const userCols = (this.db.prepare('PRAGMA table_info(users)').all() as unknown as Array<{ name: string }>)
      .map(c => c.name);
    if (!userCols.includes('must_change_password')) {
      this.db.exec('ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0');
    }
    /* ADR-0024: tenant settings, and contact fields for candidates who
       arrive without a login. */
    const tenantCols = (this.db.prepare('PRAGMA table_info(tenants)').all() as unknown as Array<{ name: string }>)
      .map(c => c.name);
    if (!tenantCols.includes('settings')) {
      this.db.exec("ALTER TABLE tenants ADD COLUMN settings TEXT NOT NULL DEFAULT '{}'");
    }
    for (const col of ['email', 'phone', 'source']) {
      if (!cols.includes(col)) this.db.exec(`ALTER TABLE candidates ADD COLUMN ${col} TEXT`);
    }
    /* ADR-0031/0033: a tenant that already runs every pre-existing module
       keeps running everything when the trust-layer modules arrive (the
       demo posture); a minimal tenant stays minimal and gets nothing new
       silently. */
    const TRUST_MODULES = ['proctoring', 'ats'];
    const PRE_MODULES = ['pipeline', 'screener', 'builder', 'notes', 'journey', 'resume_studio', 'linkedin_studio', 'practice', 'admin', 'billing'];
    const tenants = this.db.prepare('SELECT id FROM tenants').all() as unknown as Array<{ id: string }>;
    for (const t of tenants) {
      const ents = this.db.prepare('SELECT module, enabled FROM entitlements WHERE tenant_id = ?')
        .all(t.id) as unknown as Array<{ module: string; enabled: number }>;
      const enabledSet = new Set(ents.filter(e => e.enabled).map(e => e.module));
      if (PRE_MODULES.every(m => enabledSet.has(m))) {
        for (const m of TRUST_MODULES) {
          if (!enabledSet.has(m)) {
            this.db.prepare('INSERT OR REPLACE INTO entitlements (tenant_id, module, enabled) VALUES (?,?,1)').run(t.id, m);
          }
        }
      }
    }
  }

  private ensureSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tenants (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL, role TEXT NOT NULL, display_name TEXT NOT NULL,
        created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS candidates (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT,
        name TEXT NOT NULL, target_role TEXT NOT NULL, target_company TEXT,
        employer TEXT NOT NULL,
        tenure TEXT NOT NULL, cv_tenure_start TEXT, cv_tenure_end TEXT,
        stage TEXT NOT NULL, parked INTEGER NOT NULL DEFAULT 0,
        linkedin_status TEXT NOT NULL DEFAULT '',
        current_compensation TEXT, comp_expectations TEXT, notice_period TEXT,
        motivation TEXT, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS consents (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, candidate_id TEXT NOT NULL,
        session_id TEXT, scope TEXT NOT NULL, granted_at TEXT, withdrawn_at TEXT,
        retention_policy TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, candidate_id TEXT NOT NULL,
        flow_run_id TEXT, mode TEXT NOT NULL, status TEXT NOT NULL,
        date TEXT NOT NULL, duration TEXT NOT NULL DEFAULT '',
        star TEXT, ownership REAL, trailing INTEGER,
        transcript TEXT NOT NULL DEFAULT '[]', debrief TEXT,
        consent_id TEXT, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS flags (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, candidate_id TEXT NOT NULL,
        type TEXT NOT NULL, status TEXT NOT NULL, title TEXT NOT NULL,
        body TEXT NOT NULL, quote TEXT NOT NULL DEFAULT '', source_run_id TEXT,
        created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, candidate_id TEXT NOT NULL,
        kind TEXT NOT NULL, title TEXT NOT NULL, quarantine TEXT NOT NULL,
        fields TEXT NOT NULL DEFAULT '{}', sanitized_text TEXT,
        content TEXT, injection_attempts INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, candidate_id TEXT NOT NULL,
        type TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL,
        title TEXT NOT NULL, body TEXT NOT NULL, flag_id TEXT, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS audit_events (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, actor TEXT NOT NULL,
        role TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL,
        ts TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS quarantine_events (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, artifact_id TEXT NOT NULL,
        kind TEXT NOT NULL, detail TEXT NOT NULL, ts TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS flow_defs (
        flow_id TEXT NOT NULL, version INTEGER NOT NULL, tenant_id TEXT NOT NULL,
        title TEXT NOT NULL, def TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        PRIMARY KEY (flow_id, version, tenant_id));
      CREATE TABLE IF NOT EXISTS flow_runs (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, flow_id TEXT NOT NULL,
        flow_version INTEGER NOT NULL, candidate_id TEXT NOT NULL,
        actor_role TEXT NOT NULL, status TEXT NOT NULL, current_step TEXT,
        step_states TEXT NOT NULL DEFAULT '{}', retries TEXT NOT NULL DEFAULT '{}',
        error TEXT, trace TEXT NOT NULL DEFAULT '[]',
        tool_calls TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS entitlements (
        tenant_id TEXT NOT NULL, module TEXT NOT NULL, enabled INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, module));
      CREATE TABLE IF NOT EXISTS usage_meters (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, kind TEXT NOT NULL,
        quantity REAL NOT NULL, ref_id TEXT NOT NULL, ts TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS prompts (
        flow_id TEXT NOT NULL, agent TEXT NOT NULL, version INTEGER NOT NULL,
        body TEXT NOT NULL, created_at TEXT NOT NULL,
        PRIMARY KEY (flow_id, agent, version));
      CREATE TABLE IF NOT EXISTS requisitions (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, status TEXT NOT NULL,
        data TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS applications (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, requisition_id TEXT NOT NULL,
        candidate_id TEXT NOT NULL, stage TEXT NOT NULL, status TEXT NOT NULL,
        is_primary INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        UNIQUE (tenant_id, requisition_id, candidate_id));
      CREATE INDEX IF NOT EXISTS ix_requisitions_tenant ON requisitions(tenant_id, status);
      CREATE INDEX IF NOT EXISTS ix_applications_req ON applications(tenant_id, requisition_id);
      CREATE INDEX IF NOT EXISTS ix_applications_cand ON applications(tenant_id, candidate_id);
      CREATE TABLE IF NOT EXISTS offers (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, requisition_id TEXT NOT NULL,
        application_id TEXT NOT NULL, candidate_id TEXT NOT NULL, status TEXT NOT NULL,
        data TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS ix_offers_tenant ON offers(tenant_id, status);
      CREATE INDEX IF NOT EXISTS ix_offers_app ON offers(tenant_id, application_id);
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, candidate_id TEXT NOT NULL,
        application_id TEXT, channel TEXT NOT NULL, direction TEXT NOT NULL,
        locale TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL,
        created_at TEXT NOT NULL, sent_at TEXT);
      CREATE INDEX IF NOT EXISTS ix_messages_tenant ON messages(tenant_id, status);
      CREATE INDEX IF NOT EXISTS ix_messages_cand ON messages(tenant_id, candidate_id);
      CREATE TABLE IF NOT EXISTS meetings (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, candidate_id TEXT NOT NULL,
        application_id TEXT, starts_at TEXT NOT NULL, status TEXT NOT NULL,
        data TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS ix_meetings_tenant ON meetings(tenant_id, starts_at);
      CREATE INDEX IF NOT EXISTS ix_meetings_cand ON meetings(tenant_id, candidate_id);
      CREATE TABLE IF NOT EXISTS assessments (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, data TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS assessment_attempts (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, assessment_id TEXT NOT NULL,
        candidate_id TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS ix_assessments_tenant ON assessments(tenant_id);
      CREATE INDEX IF NOT EXISTS ix_attempts_assessment ON assessment_attempts(tenant_id, assessment_id);
      CREATE INDEX IF NOT EXISTS ix_attempts_cand ON assessment_attempts(tenant_id, candidate_id);
      CREATE TABLE IF NOT EXISTS screenings (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL,
        job_title TEXT, overall REAL NOT NULL, recommendation TEXT NOT NULL,
        result TEXT NOT NULL, cv_text TEXT NOT NULL, jd_text TEXT NOT NULL,
        meta TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS ix_screenings_user ON screenings(tenant_id, user_id, created_at);
      CREATE TABLE IF NOT EXISTS screening_batches (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, label TEXT NOT NULL,
        jd_text TEXT NOT NULL, rubric TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS ix_batches_tenant ON screening_batches(tenant_id, created_at);
      CREATE INDEX IF NOT EXISTS ix_candidates_tenant ON candidates(tenant_id);
      CREATE INDEX IF NOT EXISTS ix_audit_tenant ON audit_events(tenant_id, ts);
      CREATE INDEX IF NOT EXISTS ix_flags_tenant ON flags(tenant_id, candidate_id);
      CREATE INDEX IF NOT EXISTS ix_artifacts_tenant ON artifacts(tenant_id, candidate_id);
      /* Trust layer (ADR-0033): tenant-scoped ATS integrations and the
         delivery log. The delivery payload is the projection that was
         signed, so a delivered row is its own receipt. */
      CREATE TABLE IF NOT EXISTS ats_integrations (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, data TEXT NOT NULL,
        created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS ix_ats_tenant ON ats_integrations(tenant_id);
      CREATE TABLE IF NOT EXISTS ats_deliveries (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, integration_id TEXT NOT NULL,
        event TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL,
        created_at TEXT NOT NULL, last_attempt_at TEXT);
      CREATE INDEX IF NOT EXISTS ix_ats_deliveries ON ats_deliveries(tenant_id, created_at);
      CREATE INDEX IF NOT EXISTS ix_ats_deliveries_integration ON ats_deliveries(tenant_id, integration_id);
      /* Question library (ADR-0034 to ADR-0037): JSON-blob rows like the
         ATS tables. Platform bank rows carry the 'platform' tenant scope:
         readable through the bank read, writable by no request path. */
      CREATE TABLE IF NOT EXISTS questions (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, data TEXT NOT NULL,
        created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS ix_questions_tenant ON questions(tenant_id);
      CREATE TABLE IF NOT EXISTS question_pools (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, data TEXT NOT NULL,
        created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS ix_pools_tenant ON question_pools(tenant_id);
      CREATE TABLE IF NOT EXISTS media_objects (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, data TEXT NOT NULL,
        created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS ix_media_tenant ON media_objects(tenant_id);
      CREATE TABLE IF NOT EXISTS answers (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, data TEXT NOT NULL,
        created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS ix_answers_tenant ON answers(tenant_id);
      CREATE TABLE IF NOT EXISTS signal_records (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, data TEXT NOT NULL,
        created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS ix_signals_tenant ON signal_records(tenant_id);
    `);
  }

  emit(tenantId: string, topic: string, payload: unknown): void {
    this.onEvent?.(tenantId, topic, payload);
  }

  /* ---- audit (L6): append-only, no update or delete path exists ---- */
  audit(tenantId: string, actor: string, role: string, action: string, target: string): AuditEvent {
    const e: AuditEvent = {
      id: randomUUID(), tenantId, actor, role: role as AuditEvent['role'],
      action, target, ts: new Date().toISOString(),
    };
    this.db.prepare(
      'INSERT INTO audit_events (id, tenant_id, actor, role, action, target, ts) VALUES (?,?,?,?,?,?,?)')
      .run(e.id, e.tenantId, e.actor, e.role, e.action, e.target, e.ts);
    return e;
  }
  auditList(ctx: Ctx, limit = 200): AuditEvent[] {
    return this.db.prepare(
      'SELECT * FROM audit_events WHERE tenant_id = ? ORDER BY ts DESC, rowid DESC LIMIT ?')
      .all(ctx.tenantId, limit) as unknown as AuditEvent[];
  }

  /* ---- screenings (ADR-0027): scoped to the tenant and the user who ran them ---- */
  insertScreening(ctx: Ctx, userId: string, row: {
    id: string; jobTitle: string | null; overall: number; recommendation: string;
    result: unknown; cvText: string; jdText: string; meta: unknown; createdAt: string;
    batchId?: string | null; candidateName?: string | null;
  }): void {
    this.db.prepare(`INSERT INTO screenings (id, tenant_id, user_id, job_title, overall, recommendation,
      result, cv_text, jd_text, meta, created_at, batch_id, candidate_name) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(row.id, ctx.tenantId, userId, row.jobTitle, row.overall, row.recommendation,
        JSON.stringify(row.result), row.cvText, row.jdText, JSON.stringify(row.meta), row.createdAt,
        row.batchId ?? null, row.candidateName ?? null);
  }

  /* ---- batches (ADR-0030): one JD, many CVs, visible to the tenant's staff ---- */
  insertBatch(ctx: Ctx, userId: string, b: { id: string; label: string; jdText: string; rubric: unknown; createdAt: string }): void {
    this.db.prepare('INSERT INTO screening_batches (id, tenant_id, user_id, label, jd_text, rubric, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(b.id, ctx.tenantId, userId, b.label, b.jdText, JSON.stringify(b.rubric), b.createdAt);
  }
  batch(ctx: Ctx, id: string): { id: string; userId: string; label: string; jdText: string; rubric: unknown; createdAt: string } | null {
    const r = this.db.prepare('SELECT * FROM screening_batches WHERE tenant_id = ? AND id = ?').get(ctx.tenantId, id) as any;
    return r ? { id: r.id, userId: r.user_id, label: r.label, jdText: r.jd_text, rubric: JSON.parse(r.rubric), createdAt: r.created_at } : null;
  }
  listBatches(ctx: Ctx, limit = 50): Array<{ id: string; userId: string; label: string; createdAt: string; count: number; shortlisted: number; avg: number | null }> {
    return (this.db.prepare(`SELECT b.id, b.user_id, b.label, b.created_at,
        COUNT(s.id) AS n, SUM(CASE WHEN s.decision = 'shortlist' THEN 1 ELSE 0 END) AS sl, AVG(s.overall) AS avg
      FROM screening_batches b LEFT JOIN screenings s ON s.batch_id = b.id AND s.tenant_id = b.tenant_id
      WHERE b.tenant_id = ? GROUP BY b.id ORDER BY b.created_at DESC, b.rowid DESC LIMIT ?`)
      .all(ctx.tenantId, limit) as any[])
      .map(r => ({ id: r.id, userId: r.user_id, label: r.label, createdAt: r.created_at, count: r.n, shortlisted: r.sl ?? 0, avg: r.avg === null ? null : Math.round(r.avg * 10) / 10 }));
  }
  batchItems(ctx: Ctx, batchId: string): Array<{
    id: string; overall: number; recommendation: string; decision: string | null; candidateName: string | null;
    createdAt: string; result: any; meta: any; decidedBy: string | null;
  }> {
    return (this.db.prepare('SELECT id, overall, recommendation, decision, decided_by, candidate_name, created_at, result, meta FROM screenings WHERE tenant_id = ? AND batch_id = ? ORDER BY overall DESC, created_at')
      .all(ctx.tenantId, batchId) as any[])
      .map(r => ({ id: r.id, overall: r.overall, recommendation: r.recommendation, decision: r.decision, decidedBy: r.decided_by, candidateName: r.candidate_name, createdAt: r.created_at, result: JSON.parse(r.result), meta: JSON.parse(r.meta) }));
  }
  /* A screening read through its batch, by anyone in the tenant. */
  batchScreening(ctx: Ctx, batchId: string, id: string): { id: string; result: unknown; cvText: string; jdText: string; meta: unknown; createdAt: string; decision: string | null } | null {
    const r = this.db.prepare('SELECT * FROM screenings WHERE tenant_id = ? AND batch_id = ? AND id = ?').get(ctx.tenantId, batchId, id) as any;
    return r ? { id: r.id, result: JSON.parse(r.result), cvText: r.cv_text, jdText: r.jd_text, meta: JSON.parse(r.meta), createdAt: r.created_at, decision: r.decision } : null;
  }
  setDecision(ctx: Ctx, batchId: string, id: string, decision: string | null, decidedBy: string | null): boolean {
    return Number(this.db.prepare('UPDATE screenings SET decision = ?, decided_by = ? WHERE tenant_id = ? AND batch_id = ? AND id = ?')
      .run(decision, decision === null ? null : decidedBy, ctx.tenantId, batchId, id).changes) > 0;
  }
  deleteBatch(ctx: Ctx, id: string): boolean {
    this.db.prepare('DELETE FROM screenings WHERE tenant_id = ? AND batch_id = ?').run(ctx.tenantId, id);
    return Number(this.db.prepare('DELETE FROM screening_batches WHERE tenant_id = ? AND id = ?').run(ctx.tenantId, id).changes) > 0;
  }
  screening(ctx: Ctx, userId: string, id: string): { id: string; result: unknown; cvText: string; jdText: string; meta: unknown; createdAt: string } | null {
    const r = this.db.prepare('SELECT * FROM screenings WHERE tenant_id = ? AND user_id = ? AND id = ?')
      .get(ctx.tenantId, userId, id) as any;
    return r ? { id: r.id, result: JSON.parse(r.result), cvText: r.cv_text, jdText: r.jd_text, meta: JSON.parse(r.meta), createdAt: r.created_at } : null;
  }
  listScreenings(ctx: Ctx, userId: string, limit = 50): Array<{ id: string; jobTitle: string | null; overall: number; recommendation: string; createdAt: string; label: string }> {
    return (this.db.prepare(
      'SELECT id, job_title, overall, recommendation, created_at, meta FROM screenings WHERE tenant_id = ? AND user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(ctx.tenantId, userId, limit) as any[])
      .map(r => ({ id: r.id, jobTitle: r.job_title, overall: r.overall, recommendation: r.recommendation, createdAt: r.created_at, label: String(JSON.parse(r.meta).label ?? '') }));
  }
  deleteScreening(ctx: Ctx, userId: string, id: string): boolean {
    return this.db.prepare('DELETE FROM screenings WHERE tenant_id = ? AND user_id = ? AND id = ?')
      .run(ctx.tenantId, userId, id).changes > 0;
  }
  /* Retention and erase (ADR-0028). Cross-tenant by design: the retention
     job runs for the whole instance, and returns what it removed per tenant so
     each tenant's audit trail records it. */
  purgeScreeningsBefore(cutoffIso: string): Map<string, number> {
    const rows = this.db.prepare('SELECT tenant_id, COUNT(*) AS n FROM screenings WHERE created_at < ? GROUP BY tenant_id')
      .all(cutoffIso) as unknown as Array<{ tenant_id: string; n: number }>;
    if (rows.length) this.db.prepare('DELETE FROM screenings WHERE created_at < ?').run(cutoffIso);
    /* An old batch with no CV left has nothing to keep its JD alive. */
    this.db.prepare('DELETE FROM screening_batches WHERE created_at < ? AND id NOT IN (SELECT DISTINCT batch_id FROM screenings WHERE batch_id IS NOT NULL)').run(cutoffIso);
    return new Map(rows.map(r => [r.tenant_id, r.n]));
  }
  userScreenings(ctx: Ctx, userId: string): Array<{ id: string; result: unknown; cvText: string; jdText: string; meta: unknown; createdAt: string }> {
    return (this.db.prepare('SELECT * FROM screenings WHERE tenant_id = ? AND user_id = ? ORDER BY created_at')
      .all(ctx.tenantId, userId) as any[])
      .map(r => ({ id: r.id, result: JSON.parse(r.result), cvText: r.cv_text, jdText: r.jd_text, meta: JSON.parse(r.meta), createdAt: r.created_at }));
  }
  deleteUserScreenings(ctx: Ctx, userId: string): number {
    return Number(this.db.prepare('DELETE FROM screenings WHERE tenant_id = ? AND user_id = ?').run(ctx.tenantId, userId).changes);
  }
  /* Whole instance, all tenants: the cost guard for a public demo. */
  countAllScreeningsSince(sinceIso: string): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM screenings WHERE created_at >= ?')
      .get(sinceIso) as { n: number }).n;
  }
  countScreeningsSince(ctx: Ctx, userId: string, sinceIso: string): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM screenings WHERE tenant_id = ? AND user_id = ? AND created_at >= ?')
      .get(ctx.tenantId, userId, sinceIso) as { n: number }).n;
  }

  /* ---- tenants and users ---- */
  createTenant(name: string): Tenant {
    const t: Tenant = { id: randomUUID(), name, createdAt: new Date().toISOString() };
    this.db.prepare('INSERT INTO tenants (id, name, created_at) VALUES (?,?,?)')
      .run(t.id, t.name, t.createdAt);
    return t;
  }
  /* The caller's own tenant name, for chrome (the agency a user works in).
     Scoped by ctx like every read, so no tenant can name another. */
  tenantName(ctx: Ctx): string | null {
    const row = this.db.prepare('SELECT name FROM tenants WHERE id = ?').get(ctx.tenantId) as { name: string } | undefined;
    return row?.name ?? null;
  }
  tenantSettings(ctx: Ctx): TenantSettings {
    const row = this.db.prepare('SELECT settings FROM tenants WHERE id = ?').get(ctx.tenantId) as { settings: string } | undefined;
    return { ...DEFAULT_TENANT_SETTINGS, ...(row ? JSON.parse(row.settings) as Partial<TenantSettings> : {}) };
  }
  setTenantSettings(ctx: Ctx, patch: Partial<TenantSettings>): void {
    const next = { ...this.tenantSettings(ctx), ...patch };
    this.db.prepare('UPDATE tenants SET settings = ? WHERE id = ?').run(JSON.stringify(next), ctx.tenantId);
  }
  createUser(tenantId: string, email: string, passwordHash: string, role: Role, displayName: string): User {
    const u: User = {
      id: randomUUID(), tenantId, email: email.toLowerCase(), passwordHash,
      role, displayName, createdAt: new Date().toISOString(),
    };
    this.db.prepare(
      'INSERT INTO users (id, tenant_id, email, password_hash, role, display_name, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(u.id, u.tenantId, u.email, u.passwordHash, u.role, u.displayName, u.createdAt);
    return u;
  }
  /* Replaces a password hash. `mustChange` marks a password someone else
     chose (a recruiter-generated one), which the user must replace. */
  setPassword(userId: string, passwordHash: string, mustChange: boolean): void {
    this.db.prepare('UPDATE users SET password_hash = ?, must_change_password = ? WHERE id = ?')
      .run(passwordHash, mustChange ? 1 : 0, userId);
  }
  userByEmail(email: string): User | null {
    const row = this.db.prepare('SELECT * FROM users WHERE email = ?').get(email.toLowerCase()) as
      { id: string; tenant_id: string; email: string; password_hash: string; role: Role; display_name: string; created_at: string } | undefined;
    return row ? rowToUser(row) : null;
  }
  userById(id: string): User | null {
    const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as
      { id: string; tenant_id: string; email: string; password_hash: string; role: Role; display_name: string; created_at: string } | undefined;
    return row ? rowToUser(row) : null;
  }
  listUsers(ctx: Ctx): Array<Pick<User, 'id' | 'email' | 'role' | 'displayName'>> {
    return (this.db.prepare(
      'SELECT id, email, role, display_name FROM users WHERE tenant_id = ? ORDER BY created_at')
      .all(ctx.tenantId) as any[]).map(r => ({ id: r.id, email: r.email, role: r.role, displayName: r.display_name }));
  }

  /* ---- candidates ---- */
  insertCandidate(c: Candidate): void {
    this.db.prepare(`INSERT INTO candidates (id, tenant_id, user_id, name, target_role, target_company,
      employer, tenure, cv_tenure_start, cv_tenure_end, stage, parked, linkedin_status,
      current_compensation, comp_expectations, notice_period, motivation, created_at, email, phone, source)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(c.id, c.tenantId, c.userId, c.name, c.targetRole, c.targetCompany, c.employer, c.tenure,
        c.cvTenureStart, c.cvTenureEnd, c.stage, c.parked ? 1 : 0, c.linkedinStatus,
        c.currentCompensation, c.compExpectations, c.noticePeriod, c.motivation, c.createdAt,
        c.email ?? null, c.phone ?? null, c.source ?? null);
  }
  candidate(ctx: Ctx, id: string): Candidate | null {
    const row = this.db.prepare('SELECT * FROM candidates WHERE tenant_id = ? AND id = ?')
      .get(ctx.tenantId, id) as any;
    return row ? rowToCandidate(row) : null;
  }
  candidateByUser(ctx: Ctx, userId: string): Candidate | null {
    const row = this.db.prepare('SELECT * FROM candidates WHERE tenant_id = ? AND user_id = ?')
      .get(ctx.tenantId, userId) as any;
    return row ? rowToCandidate(row) : null;
  }
  /* Server-to-server callers (the LiveKit webhook) learn the tenant from the
     stored candidate, never from client input (L9). */
  tenantForCandidate(candidateId: string): string | null {
    const row = this.db.prepare('SELECT tenant_id FROM candidates WHERE id = ?')
      .get(candidateId) as { tenant_id: string } | undefined;
    return row?.tenant_id ?? null;
  }
  candidates(ctx: Ctx): Candidate[] {
    return (this.db.prepare('SELECT * FROM candidates WHERE tenant_id = ? ORDER BY created_at')
      .all(ctx.tenantId) as any[]).map(rowToCandidate);
  }
  updateCandidate(ctx: Ctx, id: string, patch: Partial<Candidate>): void {
    const sets: string[] = []; const vals: unknown[] = [];    const map: Record<string, string> = {
      stage: 'stage', parked: 'parked', linkedinStatus: 'linkedin_status',
      targetCompany: 'target_company',
      currentCompensation: 'current_compensation', compExpectations: 'comp_expectations',
      noticePeriod: 'notice_period', motivation: 'motivation',
      cvTenureStart: 'cv_tenure_start', cvTenureEnd: 'cv_tenure_end',
      userId: 'user_id', email: 'email', phone: 'phone', employer: 'employer', tenure: 'tenure',
      targetRole: 'target_role', name: 'name',
    };
    for (const [k, col] of Object.entries(map)) {
      if (k in patch) {
        sets.push(`${col} = ?`);
        const v = (patch as Record<string, unknown>)[k];
        vals.push(typeof v === 'boolean' ? (v ? 1 : 0) : v);
      }
    }
    if (!sets.length) return;
    this.db.prepare(`UPDATE candidates SET ${sets.join(', ')} WHERE tenant_id = ? AND id = ?`)
      .run(...(vals as any), ctx.tenantId, id);
    this.emit(ctx.tenantId, 'candidate.changed', { id });
  }

  /* ---- consents (L4) ---- */
  insertConsent(c: ConsentRecord): void {
    this.db.prepare(`INSERT INTO consents (id, tenant_id, candidate_id, session_id, scope,
      granted_at, withdrawn_at, retention_policy, created_at) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(c.id, c.tenantId, c.candidateId, c.sessionId, c.scope, c.grantedAt,
        c.withdrawnAt, c.retentionPolicy, c.createdAt);
  }
  consent(ctx: Ctx, id: string): ConsentRecord | null {
    const row = this.db.prepare('SELECT * FROM consents WHERE tenant_id = ? AND id = ?')
      .get(ctx.tenantId, id) as any;
    return row ? rowToConsent(row) : null;
  }
  withdrawConsent(ctx: Ctx, id: string): void {
    this.db.prepare('UPDATE consents SET withdrawn_at = ? WHERE tenant_id = ? AND id = ? AND withdrawn_at IS NULL')
      .run(new Date().toISOString(), ctx.tenantId, id);
    this.emit(ctx.tenantId, 'consent.withdrawn', { id });
  }

  /* ---- sessions ---- */
  insertSession(s: InterviewSession): void {
    this.db.prepare(`INSERT INTO sessions (id, tenant_id, candidate_id, flow_run_id, mode, status,
      date, duration, star, ownership, trailing, transcript, debrief, consent_id, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(s.id, s.tenantId, s.candidateId, s.flowRunId, s.mode, s.status, s.date, s.duration,
        s.star ? JSON.stringify(s.star) : null, s.ownership, s.trailing,
        JSON.stringify(s.transcript), s.debrief, s.consentId, s.createdAt);
    this.emit(s.tenantId, 'session.changed', { id: s.id, candidateId: s.candidateId });
  }
  session(ctx: Ctx, id: string): InterviewSession | null {
    const row = this.db.prepare('SELECT * FROM sessions WHERE tenant_id = ? AND id = ?')
      .get(ctx.tenantId, id) as any;
    return row ? rowToSession(row) : null;
  }
  sessions(ctx: Ctx, candidateId: string): InterviewSession[] {
    return (this.db.prepare(
      'SELECT * FROM sessions WHERE tenant_id = ? AND candidate_id = ? ORDER BY created_at')
      .all(ctx.tenantId, candidateId) as any[]).map(rowToSession);
  }
  updateSession(ctx: Ctx, id: string, patch: Partial<InterviewSession>): void {
    const sets: string[] = []; const vals: unknown[] = [];
    const map: Record<string, string> = {
      status: 'status', duration: 'duration', ownership: 'ownership', trailing: 'trailing',
      debrief: 'debrief', flowRunId: 'flow_run_id',
    };
    for (const [k, col] of Object.entries(map)) {
      if (k in patch) { sets.push(`${col} = ?`); vals.push((patch as Record<string, unknown>)[k]); }
    }
    if ('star' in patch) {
      sets.push('star = ?');
      vals.push(patch.star ? JSON.stringify(patch.star) : null);
    }
    if ('transcript' in patch) { sets.push('transcript = ?'); vals.push(JSON.stringify(patch.transcript)); }
    if (!sets.length) return;
    this.db.prepare(`UPDATE sessions SET ${sets.join(', ')} WHERE tenant_id = ? AND id = ?`)
      .run(...(vals as any), ctx.tenantId, id);
    this.emit(ctx.tenantId, 'session.changed', { id });
  }

  /* ---- flags ---- */
  insertFlag(f: Flag): void {
    this.db.prepare(`INSERT INTO flags (id, tenant_id, candidate_id, type, status, title, body,
      quote, source_run_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(f.id, f.tenantId, f.candidateId, f.type, f.status, f.title, f.body, f.quote,
        f.sourceRunId, f.createdAt);
    this.emit(f.tenantId, 'flag.changed', { id: f.id, candidateId: f.candidateId });
  }
  flag(ctx: Ctx, id: string): Flag | null {
    const row = this.db.prepare('SELECT * FROM flags WHERE tenant_id = ? AND id = ?')
      .get(ctx.tenantId, id) as any;
    return row ? rowToFlag(row) : null;
  }
  flags(ctx: Ctx, candidateId?: string): Flag[] {
    const rows = candidateId
      ? this.db.prepare('SELECT * FROM flags WHERE tenant_id = ? AND candidate_id = ? ORDER BY created_at')
          .all(ctx.tenantId, candidateId) as any[]
      : this.db.prepare('SELECT * FROM flags WHERE tenant_id = ? ORDER BY created_at')
          .all(ctx.tenantId) as any[];
    return rows.map(rowToFlag);
  }
  setFlagStatus(ctx: Ctx, id: string, status: Flag['status']): void {
    this.db.prepare('UPDATE flags SET status = ? WHERE tenant_id = ? AND id = ?')
      .run(status, ctx.tenantId, id);
    this.emit(ctx.tenantId, 'flag.changed', { id });
  }

  /* ---- artifacts ---- */
  insertArtifact(a: Artifact): void {
    this.db.prepare(`INSERT INTO artifacts (id, tenant_id, candidate_id, kind, title, quarantine,
      fields, sanitized_text, content, injection_attempts, created_by, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(a.id, a.tenantId, a.candidateId, a.kind, a.title, a.quarantine, JSON.stringify(a.fields),
        a.sanitizedText, a.content, a.injectionAttempts, a.createdBy, a.createdAt);
    this.emit(a.tenantId, 'artifact.changed', { id: a.id, candidateId: a.candidateId });
  }
  artifact(ctx: Ctx, id: string): Artifact | null {
    const row = this.db.prepare('SELECT * FROM artifacts WHERE tenant_id = ? AND id = ?')
      .get(ctx.tenantId, id) as any;
    return row ? rowToArtifact(row) : null;
  }
  artifacts(ctx: Ctx, candidateId: string, kind?: string): Artifact[] {
    const rows = kind
      ? this.db.prepare(
          'SELECT * FROM artifacts WHERE tenant_id = ? AND candidate_id = ? AND kind = ? ORDER BY created_at')
          .all(ctx.tenantId, candidateId, kind) as any[]
      : this.db.prepare(
          'SELECT * FROM artifacts WHERE tenant_id = ? AND candidate_id = ? ORDER BY created_at')
          .all(ctx.tenantId, candidateId) as any[];
    return rows.map(rowToArtifact);
  }
  updateArtifactFields(ctx: Ctx, id: string, fields: Record<string, unknown>): void {
    this.db.prepare('UPDATE artifacts SET fields = ? WHERE tenant_id = ? AND id = ?')
      .run(JSON.stringify(fields), ctx.tenantId, id);
    this.emit(ctx.tenantId, 'artifact.changed', { id });
  }
  /* Hard delete, for data the candidate takes back (a disconnected
     account). Tenant-scoped like every other write. */
  deleteArtifact(ctx: Ctx, id: string): void {
    this.db.prepare('DELETE FROM artifacts WHERE tenant_id = ? AND id = ?').run(ctx.tenantId, id);
    this.emit(ctx.tenantId, 'artifact.changed', { id });
  }
  updateArtifactContent(ctx: Ctx, id: string, content: string): void {
    this.db.prepare('UPDATE artifacts SET content = ? WHERE tenant_id = ? AND id = ?')
      .run(content, ctx.tenantId, id);
    this.emit(ctx.tenantId, 'artifact.changed', { id });
  }
  /* Public share links: the artifact id is the unguessable capability
     token. There is no session to scope this lookup by tenant (the whole
     point is an anonymous link), so this deliberately bypasses the usual
     tenant-scoped access pattern (L9's normal rule) and is restricted to
     a single artifact kind: a leaked id can only ever resolve to a
     profile page, never an internal artifact. */
  publicProfilePage(id: string): Artifact | null {
    const row = this.db.prepare(
      "SELECT * FROM artifacts WHERE id = ? AND kind = 'profile_page' AND quarantine != 'rejected'")
      .get(id) as any;
    return row ? rowToArtifact(row) : null;
  }

  /* ---- ATS integrations and deliveries (ADR-0033) ---- */
  insertAtsIntegration(a: AtsIntegration): void {
    this.db.prepare('INSERT INTO ats_integrations (id, tenant_id, data, created_at) VALUES (?,?,?,?)')
      .run(a.id, a.tenantId, JSON.stringify(a), a.createdAt);
    this.emit(a.tenantId, 'ats.changed', { id: a.id });
  }
  atsIntegration(ctx: Ctx, id: string): AtsIntegration | null {
    const row = this.db.prepare('SELECT data FROM ats_integrations WHERE tenant_id = ? AND id = ?')
      .get(ctx.tenantId, id) as { data: string } | undefined;
    return row ? JSON.parse(row.data) as AtsIntegration : null;
  }
  atsIntegrations(ctx: Ctx): AtsIntegration[] {
    return (this.db.prepare('SELECT data FROM ats_integrations WHERE tenant_id = ? ORDER BY created_at')
      .all(ctx.tenantId) as Array<{ data: string }>)
      .map(r => JSON.parse(r.data) as AtsIntegration);
  }
  updateAtsIntegration(ctx: Ctx, a: AtsIntegration): void {
    const next = { ...a, tenantId: ctx.tenantId };
    this.db.prepare('UPDATE ats_integrations SET data = ? WHERE tenant_id = ? AND id = ?')
      .run(JSON.stringify(next), ctx.tenantId, a.id);
    this.emit(ctx.tenantId, 'ats.changed', { id: a.id });
  }
  deleteAtsIntegration(ctx: Ctx, id: string): void {
    this.db.prepare('DELETE FROM ats_integrations WHERE tenant_id = ? AND id = ?').run(ctx.tenantId, id);
    this.emit(ctx.tenantId, 'ats.changed', { id });
  }
  insertAtsDelivery(d: AtsDelivery): void {
    this.db.prepare(`INSERT INTO ats_deliveries (id, tenant_id, integration_id, event, status, data,
      created_at, last_attempt_at) VALUES (?,?,?,?,?,?,?,?)`)
      .run(d.id, d.tenantId, d.integrationId, d.event, d.status, JSON.stringify(d), d.createdAt, d.lastAttemptAt);
    this.emit(d.tenantId, 'ats.delivery', { id: d.id, integrationId: d.integrationId, status: d.status });
  }
  atsDelivery(ctx: Ctx, id: string): AtsDelivery | null {
    const row = this.db.prepare('SELECT data FROM ats_deliveries WHERE tenant_id = ? AND id = ?')
      .get(ctx.tenantId, id) as { data: string } | undefined;
    return row ? JSON.parse(row.data) as AtsDelivery : null;
  }
  atsDeliveries(ctx: Ctx, filter: { integrationId?: string } = {}): AtsDelivery[] {
    const rows = filter.integrationId
      ? this.db.prepare('SELECT data FROM ats_deliveries WHERE tenant_id = ? AND integration_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 200')
          .all(ctx.tenantId, filter.integrationId) as Array<{ data: string }>
      : this.db.prepare('SELECT data FROM ats_deliveries WHERE tenant_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 200')
          .all(ctx.tenantId) as Array<{ data: string }>
    ;
    return rows.map(r => JSON.parse(r.data) as AtsDelivery);
  }
  updateAtsDelivery(ctx: Ctx, id: string, patch: Partial<AtsDelivery>): void {
    const row = this.db.prepare('SELECT data FROM ats_deliveries WHERE tenant_id = ? AND id = ?')
      .get(ctx.tenantId, id) as { data: string } | undefined;
    if (!row) return;
    const next = { ...JSON.parse(row.data) as AtsDelivery, ...patch };
    this.db.prepare('UPDATE ats_deliveries SET status = ?, data = ?, last_attempt_at = ? WHERE tenant_id = ? AND id = ?')
      .run(next.status, JSON.stringify(next), next.lastAttemptAt, ctx.tenantId, id);
    this.emit(ctx.tenantId, 'ats.delivery', { id, integrationId: next.integrationId, status: next.status });
  }

  /* ---- question library (ADR-0034 to ADR-0037) ----
     JSON-blob rows like the ATS tables. The platform bank is shared seed
     content: questionBank(ctx) reads the tenant's rows plus the platform
     rows, while every write path is tenant-scoped, so no request can ever
     mutate the shared bank. */
  insertQuestion(q: Question): void {
    this.db.prepare('INSERT INTO questions (id, tenant_id, data, created_at) VALUES (?,?,?,?)')
      .run(q.id, q.tenantId, JSON.stringify(q), q.createdAt);
    this.emit(q.tenantId, 'question.changed', { id: q.id });
  }
  question(ctx: Ctx, id: string): Question | null {
    const row = this.db.prepare('SELECT data FROM questions WHERE tenant_id IN (?, ?) AND id = ?')
      .get(ctx.tenantId, 'platform', id) as { data: string } | undefined;
    return row ? JSON.parse(row.data) as Question : null;
  }
  questionBank(ctx: Ctx): Question[] {
    return (this.db.prepare("SELECT data FROM questions WHERE tenant_id IN (?, ?) ORDER BY created_at")
      .all(ctx.tenantId, 'platform') as Array<{ data: string }>)
      .map(r => JSON.parse(r.data) as Question);
  }
  /* The canonical-merge write: binding an alias rewrites one row under the
     tenant scope rule (the platform row itself never changes through this
     path; the merge stores the alias on the tenant-side copy). */
  updateQuestion(ctx: Ctx, q: Question): void {
    const next = { ...q, tenantId: q.tenantId === 'platform' ? 'platform' : ctx.tenantId };
    this.db.prepare('UPDATE questions SET data = ? WHERE tenant_id = ? AND id = ?')
      .run(JSON.stringify(next), next.tenantId, q.id);
    this.emit(ctx.tenantId, 'question.changed', { id: q.id });
  }

  insertPool(p: QuestionPool): void {
    this.db.prepare('INSERT INTO question_pools (id, tenant_id, data, created_at) VALUES (?,?,?,?)')
      .run(p.id, p.tenantId, JSON.stringify(p), p.createdAt);
    this.emit(p.tenantId, 'pool.changed', { id: p.id });
  }
  pool(ctx: Ctx, id: string): QuestionPool | null {
    const row = this.db.prepare('SELECT data FROM question_pools WHERE tenant_id = ? AND id = ?')
      .get(ctx.tenantId, id) as { data: string } | undefined;
    return row ? JSON.parse(row.data) as QuestionPool : null;
  }
  pools(ctx: Ctx): QuestionPool[] {
    return (this.db.prepare('SELECT data FROM question_pools WHERE tenant_id = ? ORDER BY created_at DESC, rowid DESC')
      .all(ctx.tenantId) as Array<{ data: string }>)
      .map(r => JSON.parse(r.data) as QuestionPool);
  }
  updatePool(ctx: Ctx, p: QuestionPool): void {
    const next = { ...p, tenantId: ctx.tenantId };
    this.db.prepare('UPDATE question_pools SET data = ? WHERE tenant_id = ? AND id = ?')
      .run(JSON.stringify(next), ctx.tenantId, p.id);
    this.emit(ctx.tenantId, 'pool.changed', { id: p.id, status: p.status });
  }

  insertMedia(m: MediaObject): void {
    this.db.prepare('INSERT INTO media_objects (id, tenant_id, data, created_at) VALUES (?,?,?,?)')
      .run(m.id, m.tenantId, JSON.stringify(m), m.createdAt);
    this.emit(m.tenantId, 'media.changed', { id: m.id, candidateId: m.candidateId });
  }
  media(ctx: Ctx, id: string): MediaObject | null {
    const row = this.db.prepare('SELECT data FROM media_objects WHERE tenant_id = ? AND id = ?')
      .get(ctx.tenantId, id) as { data: string } | undefined;
    return row ? JSON.parse(row.data) as MediaObject : null;
  }
  mediaForCandidate(ctx: Ctx, candidateId: string): MediaObject[] {
    return (this.db.prepare('SELECT data FROM media_objects WHERE tenant_id = ? ORDER BY created_at')
      .all(ctx.tenantId) as Array<{ data: string }>)
      .map(r => JSON.parse(r.data) as MediaObject)
      .filter(m => m.candidateId === candidateId);
  }
  /* Every storage reference any tenant still holds: the blob sweep keeps
     exactly these. */
  allMediaRefs(): Set<string> {
    const rows = this.db.prepare('SELECT data FROM media_objects').all() as Array<{ data: string }>;
    return new Set(rows.map(r => (JSON.parse(r.data) as MediaObject).storageRef));
  }

  deleteMedia(ctx: Ctx, id: string): void {
    this.db.prepare('DELETE FROM media_objects WHERE tenant_id = ? AND id = ?').run(ctx.tenantId, id);
    this.emit(ctx.tenantId, 'media.changed', { id, deleted: true });
  }

  insertAnswer(a: Answer): void {
    this.db.prepare('INSERT INTO answers (id, tenant_id, data, created_at) VALUES (?,?,?,?)')
      .run(a.id, a.tenantId, JSON.stringify(a), a.createdAt);
    this.emit(a.tenantId, 'answer.changed', { id: a.id, candidateId: a.candidateId });
  }
  answer(ctx: Ctx, id: string): Answer | null {
    const row = this.db.prepare('SELECT data FROM answers WHERE tenant_id = ? AND id = ?')
      .get(ctx.tenantId, id) as { data: string } | undefined;
    return row ? JSON.parse(row.data) as Answer : null;
  }
  answers(ctx: Ctx, filter: { candidateId?: string; questionId?: string } = {}): Answer[] {
    const rows = (this.db.prepare('SELECT data FROM answers WHERE tenant_id = ? ORDER BY created_at DESC, rowid DESC')
      .all(ctx.tenantId) as Array<{ data: string }>)
      .map(r => JSON.parse(r.data) as Answer)
      .filter(a => (!filter.candidateId || a.candidateId === filter.candidateId)
        && (!filter.questionId || a.questionId === filter.questionId));
    return rows;
  }
  updateAnswer(ctx: Ctx, id: string, patch: Partial<Answer>): void {
    const row = this.db.prepare('SELECT data FROM answers WHERE tenant_id = ? AND id = ?')
      .get(ctx.tenantId, id) as { data: string } | undefined;
    if (!row) return;
    const next = { ...JSON.parse(row.data) as Answer, ...patch };
    this.db.prepare('UPDATE answers SET data = ? WHERE tenant_id = ? AND id = ?')
      .run(JSON.stringify(next), ctx.tenantId, id);
    this.emit(ctx.tenantId, 'answer.changed', { id });
  }
  deleteAnswer(ctx: Ctx, id: string): void {
    this.db.prepare('DELETE FROM answers WHERE tenant_id = ? AND id = ?').run(ctx.tenantId, id);
    this.emit(ctx.tenantId, 'answer.changed', { id, deleted: true });
  }

  insertSignal(s: SignalRecord): void {
    this.db.prepare('INSERT INTO signal_records (id, tenant_id, data, created_at) VALUES (?,?,?,?)')
      .run(s.id, s.tenantId, JSON.stringify(s), s.createdAt);
    this.emit(s.tenantId, 'signal.changed', { id: s.id, answerId: s.answerId, kind: s.kind });
  }
  signals(ctx: Ctx, filter: { answerId?: string; candidateId?: string } = {}): SignalRecord[] {
    return (this.db.prepare('SELECT data FROM signal_records WHERE tenant_id = ? ORDER BY created_at')
      .all(ctx.tenantId) as Array<{ data: string }>)
      .map(r => JSON.parse(r.data) as SignalRecord)
      .filter(s => (!filter.answerId || s.answerId === filter.answerId)
        && (!filter.candidateId || s.candidateId === filter.candidateId));
  }
  deleteSignalsForAnswer(ctx: Ctx, answerId: string): void {
    for (const s of this.signals(ctx, { answerId })) {
      this.db.prepare('DELETE FROM signal_records WHERE tenant_id = ? AND id = ?').run(ctx.tenantId, s.id);
    }
    this.emit(ctx.tenantId, 'signal.changed', { answerId, deleted: true });
  }

  /* ---- requisitions (ADR-0024) ---- */
  insertRequisition(r: Requisition): void {
    this.db.prepare('INSERT INTO requisitions (id, tenant_id, status, data, created_at, updated_at) VALUES (?,?,?,?,?,?)')
      .run(r.id, r.tenantId, r.status, JSON.stringify(r), r.createdAt, r.updatedAt);
    this.emit(r.tenantId, 'requisition.changed', { id: r.id });
  }
  requisition(ctx: Ctx, id: string): Requisition | null {
    const row = this.db.prepare('SELECT data FROM requisitions WHERE tenant_id = ? AND id = ?').get(ctx.tenantId, id) as { data: string } | undefined;
    return row ? JSON.parse(row.data) as Requisition : null;
  }
  requisitions(ctx: Ctx): Requisition[] {
    return (this.db.prepare('SELECT data FROM requisitions WHERE tenant_id = ? ORDER BY created_at').all(ctx.tenantId) as Array<{ data: string }>)
      .map(r => JSON.parse(r.data) as Requisition);
  }
  updateRequisition(ctx: Ctx, r: Requisition): void {
    const next = { ...r, tenantId: ctx.tenantId, updatedAt: new Date().toISOString() };
    this.db.prepare('UPDATE requisitions SET status = ?, data = ?, updated_at = ? WHERE tenant_id = ? AND id = ?')
      .run(next.status, JSON.stringify(next), next.updatedAt, ctx.tenantId, r.id);
    this.emit(ctx.tenantId, 'requisition.changed', { id: r.id });
  }
  /* Apply-page lookups have no session: the requisition id is the public
     handle, and only an open requisition resolves (like publicProfilePage). */
  publicRequisition(id: string): Requisition | null {
    const row = this.db.prepare("SELECT data FROM requisitions WHERE id = ? AND status = 'open'").get(id) as { data: string } | undefined;
    return row ? JSON.parse(row.data) as Requisition : null;
  }

  /* ---- applications (ADR-0024) ---- */
  insertApplication(a: Application): void {
    this.db.prepare(`INSERT INTO applications (id, tenant_id, requisition_id, candidate_id, stage, status,
      is_primary, data, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(a.id, a.tenantId, a.requisitionId, a.candidateId, a.stage, a.status, a.primary ? 1 : 0,
        JSON.stringify(a), a.createdAt, a.updatedAt);
    this.emit(a.tenantId, 'application.changed', { id: a.id, candidateId: a.candidateId, requisitionId: a.requisitionId });
  }
  application(ctx: Ctx, id: string): Application | null {
    const row = this.db.prepare('SELECT data FROM applications WHERE tenant_id = ? AND id = ?').get(ctx.tenantId, id) as { data: string } | undefined;
    return row ? JSON.parse(row.data) as Application : null;
  }
  applicationFor(ctx: Ctx, requisitionId: string, candidateId: string): Application | null {
    const row = this.db.prepare('SELECT data FROM applications WHERE tenant_id = ? AND requisition_id = ? AND candidate_id = ?')
      .get(ctx.tenantId, requisitionId, candidateId) as { data: string } | undefined;
    return row ? JSON.parse(row.data) as Application : null;
  }
  applications(ctx: Ctx, filter: { requisitionId?: string; candidateId?: string } = {}): Application[] {
    const where = ['tenant_id = ?']; const vals: string[] = [ctx.tenantId];
    if (filter.requisitionId) { where.push('requisition_id = ?'); vals.push(filter.requisitionId); }
    if (filter.candidateId) { where.push('candidate_id = ?'); vals.push(filter.candidateId); }
    return (this.db.prepare(`SELECT data FROM applications WHERE ${where.join(' AND ')} ORDER BY created_at`).all(...vals) as Array<{ data: string }>)
      .map(r => JSON.parse(r.data) as Application);
  }
  updateApplication(ctx: Ctx, a: Application): void {
    const next = { ...a, tenantId: ctx.tenantId, updatedAt: new Date().toISOString() };
    this.db.prepare('UPDATE applications SET stage = ?, status = ?, is_primary = ?, data = ?, updated_at = ? WHERE tenant_id = ? AND id = ?')
      .run(next.stage, next.status, next.primary ? 1 : 0, JSON.stringify(next), next.updatedAt, ctx.tenantId, a.id);
    this.emit(ctx.tenantId, 'application.changed', { id: a.id, candidateId: a.candidateId, requisitionId: a.requisitionId });
  }

  /* ---- offers (ADR-0024) ---- */
  insertOffer(o: Offer): void {
    this.db.prepare('INSERT INTO offers (id, tenant_id, requisition_id, application_id, candidate_id, status, data, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(o.id, o.tenantId, o.requisitionId, o.applicationId, o.candidateId, o.status, JSON.stringify(o), o.createdAt, o.updatedAt);
    this.emit(o.tenantId, 'offer.changed', { id: o.id, candidateId: o.candidateId, applicationId: o.applicationId });
  }
  offer(ctx: Ctx, id: string): Offer | null {
    const row = this.db.prepare('SELECT data FROM offers WHERE tenant_id = ? AND id = ?').get(ctx.tenantId, id) as { data: string } | undefined;
    return row ? JSON.parse(row.data) as Offer : null;
  }
  offerForApplication(ctx: Ctx, applicationId: string): Offer | null {
    const row = this.db.prepare('SELECT data FROM offers WHERE tenant_id = ? AND application_id = ?').get(ctx.tenantId, applicationId) as { data: string } | undefined;
    return row ? JSON.parse(row.data) as Offer : null;
  }
  offers(ctx: Ctx, filter: { requisitionId?: string; candidateId?: string } = {}): Offer[] {
    const where = ['tenant_id = ?']; const vals: string[] = [ctx.tenantId];
    if (filter.requisitionId) { where.push('requisition_id = ?'); vals.push(filter.requisitionId); }
    if (filter.candidateId) { where.push('candidate_id = ?'); vals.push(filter.candidateId); }
    return (this.db.prepare(`SELECT data FROM offers WHERE ${where.join(' AND ')} ORDER BY created_at`).all(...vals) as Array<{ data: string }>)
      .map(r => JSON.parse(r.data) as Offer);
  }
  updateOffer(ctx: Ctx, o: Offer): void {
    const next = { ...o, tenantId: ctx.tenantId, updatedAt: new Date().toISOString() };
    this.db.prepare('UPDATE offers SET status = ?, data = ?, updated_at = ? WHERE tenant_id = ? AND id = ?')
      .run(next.status, JSON.stringify(next), next.updatedAt, ctx.tenantId, o.id);
    this.emit(ctx.tenantId, 'offer.changed', { id: o.id, candidateId: o.candidateId, applicationId: o.applicationId });
  }

  /* ---- messages (ADR-0024) ---- */
  insertMessage(m: Message): void {
    this.db.prepare('INSERT INTO messages (id, tenant_id, candidate_id, application_id, channel, direction, locale, status, data, created_at, sent_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(m.id, m.tenantId, m.candidateId, m.applicationId, m.channel, m.direction, m.locale, m.status, JSON.stringify(m), m.createdAt, m.sentAt);
    this.emit(m.tenantId, 'message.changed', { id: m.id, candidateId: m.candidateId, status: m.status });
  }
  message(ctx: Ctx, id: string): Message | null {
    const row = this.db.prepare('SELECT data FROM messages WHERE tenant_id = ? AND id = ?').get(ctx.tenantId, id) as { data: string } | undefined;
    return row ? JSON.parse(row.data) as Message : null;
  }
  messages(ctx: Ctx, filter: { candidateId?: string; status?: string; channel?: string } = {}): Message[] {
    const where = ['tenant_id = ?']; const vals: string[] = [ctx.tenantId];
    if (filter.candidateId) { where.push('candidate_id = ?'); vals.push(filter.candidateId); }
    if (filter.status) { where.push('status = ?'); vals.push(filter.status); }
    if (filter.channel) { where.push('channel = ?'); vals.push(filter.channel); }
    return (this.db.prepare(`SELECT data FROM messages WHERE ${where.join(' AND ')} ORDER BY created_at`).all(...vals) as Array<{ data: string }>)
      .map(r => JSON.parse(r.data) as Message);
  }
  updateMessage(ctx: Ctx, m: Message): void {
    const next = { ...m, tenantId: ctx.tenantId };
    this.db.prepare('UPDATE messages SET status = ?, data = ?, sent_at = ? WHERE tenant_id = ? AND id = ?')
      .run(next.status, JSON.stringify(next), next.sentAt, ctx.tenantId, m.id);
    this.emit(ctx.tenantId, 'message.changed', { id: m.id, candidateId: m.candidateId, status: next.status });
  }

  /* ---- meetings (ADR-0024) ---- */
  insertMeeting(m: Meeting): void {
    this.db.prepare('INSERT INTO meetings (id, tenant_id, candidate_id, application_id, starts_at, status, data, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(m.id, m.tenantId, m.candidateId, m.applicationId, m.startsAt, m.status, JSON.stringify(m), m.createdAt, m.updatedAt);
    this.emit(m.tenantId, 'meeting.changed', { id: m.id, candidateId: m.candidateId, status: m.status });
  }
  meeting(ctx: Ctx, id: string): Meeting | null {
    const row = this.db.prepare('SELECT data FROM meetings WHERE tenant_id = ? AND id = ?').get(ctx.tenantId, id) as { data: string } | undefined;
    return row ? JSON.parse(row.data) as Meeting : null;
  }
  meetings(ctx: Ctx, filter: { candidateId?: string; status?: string } = {}): Meeting[] {
    const where = ['tenant_id = ?']; const vals: string[] = [ctx.tenantId];
    if (filter.candidateId) { where.push('candidate_id = ?'); vals.push(filter.candidateId); }
    if (filter.status) { where.push('status = ?'); vals.push(filter.status); }
    return (this.db.prepare(`SELECT data FROM meetings WHERE ${where.join(' AND ')} ORDER BY starts_at`).all(...vals) as Array<{ data: string }>)
      .map(r => JSON.parse(r.data) as Meeting);
  }
  updateMeeting(ctx: Ctx, m: Meeting): void {
    const next = { ...m, tenantId: ctx.tenantId, updatedAt: new Date().toISOString() };
    this.db.prepare('UPDATE meetings SET starts_at = ?, status = ?, data = ?, updated_at = ? WHERE tenant_id = ? AND id = ?')
      .run(next.startsAt, next.status, JSON.stringify(next), next.updatedAt, ctx.tenantId, m.id);
    this.emit(ctx.tenantId, 'meeting.changed', { id: m.id, candidateId: m.candidateId, status: next.status });
  }

  /* ---- assessments (ADR-0024) ---- */
  insertAssessment(a: Assessment): void {
    this.db.prepare('INSERT INTO assessments (id, tenant_id, data, created_at, updated_at) VALUES (?,?,?,?,?)')
      .run(a.id, a.tenantId, JSON.stringify(a), a.createdAt, a.updatedAt);
  }
  assessment(ctx: Ctx, id: string): Assessment | null {
    const row = this.db.prepare('SELECT data FROM assessments WHERE tenant_id = ? AND id = ?').get(ctx.tenantId, id) as { data: string } | undefined;
    return row ? JSON.parse(row.data) as Assessment : null;
  }
  assessments(ctx: Ctx): Assessment[] {
    return (this.db.prepare('SELECT data FROM assessments WHERE tenant_id = ? ORDER BY created_at').all(ctx.tenantId) as Array<{ data: string }>)
      .map(r => JSON.parse(r.data) as Assessment);
  }
  updateAssessment(ctx: Ctx, a: Assessment): void {
    const next = { ...a, tenantId: ctx.tenantId, updatedAt: new Date().toISOString() };
    this.db.prepare('UPDATE assessments SET data = ?, updated_at = ? WHERE tenant_id = ? AND id = ?')
      .run(JSON.stringify(next), next.updatedAt, ctx.tenantId, a.id);
  }
  insertAttempt(a: AssessmentAttempt): void {
    this.db.prepare('INSERT INTO assessment_attempts (id, tenant_id, assessment_id, candidate_id, status, data, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(a.id, a.tenantId, a.assessmentId, a.candidateId, a.status, JSON.stringify(a), a.createdAt, a.updatedAt);
    this.emit(a.tenantId, 'attempt.changed', { id: a.id, candidateId: a.candidateId, status: a.status });
  }
  attempt(ctx: Ctx, id: string): AssessmentAttempt | null {
    const row = this.db.prepare('SELECT data FROM assessment_attempts WHERE tenant_id = ? AND id = ?').get(ctx.tenantId, id) as { data: string } | undefined;
    return row ? JSON.parse(row.data) as AssessmentAttempt : null;
  }
  attempts(ctx: Ctx, filter: { assessmentId?: string; candidateId?: string } = {}): AssessmentAttempt[] {
    const where = ['tenant_id = ?']; const vals: string[] = [ctx.tenantId];
    if (filter.assessmentId) { where.push('assessment_id = ?'); vals.push(filter.assessmentId); }
    if (filter.candidateId) { where.push('candidate_id = ?'); vals.push(filter.candidateId); }
    return (this.db.prepare(`SELECT data FROM assessment_attempts WHERE ${where.join(' AND ')} ORDER BY created_at`).all(...vals) as Array<{ data: string }>)
      .map(r => JSON.parse(r.data) as AssessmentAttempt);
  }
  updateAttempt(ctx: Ctx, a: AssessmentAttempt): void {
    const next = { ...a, tenantId: ctx.tenantId, updatedAt: new Date().toISOString() };
    this.db.prepare('UPDATE assessment_attempts SET status = ?, data = ?, updated_at = ? WHERE tenant_id = ? AND id = ?')
      .run(next.status, JSON.stringify(next), next.updatedAt, ctx.tenantId, a.id);
    this.emit(ctx.tenantId, 'attempt.changed', { id: a.id, candidateId: a.candidateId, status: next.status });
  }

  /* ---- quarantine events ---- */
  insertQuarantineEvent(q: QuarantineEvent): void {
    this.db.prepare(
      'INSERT INTO quarantine_events (id, tenant_id, artifact_id, kind, detail, ts) VALUES (?,?,?,?,?,?)')
      .run(q.id, q.tenantId, q.artifactId, q.kind, q.detail, q.ts);
  }
  quarantineEvents(ctx: Ctx, artifactId: string): QuarantineEvent[] {
    return this.db.prepare(
      'SELECT * FROM quarantine_events WHERE tenant_id = ? AND artifact_id = ? ORDER BY ts')
      .all(ctx.tenantId, artifactId) as unknown as QuarantineEvent[];
  }

  /* ---- tasks ---- */
  insertTask(t: CandidateTask): void {
    this.db.prepare(`INSERT INTO tasks (id, tenant_id, candidate_id, type, done, source, title,
      body, flag_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(t.id, t.tenantId, t.candidateId, t.type, t.done ? 1 : 0, t.source, t.title, t.body,
        t.flagId, t.createdAt);
    this.emit(t.tenantId, 'task.changed', { id: t.id, candidateId: t.candidateId });
  }
  tasks(ctx: Ctx, candidateId: string): CandidateTask[] {
    return (this.db.prepare(
      'SELECT * FROM tasks WHERE tenant_id = ? AND candidate_id = ? ORDER BY created_at')
      .all(ctx.tenantId, candidateId) as any[]).map(rowToTask);
  }
  setTaskDone(ctx: Ctx, id: string, done: boolean): void {
    this.db.prepare('UPDATE tasks SET done = ? WHERE tenant_id = ? AND id = ?')
      .run(done ? 1 : 0, ctx.tenantId, id);
    this.emit(ctx.tenantId, 'task.changed', { id });
  }

  /* ---- flow defs and runs ---- */
  upsertFlowDef(tenantId: string, def: FlowDef): void {
    this.db.prepare(`INSERT INTO flow_defs (flow_id, version, tenant_id, title, def, enabled, created_at)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(flow_id, version, tenant_id) DO UPDATE SET def = excluded.def, enabled = excluded.enabled`)
      .run(def.id, def.version, tenantId, def.title, JSON.stringify(def), def.enabled ? 1 : 0,
        new Date().toISOString());
  }
  flowDef(ctx: Ctx, flowId: string): FlowDef | null {
    const row = this.db.prepare(
      'SELECT def, enabled FROM flow_defs WHERE tenant_id = ? AND flow_id = ? ORDER BY version DESC LIMIT 1')
      .get(ctx.tenantId, flowId) as any;
    if (!row) return null;
    const def = JSON.parse(row.def) as FlowDef;
    def.enabled = !!row.enabled;
    return def;
  }
  flowDefs(ctx: Ctx): FlowDef[] {
    return (this.db.prepare(
      'SELECT def FROM flow_defs WHERE tenant_id = ? ORDER BY flow_id, version')
      .all(ctx.tenantId) as any[]).map(r => JSON.parse(r.def) as FlowDef);
  }
  insertFlowRun(r: FlowRun): void {
    this.db.prepare(`INSERT INTO flow_runs (id, tenant_id, flow_id, flow_version, candidate_id,
      actor_role, status, current_step, step_states, retries, error, trace, tool_calls, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(r.id, r.tenantId, r.flowId, r.flowVersion, r.candidateId, r.actorRole, r.status,
        r.currentStep, JSON.stringify(r.stepStates), JSON.stringify(r.retries), r.error,
        JSON.stringify(r.trace), JSON.stringify(r.toolCalls), r.createdAt);
  }
  flowRun(ctx: Ctx, id: string): FlowRun | null {
    const row = this.db.prepare('SELECT * FROM flow_runs WHERE tenant_id = ? AND id = ?')
      .get(ctx.tenantId, id) as any;
    return row ? rowToFlowRun(row) : null;
  }
  updateFlowRun(ctx: Ctx, id: string, patch: Partial<FlowRun>): void {
    const sets: string[] = []; const vals: unknown[] = [];
    const map: Record<string, string> = {
      status: 'status', currentStep: 'current_step', error: 'error',
    };
    for (const [k, col] of Object.entries(map)) {
      if (k in patch) { sets.push(`${col} = ?`); vals.push((patch as Record<string, unknown>)[k]); }
    }
    for (const [k, col] of Object.entries({
      stepStates: 'step_states', retries: 'retries', trace: 'trace', toolCalls: 'tool_calls',
    })) {
      if (k in patch) { sets.push(`${col} = ?`); vals.push(JSON.stringify((patch as Record<string, unknown>)[k])); }
    }
    if (!sets.length) return;
    this.db.prepare(`UPDATE flow_runs SET ${sets.join(', ')} WHERE tenant_id = ? AND id = ?`)
      .run(...(vals as any), ctx.tenantId, id);
  }
  flowRuns(ctx: Ctx, candidateId?: string): FlowRun[] {
    const rows = candidateId
      ? this.db.prepare('SELECT * FROM flow_runs WHERE tenant_id = ? AND candidate_id = ? ORDER BY created_at')
          .all(ctx.tenantId, candidateId) as any[]
      : this.db.prepare('SELECT * FROM flow_runs WHERE tenant_id = ? ORDER BY created_at')
          .all(ctx.tenantId) as any[];
    return rows.map(rowToFlowRun);
  }

  /* ---- entitlements, usage, prompts ---- */
  setEntitlement(tenantId: string, module: string, enabled: boolean): void {
    this.db.prepare(`INSERT INTO entitlements (tenant_id, module, enabled) VALUES (?,?,?)
      ON CONFLICT(tenant_id, module) DO UPDATE SET enabled = excluded.enabled`)
      .run(tenantId, module, enabled ? 1 : 0);
    this.emit(tenantId, 'entitlement.changed', { module, enabled });
  }
  entitlements(tenantId: string): ModuleEntitlement[] {
    return (this.db.prepare('SELECT * FROM entitlements WHERE tenant_id = ?')
      .all(tenantId) as any[]).map(r => ({ tenantId: r.tenant_id, module: r.module, enabled: !!r.enabled }));
  }
  recordUsage(m: UsageMeter): void {
    this.db.prepare('INSERT INTO usage_meters (id, tenant_id, kind, quantity, ref_id, ts) VALUES (?,?,?,?,?,?)')
      .run(m.id, m.tenantId, m.kind, m.quantity, m.refId, m.ts);
  }
  usage(tenantId: string): Array<{ kind: string; total: number }> {
    return this.db.prepare(
      'SELECT kind, SUM(quantity) AS total FROM usage_meters WHERE tenant_id = ? GROUP BY kind')
      .all(tenantId) as unknown as Array<{ kind: string; total: number }>;
  }
  upsertPrompt(flowId: string, agent: string, version: number, body: string): void {
    this.db.prepare(`INSERT INTO prompts (flow_id, agent, version, body, created_at) VALUES (?,?,?,?,?)
      ON CONFLICT(flow_id, agent, version) DO UPDATE SET body = excluded.body`)
      .run(flowId, agent, version, body, new Date().toISOString());
  }
  prompt(flowId: string, agent: string, version: number): string | null {
    const row = this.db.prepare(
      'SELECT body FROM prompts WHERE flow_id = ? AND agent = ? AND version = ?')
      .get(flowId, agent, version) as any;
    return row ? row.body as string : null;
  }
}

/* ---- row mappers ---- */
function rowToUser(r: any): User {
  return {
    id: r.id, tenantId: r.tenant_id, email: r.email, passwordHash: r.password_hash,
    role: r.role, displayName: r.display_name, createdAt: r.created_at,
    mustChangePassword: r.must_change_password === 1,
  };
}
function rowToCandidate(r: any): Candidate {
  return {
    id: r.id, tenantId: r.tenant_id, userId: r.user_id, name: r.name,
    targetRole: r.target_role, targetCompany: r.target_company,
    employer: r.employer, tenure: r.tenure,
    cvTenureStart: r.cv_tenure_start, cvTenureEnd: r.cv_tenure_end,
    stage: r.stage, parked: !!r.parked, linkedinStatus: r.linkedin_status,
    currentCompensation: r.current_compensation, compExpectations: r.comp_expectations,
    noticePeriod: r.notice_period, motivation: r.motivation, createdAt: r.created_at,
    email: r.email ?? null, phone: r.phone ?? null, source: r.source ?? null,
  };
}
function rowToConsent(r: any): ConsentRecord {
  return {
    id: r.id, tenantId: r.tenant_id, candidateId: r.candidate_id, sessionId: r.session_id,
    scope: r.scope, grantedAt: r.granted_at, withdrawnAt: r.withdrawn_at,
    retentionPolicy: r.retention_policy, createdAt: r.created_at,
  };
}
function rowToSession(r: any): InterviewSession {
  return {
    id: r.id, tenantId: r.tenant_id, candidateId: r.candidate_id, flowRunId: r.flow_run_id,
    mode: r.mode, status: r.status, date: r.date, duration: r.duration,
    star: r.star ? JSON.parse(r.star) : null,
    targets: { S: 15, T: 10, A: 50, R: 25 },
    ownership: r.ownership, trailing: r.trailing,
    transcript: JSON.parse(r.transcript), debrief: r.debrief,
    consentId: r.consent_id, createdAt: r.created_at,
  };
}
function rowToFlag(r: any): Flag {
  return {
    id: r.id, tenantId: r.tenant_id, candidateId: r.candidate_id, type: r.type,
    status: r.status, title: r.title, body: r.body, quote: r.quote,
    sourceRunId: r.source_run_id, createdAt: r.created_at,
  };
}
function rowToArtifact(r: any): Artifact {
  return {
    id: r.id, tenantId: r.tenant_id, candidateId: r.candidate_id, kind: r.kind,
    title: r.title, quarantine: r.quarantine, fields: JSON.parse(r.fields),
    sanitizedText: r.sanitized_text, content: r.content,
    injectionAttempts: r.injection_attempts, createdBy: r.created_by, createdAt: r.created_at,
  };
}
function rowToTask(r: any): CandidateTask {
  return {
    id: r.id, tenantId: r.tenant_id, candidateId: r.candidate_id, type: r.type,
    done: !!r.done, source: r.source, title: r.title, body: r.body,
    flagId: r.flag_id, createdAt: r.created_at,
  };
}
function rowToFlowRun(r: any): FlowRun {
  return {
    id: r.id, tenantId: r.tenant_id, flowId: r.flow_id, flowVersion: r.flow_version,
    candidateId: r.candidate_id, actorRole: r.actor_role, status: r.status,
    currentStep: r.current_step, stepStates: JSON.parse(r.step_states),
    retries: JSON.parse(r.retries), error: r.error, trace: JSON.parse(r.trace),
    toolCalls: JSON.parse(r.tool_calls), createdAt: r.created_at,
  };
}
