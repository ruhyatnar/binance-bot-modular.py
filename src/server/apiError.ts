import type { Response } from 'express';
import type { ApiErrorEnvelope, ValidationIssue } from '../types/trading';

export function buildApiError(
  code: string,
  message: string,
  details?: { issues?: ValidationIssue[]; [key: string]: unknown }
): ApiErrorEnvelope {
  return {
    error: {
      code,
      message,
      ...(details ? { details } : {}),
    },
  };
}

export function sendApiError(
  res: Response,
  statusCode: number,
  code: string,
  message: string,
  details?: { issues?: ValidationIssue[]; [key: string]: unknown }
): void {
  res.status(statusCode).json(buildApiError(code, message, details));
}
