import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import type { AuditDatabase } from './database';
import { sendApiError } from './apiError';
import { LoginRateLimiter } from '../engine/hardening';

const META_KEY_PASSCODE_HASH = 'admin_passcode_hash';

interface JwtPayload {
  sub: string;
  role: 'operator';
  iat: number;
  exp: number;
}

export class OperatorAuthService {
  private readonly jwtSecret: Buffer;
  private readonly db: AuditDatabase;
  private readonly loginLimiter: LoginRateLimiter;

  constructor(db: AuditDatabase, loginLimiter?: LoginRateLimiter) {
    this.db = db;
    this.loginLimiter = loginLimiter ?? new LoginRateLimiter({ maxAttempts: 5, windowMs: 15 * 60_000, blockDurationMs: 15 * 60_000 });
    const envSecret = process.env.JWT_SECRET?.trim();
    this.jwtSecret = envSecret ? Buffer.from(envSecret, 'utf8') : crypto.randomBytes(32);
  }

  private getEnvPasscode(): string | null {
    const val = process.env.ADMIN_PASSCODE?.trim();
    return val && val.length > 0 ? val : null;
  }

  public isEnvPasscodeActive(): boolean {
    return this.getEnvPasscode() !== null;
  }

  public requiresFirstRunSetup(): boolean {
    if (this.isEnvPasscodeActive()) return false;
    return this.db.getMeta(META_KEY_PASSCODE_HASH) === null;
  }

  private hashPasscode(passcode: string): string {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(passcode, salt, 64).toString('hex');
    return `scrypt:${salt}:${derived}`;
  }

  private verifyScryptHash(passcode: string, stored: string): boolean {
    const parts = stored.split(':');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
    const [, salt, expectedHex] = parts;
    const derived = crypto.scryptSync(passcode, salt, 64);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  }

  /**
   * One-time first-run operator passcode claim (locked once claimed or if ADMIN_PASSCODE is set).
   */
  public claimFirstRunPasscode(passcode: string): { ok: boolean; token?: string; error?: string } {
    if (!this.requiresFirstRunSetup()) {
      return { ok: false, error: 'Passcode operator sudah dikonfigurasi.' };
    }
    const clean = passcode.trim();
    if (clean.length < 6 || clean.length > 128) {
      return { ok: false, error: 'Passcode harus antara 6 hingga 128 karakter.' };
    }
    const hashed = this.hashPasscode(clean);
    this.db.setMeta(META_KEY_PASSCODE_HASH, hashed);
    return { ok: true, token: this.issueToken() };
  }

  public extractClientKey(req: Request): string {
    const raw = req.socket?.remoteAddress || req.ip || 'unknown';
    return String(raw).replace(/^::ffff:/, '').trim() || 'unknown';
  }

  public login(
    passcode: string,
    clientKey = 'local'
  ): {
    ok: boolean;
    token?: string;
    error?: string;
    rateLimited?: boolean;
    retryAfterSec?: number;
    remainingAttempts?: number;
  } {
    const gate = this.loginLimiter.check(clientKey);
    if (!gate.allowed) {
      return {
        ok: false,
        rateLimited: true,
        retryAfterSec: gate.retryAfterSec,
        remainingAttempts: 0,
        error: `Terlalu banyak percobaan login gagal. Coba lagi dalam ${gate.retryAfterSec} detik.`,
      };
    }

    const clean = passcode.trim();
    if (!clean) {
      return { ok: false, error: 'Passcode wajib diisi.', remainingAttempts: gate.remainingAttempts };
    }

    const envPass = this.getEnvPasscode();
    if (envPass !== null) {
      const a = Buffer.from(clean, 'utf8');
      const b = Buffer.from(envPass, 'utf8');
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
        this.loginLimiter.recordSuccess(clientKey);
        return { ok: true, token: this.issueToken() };
      }
      const fail = this.loginLimiter.recordFailure(clientKey);
      if (!fail.allowed) {
        return {
          ok: false,
          rateLimited: true,
          retryAfterSec: fail.retryAfterSec,
          remainingAttempts: 0,
          error: `Terlalu banyak percobaan login gagal. Akun dikunci sementara selama ${fail.retryAfterSec} detik.`,
        };
      }
      return {
        ok: false,
        remainingAttempts: fail.remainingAttempts,
        error: `Passcode operator tidak valid (sisa ${fail.remainingAttempts} percobaan).`,
      };
    }

    const stored = this.db.getMeta(META_KEY_PASSCODE_HASH);
    if (!stored) {
      return { ok: false, error: 'Setup awal passcode belum dilakukan.' };
    }

    if (this.verifyScryptHash(clean, stored)) {
      this.loginLimiter.recordSuccess(clientKey);
      return { ok: true, token: this.issueToken() };
    }

    const fail = this.loginLimiter.recordFailure(clientKey);
    if (!fail.allowed) {
      return {
        ok: false,
        rateLimited: true,
        retryAfterSec: fail.retryAfterSec,
        remainingAttempts: 0,
        error: `Terlalu banyak percobaan login gagal. Akses login ditahan selama ${fail.retryAfterSec} detik.`,
      };
    }
    return {
      ok: false,
      remainingAttempts: fail.remainingAttempts,
      error: `Passcode operator tidak valid (sisa ${fail.remainingAttempts} percobaan).`,
    };
  }

  public issueToken(): string {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const payload: JwtPayload = {
      sub: 'operator',
      role: 'operator',
      iat: now,
      exp: now + 60 * 60 * 12, // 12 hours
    };
    const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto
      .createHmac('sha256', this.jwtSecret)
      .update(`${header}.${encodedPayload}`)
      .digest('base64url');
    return `${header}.${encodedPayload}.${sig}`;
  }

  public verifyToken(token: string | undefined | null): JwtPayload | null {
    if (!token) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [header, payloadB64, sigB64] = parts;
    const expectedSig = crypto
      .createHmac('sha256', this.jwtSecret)
      .update(`${header}.${payloadB64}`)
      .digest();
    let providedSig: Buffer;
    try {
      providedSig = Buffer.from(sigB64, 'base64url');
    } catch {
      return null;
    }
    if (providedSig.length !== expectedSig.length) return null;
    if (!crypto.timingSafeEqual(providedSig, expectedSig)) return null;

    try {
      const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as JwtPayload;
      if (parsed.exp < Math.floor(Date.now() / 1000)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  public extractBearer(req: Request): string | null {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
    return authHeader.slice(7).trim();
  }

  /**
   * Extracts operator JWT from Sec-WebSocket-Protocol subprotocol list (`bearer.<jwt>`).
   */
  public extractWebSocketBearer(protocolsHeader: string | string[] | undefined): string | null {
    if (!protocolsHeader) return null;
    const raw = Array.isArray(protocolsHeader) ? protocolsHeader.join(',') : protocolsHeader;
    for (const part of raw.split(',').map((s) => s.trim())) {
      if (part.startsWith('bearer.')) {
        const token = part.slice('bearer.'.length).trim();
        if (token.length > 0) return token;
      }
    }
    return null;
  }

  public verifyWebSocketProtocols(protocolsHeader: string | string[] | undefined): boolean {
    const token = this.extractWebSocketBearer(protocolsHeader);
    return this.verifyToken(token) !== null;
  }

  public requireOperator = (req: Request, res: Response, next: NextFunction): void => {
    const token = this.extractBearer(req);
    const verified = this.verifyToken(token);
    if (!verified) {
      sendApiError(
        res,
        401,
        'UNAUTHORIZED',
        'Autentikasi operator diperlukan. Silakan buka sesi operator terlebih dahulu.'
      );
      return;
    }
    next();
  };
}
