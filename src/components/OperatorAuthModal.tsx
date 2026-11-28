import { useState, type FormEvent } from 'react';
import { ShieldCheck, X } from 'lucide-react';
import type { AuthStatusResponse } from '../types/trading';

interface OperatorAuthModalProps {
  open: boolean;
  authStatus: AuthStatusResponse;
  onClose: () => void;
  onAuthenticated: (token: string) => void;
}

export function OperatorAuthModal({
  open,
  authStatus,
  onClose,
  onAuthenticated,
}: OperatorAuthModalProps) {
  const [passcode, setPasscode] = useState('');
  const [confirmPasscode, setConfirmPasscode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  if (!open) return null;

  const isSetup = authStatus.requiresSetup;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);

    if (isSetup) {
      if (passcode.trim().length < 6) {
        setError('Passcode minimal 6 karakter.');
        return;
      }
      if (passcode !== confirmPasscode) {
        setError('Konfirmasi passcode tidak cocok.');
        return;
      }
    }

    setSubmitting(true);
    try {
      const endpoint = isSetup ? '/api/v1/auth/setup' : '/api/v1/auth/login';
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode }),
      });
      const data = (await res.json()) as {
        token?: string;
        error?: string | { code?: string; message?: string };
      };
      if (!res.ok || !data.token) {
        const errMsg =
          typeof data.error === 'string'
            ? data.error
            : data.error?.message ?? 'Autentikasi gagal.';
        setError(errMsg);
        return;
      }
      setPasscode('');
      setConfirmPasscode('');
      onAuthenticated(data.token);
      onClose();
    } catch {
      setError('Gagal menghubungi server autentikasi.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="auth-modal-title"
      className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4"
    >
      <div className="w-full max-w-md bg-[#131822] border border-[#232C3B] rounded-lg p-6">
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-center gap-2.5">
            <ShieldCheck className="w-5 h-5 text-[#F0B90B] shrink-0" />
            <h2 id="auth-modal-title" className="text-base font-semibold text-[#E6EDF3]">
              {isSetup ? 'Atur Passcode Operator Awal' : 'Buka Sesi Operator (JWT)'}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Tutup dialog autentikasi"
            className="p-1 text-[#8B949E] hover:text-[#E6EDF3]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <p className="text-xs text-[#8B949E] mt-2 leading-relaxed">
          {isSetup
            ? 'Semua perintah kontrol trading (Jeda/Lanjutkan, Uji Beli, Panic Exit, Konfigurasi, dan Telegram RPC) dilindungi JWT Bearer. Buat passcode operator pertama Anda—disimpan terenkripsi (scrypt) di server.'
            : 'Masukkan passcode operator untuk mengaktifkan kontrol trading dan perintah Telegram RPC. Token sesi hanya disimpan di memori browser.'}
        </p>

        <form onSubmit={handleSubmit} className="mt-4 space-y-3.5">
          <label className="block">
            <span className="text-xs text-[#CBD5E1]">Passcode Operator</span>
            <input
              type="password"
              required
              autoFocus
              value={passcode}
              onChange={(e) => setPasscode(e.target.value)}
              placeholder={isSetup ? 'Minimal 6 karakter' : 'Masukkan passcode operator'}
              className="mt-1 w-full px-3 py-2 text-sm bg-[#0B0E14] border border-[#232C3B] rounded text-[#E6EDF3] focus:outline-none focus:border-[#F0B90B]"
            />
          </label>

          {isSetup && (
            <label className="block">
              <span className="text-xs text-[#CBD5E1]">Konfirmasi Passcode</span>
              <input
                type="password"
                required
                value={confirmPasscode}
                onChange={(e) => setConfirmPasscode(e.target.value)}
                placeholder="Ulangi passcode operator"
                className="mt-1 w-full px-3 py-2 text-sm bg-[#0B0E14] border border-[#232C3B] rounded text-[#E6EDF3] focus:outline-none focus:border-[#F0B90B]"
              />
            </label>
          )}

          {error && <p className="text-xs text-[#F87171]">{error}</p>}

          <div className="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-xs font-medium rounded border border-[#232C3B] text-[#CBD5E1] hover:text-[#E6EDF3]"
            >
              Batal
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-4 py-2 text-xs font-semibold rounded bg-[#F0B90B] text-[#0B0E14] hover:bg-[#F7C938] disabled:opacity-50"
            >
              {submitting ? 'Memverifikasi...' : isSetup ? 'Simpan & Buka Sesi' : 'Buka Sesi'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

interface PanicExitModalProps {
  open: boolean;
  openOrdersCount: number;
  activePositionsCount: number;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
}

export function PanicExitModal({
  open,
  openOrdersCount,
  activePositionsCount,
  onCancel,
  onConfirm,
}: PanicExitModalProps) {
  const [executing, setExecuting] = useState(false);

  if (!open) return null;

  const handleConfirm = async () => {
    setExecuting(true);
    try {
      await onConfirm();
      onCancel();
    } finally {
      setExecuting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="panic-modal-title"
      className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4"
    >
      <div className="w-full max-w-md bg-[#131822] border border-[#DC2626]/60 rounded-lg p-6">
        <h2 id="panic-modal-title" className="text-base font-semibold text-[#FCA5A5]">
          Konfirmasi Emergency Panic Exit
        </h2>
        <p className="text-xs text-[#CBD5E1] mt-2 leading-relaxed">
          Tindakan ini akan menghentikan engine, membatalkan{' '}
          <strong className="font-mono-num">{openOrdersCount}</strong> limit order terbuka, dan melikuidasi{' '}
          <strong className="font-mono-num">{activePositionsCount}</strong> posisi aktif dengan market sell secara instan.
        </p>
        <div className="flex items-center justify-end gap-2 mt-5">
          <button
            type="button"
            onClick={onCancel}
            className="px-4 py-2 text-xs font-medium rounded border border-[#232C3B] text-[#CBD5E1] hover:text-[#E6EDF3]"
          >
            Batal
          </button>
          <button
            type="button"
            disabled={executing}
            onClick={() => void handleConfirm()}
            className="px-4 py-2 text-xs font-semibold rounded bg-[#DC2626] text-white hover:bg-[#B91C1C] disabled:opacity-50"
          >
            {executing ? 'Melikuidasi...' : 'Eksekusi Panic Exit'}
          </button>
        </div>
      </div>
    </div>
  );
}
