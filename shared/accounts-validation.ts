/** 界面与服务端共用的校验：只返回错误码，文案由界面按应用语言翻译。 */

export const LIMITS = { suffix: 32, label: 40, service: 200, value: 4096 } as const;

export const ERROR_CODES = [
  "required", "hasSpace", "suffixFormat", "tooLong", "duplicate", "control",
  "envName", "filePath",
  "notFound", "defaultLocked", "keychainUnsupported", "unknown",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export const WARNING_CODES = ["keychainMissing"] as const;

export interface FieldError { code: ErrorCode; params?: Record<string, string | number> }

export const KEY_MODES = ["keep", "keychainRef", "env", "file", "inline"] as const;
export type KeyMode = (typeof KEY_MODES)[number];

const SUFFIX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const WHITESPACE = /\s/;

const tooLong = (max: number): FieldError => ({ code: "tooLong", params: { max } });

/** 账号标识：非空，只含小写字母、数字、连字符（不能首尾或连续连字符），无空格，且不与已有账号重复。 */
export function validateSuffix(raw: string, taken: readonly string[] = []): FieldError | null {
  if (raw === "") return { code: "required" };
  if (WHITESPACE.test(raw)) return { code: "hasSpace" };
  if (raw.length > LIMITS.suffix) return tooLong(LIMITS.suffix);
  if (!SUFFIX.test(raw)) return { code: "suffixFormat" };
  if (taken.includes(raw)) return { code: "duplicate" };
  return null;
}

export function validateLabel(raw: string): FieldError | null {
  const value = raw.trim();
  if (!value) return { code: "required" };
  if (CONTROL.test(value)) return { code: "control" };
  if (value.length > LIMITS.label) return tooLong(LIMITS.label);
  return null;
}

/** 钥匙串条目名：非空，无空格和控制字符。 */
export function validateService(raw: string): FieldError | null {
  if (raw === "") return { code: "required" };
  if (WHITESPACE.test(raw)) return { code: "hasSpace" };
  if (raw.length > LIMITS.service) return tooLong(LIMITS.service);
  return null;
}

/** 校验各来源方式下用户填写的原始值；前缀（keychain:、env: 等）由方式决定，不让用户输入。 */
export function validateValue(mode: KeyMode, raw: string): FieldError | null {
  if (mode === "keep" || mode === "keychainRef") return null;
  const value = raw.trim();
  if (!value) return { code: "required" };
  if (value.length > LIMITS.value) return tooLong(LIMITS.value);
  if (mode === "env") return ENV_NAME.test(value) ? null : WHITESPACE.test(value) ? { code: "hasSpace" } : { code: "envName" };
  if (mode === "file") {
    if (CONTROL.test(value)) return { code: "control" };
    return value.startsWith("/") || value === "~" || value.startsWith("~/") ? null : { code: "filePath" };
  }
  // inline：API Key 本身，不能有空白或控制字符。
  if (CONTROL.test(value)) return { code: "control" };
  return WHITESPACE.test(value) ? { code: "hasSpace" } : null;
}

/** 由方式和值得到写入 FACTORY_API_KEY 的字符串；inline 的值不走这里。 */
export function referenceFor(mode: "keychainRef" | "env" | "file", service: string, value: string): string {
  return mode === "keychainRef" ? `keychain:${service}` : `${mode}:${value.trim()}`;
}
