import { defineTranslations } from "@getpaseo/plugin/client";
import en from "./locales/en.json";
import zhCN from "./locales/zh-CN.json";

export const messages = defineTranslations({ resources: { en, "zh-CN": zhCN } });

export type Translate = (key: string, options?: Record<string, unknown>) => string;

/** 服务端只返回错误码；不认识的码（例如服务端比界面新）退回通用提示。 */
export function errorKey(code: string): string {
  return code in en.error ? `error.${code}` : "error.unknown";
}
