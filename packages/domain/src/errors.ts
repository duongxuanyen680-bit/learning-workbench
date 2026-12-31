export class ModuleDisabledError extends Error {
  readonly code = "MODULE_DISABLED";

  constructor() {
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

export function invalid(message: string): never {
  throw new ValidationError(message);
}

export class ConflictError extends Error {
  readonly code = "CONFLICT";

  constructor(message: string) {
    super(message);
    this.name = "ConflictError";
  }
}

/** 页面要按原因换成中文说明的拒绝。这些文字是对外契约，服务和页面都从这里取。 */
export const REFUSALS = {
  blockTooLarge: "Block is larger than 32KB",
  blockDiffTooLarge: "Block diff is too large",
  columnLayout: "Column layout is not allowed",
  pageNotEmpty: "Page is not empty",
  formulaCycle: "Cycle",
  formulaSyntax: "Invalid formula",
  property: "Invalid property",
  exportTooLarge: "Export is too large",
  storageQuota: "Storage quota exceeded",
  fileTooLarge: "File is larger than 100MB",
  fileType: "File type is not allowed",
  fileContents: "File contents do not match its type",
  fileSize: "byteCount must be an integer from 1 to 100MB",
} as const;

export type ApiErrorBody = {
  error: {
    code: string;
    message: string;
  };
};
