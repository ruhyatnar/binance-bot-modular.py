import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import type { PythonBundleFileMeta } from '../types/trading';

const BUNDLE_ROOT = path.resolve(process.cwd(), 'binance_custom_bot');

function categorizeFile(relPath: string): string {
  if (relPath.startsWith('config/')) return 'Konfigurasi';
  if (relPath.startsWith('core/')) return 'Core Engine';
  if (relPath.startsWith('strategy/')) return 'Strategi';
  if (relPath.startsWith('server/')) return 'FastAPI & Telegram RPC';
  if (relPath.startsWith('webui/')) return 'WebUI SPA';
  if (
    relPath === 'live_signed_probe.py' ||
    relPath === 'order_dry_run_probe.py' ||
    relPath === 'check_env_drift.py' ||
    relPath === 'GO_LIVE.md'
  ) {
    return 'Pre-Flight & Go-Live';
  }
  if (
    relPath.startsWith('deploy/') ||
    relPath === 'Dockerfile' ||
    relPath === 'docker-compose.yml' ||
    relPath === 'install.sh' ||
    relPath === 'uninstall.sh'
  ) {
    return 'Docker & Bare-Metal Deploy';
  }
  return 'Root Bootstrap';
}

const IGNORED_DIRS = new Set(['__pycache__', '.pytest_cache', '.mypy_cache', '.venv', 'venv']);

function isIgnoredFile(fileName: string): boolean {
  return (
    fileName.endsWith('.pyc') ||
    fileName.endsWith('.pyo') ||
    fileName === '.DS_Store' ||
    fileName === 'creds.yaml'
  );
}

function walkFiles(dir: string, base: string, out: PythonBundleFileMeta[]): void {
  if (!fs.existsSync(dir)) return;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      walkFiles(path.join(dir, entry.name), base, out);
    } else if (entry.isFile()) {
      if (isIgnoredFile(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(base, full).split(path.sep).join('/');
      const stat = fs.statSync(full);
      out.push({
        path: rel,
        category: categorizeFile(rel),
        sizeBytes: stat.size,
      });
    }
  }
}

export function listPythonBundleFiles(): PythonBundleFileMeta[] {
  const results: PythonBundleFileMeta[] = [];
  walkFiles(BUNDLE_ROOT, BUNDLE_ROOT, results);
  return results.sort((a, b) => a.path.localeCompare(b.path));
}

export function readPythonBundleFile(relPath: string): { path: string; content: string } | null {
  if (!relPath || relPath.includes('\0')) return null;
  const normalized = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
  const resolved = path.resolve(BUNDLE_ROOT, normalized);
  // Strict path confinement check
  if (!resolved.startsWith(BUNDLE_ROOT + path.sep)) {
    return null;
  }
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    return null;
  }
  const rel = path.relative(BUNDLE_ROOT, resolved).split(path.sep).join('/');
  const segments = rel.split('/');
  if (segments.some((seg) => IGNORED_DIRS.has(seg)) || isIgnoredFile(segments[segments.length - 1] ?? '')) {
    return null;
  }
  const content = fs.readFileSync(resolved, 'utf8');
  return {
    path: rel,
    content,
  };
}

export async function createPythonBundleZip(): Promise<Buffer> {
  const zip = new JSZip();
  const rootFolder = zip.folder('binance_custom_bot');
  const files = listPythonBundleFiles();
  for (const file of files) {
    const data = readPythonBundleFile(file.path);
    if (data && rootFolder) {
      rootFolder.file(data.path, data.content);
    }
  }
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
