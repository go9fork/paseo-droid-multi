import { defineTranslations } from "@getpaseo/plugin/client";
import ar from "./locales/ar.json";
import en from "./locales/en.json";
import es from "./locales/es.json";
import fr from "./locales/fr.json";
import ja from "./locales/ja.json";
import ko from "./locales/ko.json";
import ptBR from "./locales/pt-BR.json";
import ru from "./locales/ru.json";
import zhCN from "./locales/zh-CN.json";

export const messages = defineTranslations({ resources: { en, ar, es, fr, ja, ko, "pt-BR": ptBR, ru, "zh-CN": zhCN } });

export type Translate = (key: string, options?: Record<string, unknown>) => string;

/** 服务端只返回错误码；不认识的码（例如服务端比界面新）退回通用提示。 */
export function errorKey(code: string): string {
  return code in en.error ? `error.${code}` : "error.unknown";
}
