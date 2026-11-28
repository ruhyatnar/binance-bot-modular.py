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
  if (relPath.startsWith('deploy/')) return 'Bare-Metal Systemd';
  return 'Root Bootstrap';
}

function walkFiles(dir: string, base: string, out: PythonBundleFileMeta[]): void {
  if (!fs.existsSync(dir)) return;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, base, out);
    } else if (entry.isFile()) {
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
  const content = fs.readFileSync(resolved, 'utf8');
  return {
    path: path.relative(BUNDLE_ROOT, resolved).split(path.sep).join('/'),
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
