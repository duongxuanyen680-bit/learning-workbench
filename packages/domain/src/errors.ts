export class ModuleDisabledError extends Error {
  readonly code = "MODULE_DISABLED";  constructor() {
    super("Module is disabled");
    this.name = "ModuleDisabledError";
  }
}

export class ValidationError extends Error {
  readonly code: string;

  constructor(message: string, code = "VALIDATION_ERROR") {
    super(message);
    this.name = "ValidationError";
    this.code = code;
  }
}

export class ConflictError extends Error {
  readonly code = "CONFLICT";

  constructor(message: string) {
    super(message);
    this.name = "ConflictError";
  }
}

export type ApiErrorBody = {
  error: {
    code: string;
    message: string;
  };
};
