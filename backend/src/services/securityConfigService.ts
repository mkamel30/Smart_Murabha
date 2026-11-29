import fs from 'fs';
import path from 'path';
import { authenticator } from 'otplib';

export interface EmailSlotRecord {
  slotKey: string;
  status: 'sent' | 'failed' | 'skipped';
  sentAt: string;
  attempts: number;
  messageId?: string;
  error?: string;
}

export interface EmailConfig {
  enabled: boolean;
  displayName: string;
  host: string;
  port: number;
  user: string;
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  slotDays: number[];
  authType: 'user';
  passwordBlob: string | null;
  passwordSetAt: string | null;
  slots: EmailSlotRecord[];
  updatedAt: string | null;
}

export interface SecurityConfig {
  mfaSecret: string;
  createdAt: string;
  updatedAt: string;
  email?: EmailConfig;
}

const SLOT_HISTORY_LIMIT = 24;

export const DEFAULT_EMAIL_CONFIG: EmailConfig = {
  enabled: false,
  displayName: '',
  host: 'smtp.gmail.com',
  port: 465,
  user: '',
  from: '',
  to: [],
  cc: [],
  bcc: [],
  slotDays: [1, 8, 15, 22],
  authType: 'user',
  passwordBlob: null,
  passwordSetAt: null,
  slots: [],
  updatedAt: null,
};

export class SecurityConfigError extends Error {
  readonly hint: string;
  constructor(message: string, hint: string) {
    super(message);
    this.name = 'SecurityConfigError';
    this.hint = hint;
  }
}

/**
 * Prisma resolves a relative "file:./dev.db" against the schema directory, so a relative URL
 * must be anchored there instead of the process working directory.
 */
function resolveDatabaseFile(): string | null {
  const url = (process.env.DATABASE_URL || '').trim();
  if (!url.startsWith('file:')) return null;

  let filePath = url.slice('file:'.length).split('?')[0];
  if (filePath.startsWith('//')) filePath = filePath.slice(2);
  else if (/^\/[A-Za-z]:/.test(filePath)) filePath = filePath.slice(1);

  if (!filePath) return null;
  if (path.isAbsolute(filePath)) return path.normalize(filePath);

  return path.join(resolveSchemaDir(), filePath);
}

function resolveSchemaDir(): string {
  const candidates = [
    path.resolve(process.cwd(), 'prisma'),
    path.resolve(process.cwd(), 'backend', 'prisma'),
  ];
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (typeof resourcesPath === 'string') {
    candidates.push(path.join(resourcesPath, 'backend', 'prisma'));
  }
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'schema.prisma'))) return candidate;
  }
  return candidates[0];
}

/**
 * The config lives next to the database so it survives reinstalls and never resolves inside
 * app.asar, where writes are impossible.
 */
function resolveConfigDir(): string {
  const dbFile = resolveDatabaseFile();
  if (dbFile) return path.dirname(dbFile);
  return resolveSchemaDir();
}

function legacyConfigPaths(): string[] {
  const dirs = new Set([
    path.resolve(process.cwd(), 'prisma'),
    path.resolve(process.cwd(), 'backend', 'prisma'),
    resolveSchemaDir(),
  ]);
  return [...dirs].map((dir) => path.join(dir, 'security-config.json'));
}

export class SecurityConfigService {
  private readonly configPath: string;
  private cached: SecurityConfig | null = null;

  constructor(configDir?: string) {
    this.configPath = path.join(configDir || resolveConfigDir(), 'security-config.json');
  }

  getConfigPath(): string {
    return this.configPath;
  }

  /** Drop the in-memory copy; used after an external write and by tests. */
  clearCache(): void {
    this.cached = null;
  }

  getConfig(): SecurityConfig {
    if (this.cached) return this.cached;

    const existing = this.readOnDisk();
    if (existing) {
      this.cached = existing;
      return existing;
    }

    const config: SecurityConfig = {
      mfaSecret: authenticator.generateSecret(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.persist(config);
    this.cached = config;
    return config;
  }

  private readOnDisk(): SecurityConfig | null {
    if (fs.existsSync(this.configPath)) {
      return this.parse(fs.readFileSync(this.configPath, 'utf-8'), this.configPath);
    }

    for (const legacy of legacyConfigPaths()) {
      if (legacy === this.configPath || !fs.existsSync(legacy)) continue;
      const migrated = this.parse(fs.readFileSync(legacy, 'utf-8'), legacy);
      if (migrated) {
        // A v1.4.9 install may hold the enrolled secret elsewhere; keeping it preserves TOTP codes.
        migrated.email = this.normalizeEmail(migrated.email);
        this.persist(migrated);
        return migrated;
      }
    }
    return null;
  }

  private parse(raw: string, source: string): SecurityConfig | null {
    let parsed: SecurityConfig;
    try {
      parsed = JSON.parse(raw) as SecurityConfig;
    } catch {
      throw new SecurityConfigError(
        'ملف إعدادات الأمان تالف ولا يمكن قراءة مفتاح التحقق منه.',
        `repair-or-delete:${source}`,
      );
    }
    if (!parsed || typeof parsed.mfaSecret !== 'string' || !parsed.mfaSecret) return null;
    return parsed;
  }

  normalizeEmail(email?: Partial<EmailConfig>): EmailConfig {
    const merged: EmailConfig = { ...DEFAULT_EMAIL_CONFIG, ...(email || {}) };
    merged.to = Array.isArray(merged.to) ? merged.to : [];
    merged.cc = Array.isArray(merged.cc) ? merged.cc : [];
    merged.bcc = Array.isArray(merged.bcc) ? merged.bcc : [];
    merged.slotDays = Array.isArray(merged.slotDays) ? merged.slotDays : [];
    merged.slots = Array.isArray(merged.slots) ? merged.slots.slice(-SLOT_HISTORY_LIMIT) : [];
    return merged;
  }

  getEmailConfig(): EmailConfig {
    return this.normalizeEmail(this.getConfig().email);
  }

  saveEmailConfig(email: EmailConfig): SecurityConfig {
    const config = this.getConfig();
    config.email = this.normalizeEmail(email);
    config.updatedAt = new Date().toISOString();
    this.persist(config);
    this.cached = config;
    return config;
  }

  private persist(config: SecurityConfig): void {
    const dir = path.dirname(this.configPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmp = `${this.configPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(config, null, 2), 'utf-8');
    fs.renameSync(tmp, this.configPath);
  }
}

export const securityConfigService = new SecurityConfigService();

export default securityConfigService;
