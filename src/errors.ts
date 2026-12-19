export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly cause?: unknown;

  constructor(
    status: number,
    message: string,
    code = 'APP_ERROR',
    options?: { cause?: unknown },
  ) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.cause = options?.cause;
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
