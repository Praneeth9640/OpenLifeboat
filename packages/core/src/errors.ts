export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ApiError";
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      status: this.status,
    };
  }
}

export function notFound(code: string, message: string): ApiError {
  return new ApiError(code, message, 404);
}

export function badRequest(code: string, message: string): ApiError {
  return new ApiError(code, message, 400);
}

export function unauthorized(message = "Authentication required"): ApiError {
  return new ApiError("UNAUTHORIZED", message, 401);
}

export function conflict(code: string, message: string): ApiError {
  return new ApiError(code, message, 409);
}
